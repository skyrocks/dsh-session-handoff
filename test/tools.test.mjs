// 工具层测试：匹配规则、基线判定、派单各分支。
//
// 这里不碰真实 DSH 服务，全部用假服务；重点验证三件容易错的事：
//   1. 只有唯一命中才真的发；
//   2. 模糊时不发、把候选交回去；
//   3. 「等回复」必须同时满足「不在跑」和「基线之后有新助手消息」。
import assert from "node:assert/strict";

// 别把真实运行时写的诊断文件覆盖掉。
process.env.DSH_HANDOFF_DEBUG = "0";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createJobStore } from "../jobs.js";
import {
  assistantAfter,
  attachTools,
  buildTools,
  locateHandoffMessage,
  matchTarget,
  normalizeTitle,
  overlapScore,
  turnOutcome
} from "../tools.js";

function groups() {
  return [
    {
      id: "w1",
      title: "DSH 插件开发",
      path: "/repo/dsh",
      sessions: [
        { sessionId: "session-aaaa1111", title: "会话交接插件", updatedAt: 200, running: false },
        { sessionId: "session-bbbb2222", title: "新闻日报改版", updatedAt: 100, running: true }
      ]
    },
    {
      id: "w2",
      title: "wdit-ai",
      path: "/repo/wdit",
      sessions: [{ sessionId: "session-cccc3333", title: "记忆系统重构", updatedAt: 300, running: false }]
    }
  ];
}

function workspaces() {
  return [
    { id: "w1", title: "DSH 插件开发", path: "/repo/dsh", sessionIds: ["session-aaaa1111", "session-bbbb2222"] },
    { id: "w2", title: "wdit-ai", path: "/repo/wdit", sessionIds: ["session-cccc3333"] }
  ];
}

/** session/list 的假投影：标题走 projections，running 走顶层。 */
function listedSessions() {
  return [
    {
      sessionId: "session-aaaa1111",
      cwd: "/repo/dsh",
      running: false,
      updatedAt: 200,
      projections: { values: { title: "会话交接插件" } }
    },
    {
      sessionId: "session-bbbb2222",
      cwd: "/repo/dsh",
      running: true,
      updatedAt: 100,
      projections: { values: { title: "新闻日报改版" } }
    },
    {
      sessionId: "session-cccc3333",
      cwd: "/repo/wdit",
      running: false,
      updatedAt: 300,
      projections: { values: { title: "记忆系统重构" } }
    }
  ];
}

function fakeServices(overrides = {}) {
  const calls = { prompt: [], create: [], rename: [], events: 0, list: 0 };
  const services = {
    sessionController: {
      async list() {
        calls.list += 1;
        return { items: listedSessions() };
      },
      async events() {
        calls.events += 1;
        return { records: [{ event: { seq: 7, type: "turn/end" } }], hasMore: false };
      },
      async prompt(request, signal) {
        calls.prompt.push(request);
        calls.promptSignal = signal;
        return { accepted: true };
      },
      async create(request) {
        calls.create.push(request);
        return { sessionId: `session-new-${calls.create.length}` };
      },
      async rename(request) {
        calls.rename.push(request);
      }
    },
    workspaceRegistry: { list: () => workspaces(), archivedSessionIds: [] },
    sessionQuery: {
      async listSessions() {
        return [];
      },
      async readTitleSnapshot() {
        return { session: { cwd: "/repo/dsh" }, title: { title: "来自：会话交接插件" } };
      }
    },
    sessionHandler: {},
    logger: { warn() {} },
    signal: () => new AbortController().signal,
    ...overrides
  };
  return { services, calls };
}

function tool(models, name) {
  const found = models.find((definition) => definition.name === name);
  assert.ok(found, `缺少工具 ${name}`);
  return found;
}

function makeTools(options = {}) {
  const { services, calls } = fakeServices(options.services);
  const path = join(mkdtempSync(join(tmpdir(), "handoff-tools-")), "jobs.json");
  const jobs = createJobStore(path, { warn() {} });
  const models = buildTools({ services: () => services, config: {}, jobs, logger: { warn() {} } });
  return { models, services, calls, jobs, path };
}

const execution = { agent: { session: { id: "session-source0" } } };

test("normalizeTitle 去掉标点与大小写差异", () => {
  assert.equal(normalizeTitle(" 会话交接（插件） "), "会话交接插件");
  assert.equal(normalizeTitle("DSH-Session"), "dshsession");
});

test("overlapScore 用字二元组给中文近似标题打分", () => {
  assert.ok(overlapScore("会话交接", "会话交接插件") > 0.9);
  assert.equal(overlapScore("会话交接", "记忆系统重构"), 0);
});

test("matchTarget：唯一命中才返回 hit", () => {
  const hit = matchTarget(groups(), { title: "记忆系统重构" });
  assert.equal(hit.kind, "hit");
  assert.equal(hit.session.sessionId, "session-cccc3333");
});

test("matchTarget：互相包含且多个时返回候选而不是硬选", () => {
  const similar = [
    {
      id: "w1",
      title: "DSH 插件开发",
      sessions: [
        { sessionId: "session-aaaa1111", title: "会话交接插件", updatedAt: 2, running: false },
        { sessionId: "session-dddd4444", title: "会话交接文档", updatedAt: 1, running: false }
      ]
    }
  ];
  const ambiguous = matchTarget(similar, { title: "会话交接" });
  assert.equal(ambiguous.kind, "ambiguous");
  assert.ok(ambiguous.candidates.length >= 1);
  assert.ok(ambiguous.candidates.length <= 5);
});

test("matchTarget：一个都不像时返回最接近的候选", () => {
  const none = matchTarget(groups(), { title: "重构记忆系统" });
  assert.equal(none.kind, "none");
  assert.ok(none.candidates.length >= 1);
});

test("matchTarget：workspaceId 限定搜索范围", () => {
  const result = matchTarget(groups(), { title: "记忆系统重构", workspaceId: "w1" });
  assert.equal(result.kind, "none");
  assert.equal(result.candidates.length, 0);
});

test("assistantAfter 只取基线之后的助手消息", () => {
  const events = [
    { seq: 1, type: "assistant/message", data: { message: { content: [{ type: "text", text: "旧的" }] } } },
    { seq: 9, type: "assistant/message", data: { message: { content: [{ type: "text", text: "新的" }] } } },
    { seq: 10, type: "tool/call", data: {} }
  ];
  const answers = assistantAfter(events, 5);
  assert.equal(answers.length, 1);
  assert.equal(answers[0].text, "新的");
});

test("handoff_send 唯一命中时投递，只发任务不发历史", async () => {
  const { models, calls, jobs } = makeTools();
  const result = await tool(models, "handoff_send").execute(
    { target: { kind: "pick", title: "记忆系统重构" }, task: "把记忆清空按钮挪到设置页，并加确认" },
    execution
  );
  assert.equal(result.ok, true);
  assert.equal(result.sessionId, "session-cccc3333");
  assert.equal(result.created, false);
  assert.equal(calls.prompt.length, 1);
  const sent = calls.prompt[0].content[0].text;
  assert.match(sent, /另一个会话/);
  assert.match(sent, /把记忆清空按钮挪到设置页/);
  assert.ok(!sent.includes("最近的对话"), "工具派单不应携带历史对话");
  assert.equal(jobs.list().length, 1);
  assert.equal(jobs.list()[0].baselineSeq, 7);
});

test("handoff_send 模糊时不发，返回候选", async () => {
  const { services, calls } = fakeServices();
  services.workspaceRegistry = {
    list: () => [{ id: "w1", title: "DSH 插件开发", path: "/repo/dsh", sessionIds: ["s1", "s2"] }],
    archivedSessionIds: []
  };
  services.sessionController = {
    async list() {
      return {
        items: [
          { sessionId: "s1", cwd: "/repo/dsh", running: false, updatedAt: 2, projections: { values: { title: "会话交接插件" } } },
          { sessionId: "s2", cwd: "/repo/dsh", running: false, updatedAt: 1, projections: { values: { title: "会话交接文档" } } }
        ]
      };
    },
    async events() {
      return { records: [{ event: { seq: 1, type: "turn/end" } }], hasMore: false };
    },
    async prompt(request) {
      calls.prompt.push(request);
    },
    async create() {
      return { sessionId: "session-new-x" };
    },
    async rename() {}
  };
  const path = join(mkdtempSync(join(tmpdir(), "handoff-amb-")), "jobs.json");
  const jobs = createJobStore(path, { warn() {} });
  const models = buildTools({ services: () => services, config: {}, jobs, logger: { warn() {} } });
  const result = await tool(models, "handoff_send").execute(
    { target: { kind: "pick", title: "会话交接" }, task: "改一下这个插件的行为，先看代码" },
    execution
  );
  assert.equal(result.ok, false);
  assert.equal(result.reason, "ambiguous");
  assert.equal(calls.prompt.length, 0);
  assert.ok(result.candidates.length > 0);
});

test("handoff_send 目标在跑时拒绝", async () => {
  const { models, calls } = makeTools();
  const result = await tool(models, "handoff_send").execute(
    { target: { kind: "pick", title: "新闻日报改版" }, task: "把分类开关加上去并跑一遍" },
    execution
  );
  assert.equal(result.ok, false);
  assert.equal(result.reason, "busy");
  assert.equal(calls.prompt.length, 0);
});

test("handoff_send 目标就是自己时拒绝", async () => {
  const selfGroups = [
    { id: "w1", title: "当前工作区", path: "/repo", sessions: [{ sessionId: "session-source0", title: "派单的会话", updatedAt: 1, running: false }] }
  ];
  const { services } = fakeServices();
  services.workspaceRegistry = { list: () => selfGroups, archivedSessionIds: [] };
  services.sessionController = {
    async list() {
      return {
        items: [
          {
            sessionId: "session-source0",
            cwd: "/repo",
            running: false,
            updatedAt: 1,
            projections: { values: { title: "派单的会话" } }
          }
        ]
      };
    },
    async events() {
      return { records: [{ event: { seq: 3, type: "turn/end" } }], hasMore: false };
    },
    async prompt() {
      throw new Error("不应该投递");
    },
    async create() {
      throw new Error("不应该新建");
    },
    async rename() {}
  };
  const path = join(mkdtempSync(join(tmpdir(), "handoff-self-")), "jobs.json");
  const jobs = createJobStore(path, { warn() {} });
  const models = buildTools({ services: () => services, config: {}, jobs, logger: { warn() {} } });
  const result = await tool(models, "handoff_send").execute(
    { target: { kind: "pick", title: "派单的会话" }, task: "把这件事重新做一遍" },
    execution
  );
  assert.equal(result.ok, false);
  assert.equal(result.reason, "same-session");
});

test("handoff_send dry_run 只返回正文不投递", async () => {
  const { models, calls } = makeTools();
  const result = await tool(models, "handoff_send").execute(
    { target: { kind: "session", sessionId: "session-aaaa1111" }, task: "加一个导出功能，导出 Markdown", dry_run: true },
    execution
  );
  assert.equal(result.ok, true);
  assert.equal(result.reason, "dry-run");
  assert.match(result.composed, /加一个导出功能/);
  assert.equal(calls.prompt.length, 0);
});

test("handoff_send kind=new 建会话后投递", async () => {
  const { models, calls, jobs } = makeTools();
  const result = await tool(models, "handoff_send").execute(
    { target: { kind: "new" }, task: "在新会话里把交接插件的文档补齐" },
    execution
  );
  assert.equal(result.ok, true);
  assert.equal(result.created, true);
  assert.equal(calls.create.length, 1);
  // 没给工作区时按源会话的 cwd 建，Host 会挂进同一个工作区（和按钮那条路一致）。
  assert.equal(calls.create[0].cwd, "/repo/dsh");
  assert.equal(calls.create[0].workspaceId, undefined);
  assert.equal(calls.prompt[0].sessionId, result.sessionId);
  assert.equal(jobs.list()[0].target, result.sessionId);
});

test("handoff_send kind=new 显式给工作区时不看 cwd", async () => {
  const { models, calls } = makeTools();
  const result = await tool(models, "handoff_send").execute(
    { target: { kind: "new", workspaceId: "w2" }, task: "在 wdit 那个工作区新开一个会话试一下" },
    execution
  );
  assert.equal(result.ok, true);
  assert.equal(calls.create.length, 1);
  assert.equal(calls.create[0].workspaceId, "w2");
  assert.equal(calls.create[0].cwd, undefined);
});

test("handoff_jobs 列出派单记录", async () => {
  const { models } = makeTools();
  await tool(models, "handoff_send").execute(
    { target: { kind: "pick", title: "记忆系统重构" }, task: "补一个恢复默认值的按钮" },
    execution
  );
  const listed = await tool(models, "handoff_jobs").execute({}, execution);
  assert.equal(listed.total, 1);
  assert.equal(listed.jobs[0].targetTitle, "记忆系统重构");
});

test("handoff_wait 在目标空闲且出现新回复时返回 done", async () => {
  const events = [
    { seq: 7, type: "turn/end" },
    { seq: 12, type: "assistant/message", data: { message: { content: [{ type: "text", text: "做完了，改了 a.js" }] } } }
  ];
  const { services, calls } = fakeServices({
    sessionController: {
      async list() {
        calls.list += 1;
        return { items: [{ sessionId: "session-aaaa1111", running: false }] };
      },
      async events() {
        calls.events += 1;
        return { records: events.map((event) => ({ event })), hasMore: false };
      },
      async prompt() {
        return { accepted: true };
      },
      async create() {
        return { sessionId: "session-new-1" };
      },
      async rename() {}
    }
  });
  const path = join(mkdtempSync(join(tmpdir(), "handoff-wait-")), "jobs.json");
  const jobs = createJobStore(path, { warn() {} });
  jobs.add({ target: "session-aaaa1111", baselineSeq: 10, status: "sent", createdAt: Date.now() });
  const models = buildTools({ services: () => services, config: {}, jobs, logger: { warn() {} } });
  const result = await tool(models, "handoff_wait").execute({ sessionId: "session-aaaa1111", timeoutMs: 5_000 }, execution);
  assert.equal(result.state, "done");
  assert.match(result.reply, /做完了/);
  assert.equal(jobs.list()[0].status, "replied");
});

test("handoff_wait 目标还在跑时返回 timeout，不误报完成", async () => {
  const { services } = fakeServices({
    sessionController: {
      async list() {
        return { items: [{ sessionId: "session-aaaa1111", running: true }] };
      },
      async events() {
        return { records: [{ event: { seq: 1, type: "turn/end" } }], hasMore: false };
      },
      async prompt() {},
      async create() {},
      async rename() {}
    }
  });
  const path = join(mkdtempSync(join(tmpdir(), "handoff-wait2-")), "jobs.json");
  const jobs = createJobStore(path, { warn() {} });
  const models = buildTools({ services: () => services, config: {}, jobs, logger: { warn() {} } });
  const result = await tool(models, "handoff_wait").execute({ sessionId: "session-aaaa1111", timeoutMs: 1_000 }, execution);
  assert.equal(result.state, "timeout");
  assert.equal(result.running, true);
  assert.equal(result.reply, "");
});

test("jobs 落盘后可以重新读出来", async () => {
  const { models, path } = makeTools();
  await tool(models, "handoff_send").execute(
    { target: { kind: "pick", title: "记忆系统重构" }, task: "把日志级别改成可配置的" },
    execution
  );
  const parsed = JSON.parse(readFileSync(path, "utf8"));
  assert.equal(parsed.jobs.length, 1);
  assert.ok(parsed.jobs[0].baselineSeq >= 0);
});

test("四个工具都有可被 ctx.tools.register 接受的形状", () => {
  const { models } = makeTools();
  assert.deepEqual(
    models.map((definition) => definition.name),
    ["handoff_targets", "handoff_send", "handoff_wait", "handoff_jobs"]
  );
  for (const definition of models) {
    assert.equal(typeof definition.description, "string");
    assert.equal(definition.parameters.type, "object");
    assert.equal(typeof definition.output.render, "function");
    const rendered = definition.output.render({ total: 0, groups: [], jobs: [], ok: true, message: "x" });
    assert.ok(Array.isArray(rendered) && rendered[0].type === "text");
    assert.ok(Number.isFinite(definition.timeoutMs));
  }
});

/** 一个够用的假 Cordis 上下文：只实现 attachTools 用到的 inject / effect / tools。 */
function fakeCtx({ injectThrows = false, registerThrows = false, infoLog = [] } = {}) {
  const registered = [];
  const warnings = [];
  const tools = {
    register(definition) {
      if (registerThrows) throw new Error("register 炸了");
      registered.push(definition);
      return () => {
        registered.splice(registered.indexOf(definition), 1);
      };
    }
  };
  const effect = (run, label) => {
    infoLog.push(label);
    return run();
  };
  const ctx = {
    logger: { warn: (message) => warnings.push(message), info: (message) => infoLog.push(message) },
    get: (name) => (name === "tools" ? tools : undefined),
    inject(deps, callback) {
      if (injectThrows) throw new Error("inject 炸了");
      callback({ tools, effect });
    }
  };
  return { ctx, registered, warnings, infoLog };
}

test("attachTools 把四个工具注册进 tools 服务，并可整体注销", () => {
  const { ctx, registered } = fakeCtx();
  const path = join(mkdtempSync(join(tmpdir(), "handoff-attach-")), "jobs.json");
  const jobs = createJobStore(path, { warn() {} });
  const ok = attachTools(ctx, { services: () => ({}), config: {}, jobs });
  assert.equal(ok, true);
  assert.deepEqual(
    registered.map((definition) => definition.name),
    ["handoff_targets", "handoff_send", "handoff_wait", "handoff_jobs"]
  );
});

test("attachTools 在没有 tools 服务时不抛错（按钮路径不受影响）", () => {
  const { ctx, registered, warnings } = fakeCtx();
  ctx.inject = () => {
    throw new Error("没有 tools");
  };
  const ok = attachTools(ctx, { services: () => ({}), config: {}, jobs: createJobStore(join(mkdtempSync(join(tmpdir(), "handoff-nodeps-")), "jobs.json"), { warn() {} }) });
  assert.equal(ok, false);
  assert.equal(registered.length, 0);
  assert.ok(warnings.some((message) => message.includes("tools")));
});

test("attachTools 在注册抛错时只记 warn，不外抛", () => {
  const { ctx, warnings } = fakeCtx({ registerThrows: true });
  const ok = attachTools(ctx, {
    services: () => ({}),
    config: {},
    jobs: createJobStore(join(mkdtempSync(join(tmpdir(), "handoff-boom-")), "jobs.json"), { warn() {} })
  });
  assert.equal(ok, true);
  assert.ok(warnings.some((message) => message.includes("工具注册失败")));
});

/* ---------- 渲染契约：执行器按 (args, value) 调用 output.render ---------- */

test("output.render 渲染的是执行结果，不是工具入参", () => {
  const { models } = makeTools();
  const value = {
    total: 1,
    listed: 1,
    groups: [{ workspaceId: "w1", title: "DSH 插件开发", sessions: [{ index: 1, sessionId: "session-aaaa1111", title: "会话交接插件", running: false, updatedAt: Date.now() }] }]
  };
  const blocks = tool(models, "handoff_targets").output.render({ workspaceId: "w1" }, value);
  assert.equal(blocks[0].type, "text");
  assert.match(blocks[0].text, /会话交接插件/);
  // 只传一个参数时那个参数就是结果。
  assert.match(tool(models, "handoff_targets").output.render(value)[0].text, /会话交接插件/);
});

test("handoff_send 的 dry_run 渲染会把正文带出来", () => {
  const { models } = makeTools();
  const blocks = tool(models, "handoff_send").output.render(
    { target: { kind: "pick", title: "x" }, task: "y" },
    { ok: true, reason: "dry-run", message: "还没发。", composed: "请把登录页的错误提示改成中文。" }
  );
  assert.match(blocks[0].text, /请把登录页的错误提示改成中文/);
});

test("handoff_send 失败时渲染成「没发」，不是把入参当结果", () => {
  const { models } = makeTools();
  const blocks = tool(models, "handoff_send").output.render(
    { target: { kind: "session", sessionId: "s" }, task: "做点什么" },
    { ok: false, reason: "busy", message: "「新闻日报改版」正在跑" }
  );
  assert.match(blocks[0].text, /没发/);
  assert.match(blocks[0].text, /正在跑/);
});

test("handoff_jobs 的渲染来自结果里的 jobs", () => {
  const { models } = makeTools();
  const blocks = tool(models, "handoff_jobs").output.render(
    {},
    { total: 1, jobs: [{ id: "job-1", target: "session-cccc3333", targetTitle: "记忆系统重构", status: "sent", createdAt: Date.now(), taskChars: 30 }] }
  );
  assert.match(blocks[0].text, /记忆系统重构/);
});

/* ---------- 参数与取消 ---------- */

test("handoff_send 的 pick 缺 title 时明确报参数错误，不发", async () => {
  const { models, calls } = makeTools();
  const result = await tool(models, "handoff_send").execute({ target: { kind: "pick" }, task: "把这个功能按上次讨论的结论做完" }, execution);
  assert.equal(result.ok, false);
  assert.equal(result.reason, "bad-target");
  assert.equal(calls.prompt.length, 0);
});

test("handoff_wait 收到取消信号后立刻返回 aborted，不再继续轮询", async () => {
  const { models } = makeTools();
  const controller = new AbortController();
  controller.abort();
  const started = Date.now();
  const result = await tool(models, "handoff_wait").execute(
    { sessionId: "session-cccc3333", timeoutMs: 30_000 },
    { ...execution, signal: controller.signal }
  );
  assert.equal(result.state, "aborted");
  assert.ok(Date.now() - started < 2_000, "取消后不应继续等");
});

test("handoff_send 把执行器的取消信号传给投递", async () => {
  const { models, calls } = makeTools();
  const controller = new AbortController();
  await tool(models, "handoff_send").execute(
    { target: { kind: "pick", title: "记忆系统重构" }, task: "清空按钮挪到设置页并加确认" },
    { ...execution, signal: controller.signal }
  );
  assert.equal(calls.promptSignal, controller.signal);
});

test("assistantAfter 标出被中断的回复", () => {
  const answers = assistantAfter(
    [{ seq: 9, type: "assistant/message", data: { interrupted: true, message: { content: [{ type: "text", text: "我先改前端" }] } } }],
    5
  );
  assert.equal(answers.length, 1);
  assert.equal(answers[0].interrupted, true);
});

test("handoff_targets 列不出来时把原因说出来，而不是假装没有会话", async () => {
  const { services } = fakeServices({ sessionController: undefined });
  const models = buildTools({ services: () => services, config: {}, jobs: createJobStore(join(mkdtempSync(join(tmpdir(), "handoff-err-")), "jobs.json"), { warn() {} }) });
  const result = await tool(models, "handoff_targets").execute({}, execution);
  assert.equal(result.total, 0);
  assert.match(result.message ?? "", /列不出会话/);
});

/* ---------- 0.2.2：预览不写、id 可回填、基线按我们那条消息 ---------- */

/** 一个会「把我们投递的消息写进日志」的假服务：events 里回放 rpcId。 */
function echoServices() {
  const calls = { prompt: [], create: [], rename: [], events: 0, lastRequestId: undefined };
  const events = [];
  const services = {
    sessionController: {
      async list() {
        return { items: listedSessions() };
      },
      async events(request) {
        calls.events += 1;
        const limit = Number.isFinite(request?.maxMessages) ? request.maxMessages : 50;
        return { records: events.slice(-limit).map((event) => ({ event })), hasMore: false };
      },
      async prompt(request) {
        calls.prompt.push(request);
        calls.lastRequestId = request.requestId;
        events.push({
          seq: 42,
          type: "user/message",
          data: { source: { kind: "user", rpcId: request.requestId }, content: request.content }
        });
        return { accepted: true };
      },
      async create(request) {
        calls.create.push(request);
        return { sessionId: "session-fresh42" };
      },
      async rename(request) {
        calls.rename.push(request);
      }
    },
    workspaceRegistry: { list: () => workspaces(), archivedSessionIds: [] },
    sessionQuery: {
      async listSessions() {
        return [];
      },
      async readTitleSnapshot() {
        return { session: { cwd: "/repo/dsh" }, title: { title: "来自：会话交接插件" } };
      }
    },
    sessionHandler: {},
    logger: { warn() {} },
    signal: () => new AbortController().signal
  };
  return { services, calls, events };
}

test("dry_run 走 kind=new 时不建会话、不改名、不投递，并说清落点", async () => {
  const { services, calls } = echoServices();
  const jobs = createJobStore(join(mkdtempSync(join(tmpdir(), "handoff-dry-")), "jobs.json"), { warn() {} });
  const models = buildTools({ services: () => services, config: {}, jobs, logger: { warn() {} } });
  const result = await tool(models, "handoff_send").execute(
    { target: { kind: "new" }, task: "把这套交接逻辑补上单元测试", dry_run: true },
    execution
  );
  assert.equal(result.ok, true);
  assert.equal(result.reason, "dry-run");
  assert.equal(calls.create.length, 0, "预览不该建会话");
  assert.equal(calls.rename.length, 0, "预览不该改名");
  assert.equal(calls.prompt.length, 0, "预览不该投递");
  assert.match(result.message, /当前工作区/);
  assert.ok(result.composed.includes("把这套交接逻辑补上单元测试"));
});

test("dry_run 不被「目标正在跑」挡住", async () => {
  const { models, calls } = makeTools();
  // session-bbbb2222 在假数据里 running: true
  const result = await tool(models, "handoff_send").execute(
    { target: { kind: "session", sessionId: "session-bbbb2222" }, task: "先看一眼这段任务描述是否对", dry_run: true },
    execution
  );
  assert.equal(result.ok, true, "预览应该能看");
  assert.equal(result.reason, "dry-run");
  assert.equal(calls.prompt.length, 0);
});

test("kind=session 允许只给末 8 位 id", async () => {
  const { models } = makeTools();
  const result = await tool(models, "handoff_send").execute(
    { target: { kind: "session", sessionId: "cccc3333" }, task: "把记忆清空按钮挪到设置页并加确认" },
    execution
  );
  assert.equal(result.ok, true);
  assert.equal(result.sessionId, "session-cccc3333");
});

test("基线取我们那条消息的 seq，不是投递前的 cursor", async () => {
  const { services, calls, events } = echoServices();
  const jobs = createJobStore(join(mkdtempSync(join(tmpdir(), "handoff-base-")), "jobs.json"), { warn() {} });
  const models = buildTools({ services: () => services, config: {}, jobs, logger: { warn() {} } });
  await tool(models, "handoff_send").execute(
    { target: { kind: "pick", title: "记忆系统重构" }, task: "把记忆清空按钮挪到设置页并加确认" },
    execution
  );
  const saved = jobs.list()[0];
  assert.equal(saved.requestId, calls.lastRequestId);
  assert.equal(saved.baselineSeq, 42, "基线应落在我们自己那条 user/message 上");
  assert.equal(events.length, 1);
});

test("turnOutcome：轮次结束才算完成，过程文字不算", () => {
  const ended = turnOutcome(
    [
      { seq: 1, type: "turn/start", data: { turn: 1 } },
      { seq: 2, type: "user/message", data: { source: { rpcId: "r1" } } },
      { seq: 3, type: "assistant/message", data: { turn: 1, step: 1, message: { content: [{ type: "text", text: "我先看看代码" }] } } },
      { seq: 4, type: "turn/end", data: { turn: 1, reason: { kind: "completed" } } }
    ],
    2
  );
  assert.equal(ended.ended.reason.kind, "completed");
  assert.equal(ended.reply.text, "我先看看代码");
  assert.equal(ended.turnNo, 1);

  const running = turnOutcome(
    [
      { seq: 1, type: "turn/start", data: { turn: 1 } },
      { seq: 2, type: "assistant/message", data: { turn: 1, step: 1, message: { content: [{ type: "text", text: "我先看看代码" }] } } }
    ],
    2
  );
  assert.equal(running.ended, null, "没有 turn/end 就不算做完");
});

test("locateHandoffMessage 按 rpcId 找到我们那条消息", () => {
  const events = [
    { seq: 5, type: "user/message", data: { source: { rpcId: "other" } } },
    { seq: 42, type: "user/message", data: { source: { rpcId: "handoff-tool-1" } } }
  ];
  assert.equal(locateHandoffMessage(events, "handoff-tool-1"), 42);
  assert.equal(locateHandoffMessage(events, "nope"), null);
});

test("handoff_wait 忽略已经回复过的旧派单，不会拿旧基线乱等", () => {
  const path = join(mkdtempSync(join(tmpdir(), "handoff-jobs2-")), "jobs.json");
  const jobs = createJobStore(path, { warn() {} });
  const job = jobs.add({ source: "s", target: "t1", targetTitle: "旧", status: "sent", baselineSeq: 3 });
  assert.ok(jobs.latestForTarget("t1") !== null);
  jobs.update(job.id, { status: "replied" });
  assert.equal(jobs.latestForTarget("t1"), null);
});

test("handoff_targets 的渲染里给出完整 id 和 workspaceId", async () => {
  const { models } = makeTools();
  const result = await tool(models, "handoff_targets").execute({}, execution);
  const text = tool(models, "handoff_targets").output.render({}, result)[0].text;
  assert.match(text, /id=session-cccc3333/);
  assert.match(text, /workspaceId=w1/);
});

test("handoff_send 的渲染带上可回填的 sessionId 与 jobId", async () => {
  const { models } = makeTools();
  const result = await tool(models, "handoff_send").execute(
    { target: { kind: "pick", title: "记忆系统重构" }, task: "把记忆清空按钮挪到设置页并加确认" },
    execution
  );
  const text = tool(models, "handoff_send").output.render({}, result)[0].text;
  assert.match(text, /id=session-cccc3333/);
  assert.match(text, /jobId=/);
});

test("handoff_jobs 只列本会话派出去的活", async () => {
  const { models, jobs } = makeTools();
  jobs.add({ source: "someone-else", target: "session-cccc3333", targetTitle: "别人的活", status: "sent" });
  jobs.add({ source: "session-source0", target: "session-aaaa1111", targetTitle: "我的活", status: "sent" });
  const result = await tool(models, "handoff_jobs").execute({}, execution);
  assert.equal(result.total, 1);
  assert.equal(result.jobs[0].targetTitle, "我的活");
});

test("turnOutcome：我们这一轮的 turn/end 被挤出窗口时，后续轮次出现也算结束", () => {
  const window = turnOutcome(
    [
      { seq: 90, type: "assistant/message", data: { turn: 2, step: 1, message: { content: [{ type: "text", text: "后续轮的回复" }] } } },
      { seq: 95, type: "turn/start", data: { turn: 3 } }
    ],
    9
  );
  assert.equal(window.turnNo, undefined);
  assert.equal(window.laterTurn, true, "看到更晚的轮次就说明我们那轮早结束了");
});
