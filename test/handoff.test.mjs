import assert from "node:assert/strict";

// 别把真实运行时写的诊断文件覆盖掉。
process.env.DSH_HANDOFF_DEBUG = "0";
import { test } from "node:test";

import { listTargets, listTitles, modelFor, modelFromEvents, readTurns, sendHandoff, titleOf, createTarget } from "../handoff.js";

const user = (seq, id, text) => ({
  seq,
  type: "user/message",
  data: { id, source: { kind: "user" }, content: [{ type: "text", text }] }
});
const assistant = (seq, id, text) => ({
  seq,
  type: "assistant/message",
  data: { message: { id, content: [{ type: "text", text }] } }
});
const turnStart = (seq) => ({ seq, type: "turn/start", data: { turn: seq } });
const turnEnd = (seq) => ({ seq, type: "turn/end", data: { turn: seq } });

/** 三轮对话的日志。 */
function conversation() {
  const events = [];
  let seq = 0;
  for (let index = 1; index <= 3; index += 1) {
    events.push(turnStart(seq++));
    events.push(user(seq++, `u${index}`, `问题 ${index}`));
    events.push(assistant(seq++, `a${index}`, `回答 ${index}`));
    events.push(turnEnd(seq++));
  }
  return events;
}

const CONFIG = {
  recentTurns: 2,
  summaryMaxChars: 1200,
  summaryInputChars: 24000,
  verbatimMaxChars: 12000,
  windowMessages: 60,
  summarizeThreshold: 1200,
  nameNewSessions: true
};

/** 假服务集合；overrides 覆盖单个服务。 */
function makeServices(overrides = {}) {
  const calls = { created: [], prompted: [], renamed: [], streamed: [], paged: [], readSession: 0 };
  const base = {
    sessionController: {
      async list() {
        return {
          items: [
            {
              sessionId: "s1",
              updatedAt: 300,
              running: false,
              blank: false,
              cwd: "/a",
              projections: { values: { title: { title: "源会话" } } }
            },
            { sessionId: "s2", updatedAt: 200, running: true, blank: false, cwd: "/a" },
            { sessionId: "s3", updatedAt: 100, blank: true, cwd: "/a" },
            { sessionId: "s4", updatedAt: 90, blank: false, cwd: "/b" },
            { sessionId: "s5", updatedAt: 80, blank: false, cwd: "/a", parentSessionId: "s1", origin: "subagent" }
          ]
        };
      },
      async create(request) {
        calls.created.push(request);
        return { sessionId: "new-1" };
      },
      async events(request) {
        calls.paged.push(request);
        return {
          cursor: 11,
          records: conversation().map((event) => ({ event })),
          hasMore: false
        };
      },
      async prompt(request) {
        calls.prompted.push(request);
        return { accepted: true };
      },
      async rename(request) {
        calls.renamed.push(request);
        return { title: request.title };
      }
    },
    workspaceRegistry: {
      archivedSessionIds: ["s4"],
      list() {
        return [
          { id: "w1", title: "项目 A", path: "/a", sessionIds: ["s1", "s2", "s3", "s5"] },
          { id: "w2", title: "项目 B", path: "/b", sessionIds: ["s4"] }
        ];
      }
    },
    sessionQuery: {
      async readSession() {
        calls.readSession += 1;
        return { session: { id: "s1", cwd: "/a" }, events: conversation() };
      },
      async readTitleSnapshot(sessionId) {
        return { session: { id: sessionId, cwd: "/a" }, title: { title: sessionId === "s1" ? "源会话" : `${sessionId} 标题` } };
      },
      async readTitleSnapshots(ids) {
        return ids.map((sessionId) => ({
          sessionId,
          status: "fulfilled",
          value: {
            session: { id: sessionId },
            title: { title: sessionId === "s1" ? "源会话" : `${sessionId} 标题` }
          }
        }));
      }
    },
    llm: {
      stream(options) {
        calls.streamed.push(options);
        return (async function* () {
          yield { type: "text-delta", index: 0, text: "这是摘要" };
          yield { type: "finish", reason: "stop" };
        })();
      }
    },
    agentDefaultModel: { currentSelection: () => ({ provider: "p", model: "m" }) },
    logger: { warn() {} },
    signal: () => new AbortController().signal
  };
  return { services: { ...base, ...overrides }, calls };
}

test("targets 按工作区分组，过滤归档/空白/子会话", async () => {
  const { services } = makeServices();
  const result = await listTargets(services);
  assert.equal(result.stats.sessions, 2);
  assert.equal(result.stats.listed, 5);
  assert.equal(result.groups.length, 1);
  const group = result.groups[0];
  assert.equal(group.id, "w1");
  assert.deepEqual(group.sessions.map((session) => session.sessionId), ["s1", "s2"]);
  assert.equal(group.sessions[0].title, "源会话");
  assert.equal(group.sessions[0].titleKnown, true);
  assert.equal(group.sessions[1].titleKnown, false);
  assert.equal(group.sessions[1].running, true);
});

test("titleOf 兼容 fulfilled 信封", () => {
  assert.equal(titleOf({ sessionId: "x", status: "fulfilled", value: { title: { title: "标题" } } }), "标题");
  assert.equal(titleOf({ value: { title: "直接标题" } }), "直接标题");
  assert.equal(titleOf({ status: "rejected" }), undefined);
});

test("send 到新会话：建会话 → 命名 → 投递，内容含更早片段与最近轮次", async () => {
  const { services, calls } = makeServices();
  const result = await sendHandoff(services, CONFIG, {
    sourceSessionId: "s1",
    messageId: "a3",
    target: { kind: "new", workspaceId: "w2" }
  });
  assert.equal(result.sessionId, "new-1");
  assert.equal(result.created, true);
  // 更早的内容很短（问题 1 / 回答 1），不值得调模型：直接原样带上
  assert.equal(result.summarized, false);
  assert.equal(result.summaryMode, "verbatim");
  assert.deepEqual(calls.created, [{ workspaceId: "w2" }]);
  assert.equal(calls.renamed[0].title, "来自：源会话");
  const text = calls.prompted[0].content[0].text;
  assert.match(text, /## 更早的讨论（原文节选）/);
  assert.match(text, /## 最近的对话/);
  assert.match(text, /问题 2/);
  assert.match(text, /问题 1/);
  assert.equal(calls.streamed.length, 0, "短历史不该触发模型调用");
  assert.ok(result.timings.total >= 0);
});

test("读历史走分页窗口，不重放整份日志", async () => {
  const { services, calls } = makeServices();
  await sendHandoff(services, CONFIG, { sourceSessionId: "s1", messageId: "a3", target: { kind: "existing", sessionId: "s2" } });
  assert.equal(calls.paged.length, 1, "应该用 sessionController.events 分页读");
  assert.equal(calls.paged[0].address.kind, "session");
  assert.equal(calls.paged[0].address.sessionId, "s1");
  assert.equal(calls.paged[0].maxMessages, 60);
  assert.equal(calls.readSession, 0, "不该读完整日志（会卡住 Host）");
});

test("更早的内容够长时才调模型，并把摘要参数压到最短", async () => {
  const { services, calls } = makeServices();
  const result = await sendHandoff(services, { ...CONFIG, summarizeThreshold: 10 }, {
    sourceSessionId: "s1",
    messageId: "a3",
    target: { kind: "existing", sessionId: "s2" }
  });
  assert.equal(result.summarized, true);
  assert.equal(result.summaryMode, "model");
  assert.equal(calls.streamed.length, 1);
  assert.equal(calls.streamed[0].temperature, 0);
  assert.equal(calls.streamed[0].maxTokens, 480);
  assert.match(calls.prompted[0].content[0].text, /## 更早的讨论摘要\n这是摘要/);
});

test("send 到新会话但未指定工作区时沿用源会话 cwd", async () => {
  const { services, calls } = makeServices();
  await sendHandoff(services, CONFIG, { sourceSessionId: "s1", messageId: "a3", target: { kind: "new" } });
  assert.deepEqual(calls.created, [{ cwd: "/a" }]);
});

test("send 到已有会话：不新建、不命名，直接投递", async () => {
  const { services, calls } = makeServices();
  const result = await sendHandoff(services, CONFIG, {
    sourceSessionId: "s1",
    messageId: "a2",
    target: { kind: "existing", sessionId: "s2" }
  });
  assert.equal(result.sessionId, "s2");
  assert.equal(result.created, false);
  assert.equal(calls.created.length, 0);
  assert.equal(calls.renamed.length, 0);
  assert.equal(calls.prompted[0].sessionId, "s2");
  assert.equal(calls.prompted[0].mode, "queue");
});

test("create 只建空会话，不投递内容", async () => {
  const { services, calls } = makeServices();
  const result = await createTarget(services, { workspaceId: "w2" });
  assert.equal(result.sessionId, "new-1");
  assert.deepEqual(calls.created, [{ workspaceId: "w2" }]);
  assert.equal(calls.prompted.length, 0, "建会话不应该顺带发消息");
});

test("send 带预设 sessionId 时不再新建（客户端先建好、切过去以便侧栏排到最前）", async () => {
  const { services, calls } = makeServices();
  const result = await sendHandoff(services, CONFIG, {
    sourceSessionId: "s1",
    messageId: "a3",
    target: { kind: "new", workspaceId: "w2", sessionId: "preset-1" }
  });
  assert.equal(result.sessionId, "preset-1");
  assert.equal(result.created, false);
  assert.equal(calls.created.length, 0, "不该再建一个");
  assert.equal(calls.prompted[0].sessionId, "preset-1");
});

test("send 拒绝发回源会话自己", async () => {
  const { services } = makeServices();
  await assert.rejects(
    () => sendHandoff(services, CONFIG, { sourceSessionId: "s1", messageId: "a1", target: { kind: "existing", sessionId: "s1" } }),
    /不能把讨论发回它自己/
  );
});

test("send 在缺少内容时报错而不是发空消息", async () => {
  const { services, calls } = makeServices({
    sessionController: {
      async list() {
        return { items: [] };
      },
      async events() {
        return { cursor: -1, records: [], hasMore: false };
      }
    },
    sessionQuery: {
      async readSession() {
        return { session: { id: "s1" }, events: [] };
      },
      async readTitleSnapshots() {
        return [];
      }
    }
  });
  await assert.rejects(
    () => sendHandoff(services, CONFIG, { sourceSessionId: "s1", messageId: "a1", target: { kind: "new" } }),
    /没有可交接的内容/
  );
  assert.equal(calls.prompted.length, 0);
});

test("摘要失败时降级为节选，并说明原因", async () => {
  const { services, calls } = makeServices({
    llm: {
      stream() {
        throw new Error("provider down");
      }
    }
  });
  const result = await sendHandoff(services, { ...CONFIG, summarizeThreshold: 10 }, {
    sourceSessionId: "s1",
    messageId: "a3",
    target: { kind: "existing", sessionId: "s2" }
  });
  // 摘要挂了不能假装成功：降级成节选，并说明原因
  assert.equal(result.summarized, false);
  assert.equal(result.summaryMode, "excerpt");
  assert.match(result.summaryError, /provider down/);
  const bundle = calls.prompted[0].content[0].text;
  assert.match(bundle, /## 更早的讨论（原文节选）/);
  assert.match(bundle, /没能自动生成摘要/);
});

test("没有可用模型时只发原文", async () => {
  const { services, calls } = makeServices({ llm: undefined, agentDefaultModel: undefined });
  const result = await sendHandoff(services, CONFIG, {
    sourceSessionId: "s1",
    messageId: "a3",
    target: { kind: "existing", sessionId: "s2" }
  });
  assert.equal(result.summarized, false);
  const text = calls.prompted[0].content[0].text;
  assert.doesNotMatch(text, /更早的讨论摘要/);
  assert.match(text, /问题 2/);
});

test("listTitles 批量补标题，去重并忽略空 id", async () => {
  const { services } = makeServices();
  const result = await listTitles(services, ["s1", "s2", "s2", "", "s3"]);
  assert.deepEqual(Object.keys(result.titles).sort(), ["s1", "s2", "s3"]);
  assert.equal(result.titles.s2, "s2 标题");
});

test("listTitles 在会话服务报错时返回空表而不是抛错", async () => {
  const { services } = makeServices({
    sessionQuery: {
      async readTitleSnapshots() {
        throw new Error("read failed");
      }
    }
  });
  const result = await listTitles(services, ["s1"]);
  assert.deepEqual(result.titles, {});
});

test("readTurns 按轮往回翻页，凑够轮数才停", async () => {
  const newest = [turnStart(20), user(21, "u2", "最近的问题"), assistant(22, "a2", "最近的回答")];
  const older = [turnStart(10), user(11, "u1", "更早的问题"), assistant(12, "a1", "更早的回答"), turnEnd(13)];
  const calls = [];
  const services = {
    signal: () => new AbortController().signal,
    sessionController: {
      async events(request) {
        calls.push(request);
        if (request.beforeSeq === undefined) {
          return { records: newest.map((event) => ({ event })), hasMore: true };
        }
        return { records: older.map((event) => ({ event })), hasMore: false };
      }
    }
  };
  const result = await readTurns(services, "s1", { turns: 2, pageMessages: 10 });
  assert.equal(calls.length, 2, "一页不够两轮就要继续往回翻");
  assert.equal(calls[0].beforeSeq, undefined);
  assert.equal(calls[1].beforeSeq, 20, "用这一页最旧一条的 seq 往回翻");
  assert.deepEqual(result.events.map((event) => event.seq), [10, 11, 12, 13, 20, 21, 22]);
  assert.equal(result.hasMore, false);
});

test("长历史摘要失败时发尾部节选，并说明原因", async () => {
  const long = [];
  for (let index = 0; index < 6; index += 1) {
    long.push(turnStart(index * 10));
    long.push(user(index * 10 + 1, `u${index}`, `第 ${index + 1} 轮的问题：${"甲".repeat(40)}`));
    long.push(assistant(index * 10 + 2, `a${index}`, `第 ${index + 1} 轮的回答：${"乙".repeat(40)}`));
    long.push(turnEnd(index * 10 + 3));
  }
  const { services, calls } = makeServices({
    sessionController: {
      async list() {
        return { items: [{ sessionId: "s2", updatedAt: 1, blank: false, cwd: "/a" }] };
      },
      async events() {
        return { records: long.map((event) => ({ event })), hasMore: false };
      },
      async create() {
        throw new Error("不该建会话");
      },
      async prompt(request) {
        calls.prompted.push(request);
        return { accepted: true };
      },
      async rename() {
        return { title: "" };
      }
    },
    llm: {
      stream() {
        throw new Error("quota exceeded");
      }
    }
  });
  const result = await sendHandoff(
    services,
    { ...CONFIG, recentTurns: 2, summarizeThreshold: 100, summaryMaxChars: 120 },
    { sourceSessionId: "s2", target: { kind: "existing", sessionId: "s1" } }
  );
  assert.equal(result.summarized, false);
  assert.equal(result.summaryMode, "excerpt");
  assert.match(result.summaryError, /quota exceeded/);
  const bundle = calls.prompted[0].content[0].text;
  assert.match(bundle, /没能自动生成摘要/);
  // 节选取尾部：早期的轮次被丢掉，最近的一轮更早讨论还在
  assert.match(bundle, /第 4 轮|第 5 轮/);
  assert.doesNotMatch(bundle, /第 1 轮的问题/);
});

test("最后一轮没结束时提醒末尾回复可能不完整", async () => {
  const events = [
    turnStart(0),
    user(1, "u1", "问题一"),
    assistant(2, "a1", "回答一"),
    turnEnd(3),
    turnStart(4),
    user(5, "u2", "问题二"),
    assistant(6, "a2", "还在写")
  ];
  const { services, calls } = makeServices({
    sessionController: {
      async list() {
        return { items: [{ sessionId: "s2", updatedAt: 1, blank: false, cwd: "/a" }] };
      },
      async events() {
        return { records: events.map((event) => ({ event })), hasMore: false };
      },
      async prompt(request) {
        calls.prompted.push(request);
        return { accepted: true };
      }
    }
  });
  const result = await sendHandoff(services, CONFIG, {
    sourceSessionId: "s2",
    target: { kind: "existing", sessionId: "s1" }
  });
  assert.equal(result.summaryMode, "none", "两轮都算最近，没有更早的部分要摘要");
  assert.match(calls.prompted[0].content[0].text, /最后这一轮还没结束/);
});

test("modelFromEvents 从 request/header 读出会话实际用的模型", () => {
  const events = [
    { type: "user/message", seq: 1 },
    { type: "request/header", seq: 2, data: { header: { config: { provider: "opencode-go", model: "deepseek-v4.1-flash" } } } },
    { type: "request/header", seq: 3, data: { header: { config: { provider: "p2", model: "m2", reasoningEffort: "high" } } } }
  ];
  assert.deepEqual(modelFromEvents(events), { provider: "p2", model: "m2", reasoningEffort: "high" });
  assert.equal(modelFromEvents([{ type: "user/message", seq: 1 }]), undefined);
  // 优先用日志，其次 agents，最后默认模型
  const services = {
    agents: { get: () => ({ model: { current: () => ({ provider: "agent", model: "m" }) } }) },
    agentDefaultModel: { currentSelection: () => ({ provider: "default", model: "d" }) }
  };
  assert.deepEqual(modelFor(services, "s1", events), { provider: "p2", model: "m2", reasoningEffort: "high" });
  assert.deepEqual(modelFor(services, "s1", []), { provider: "agent", model: "m" });
  assert.deepEqual(modelFor({ agentDefaultModel: services.agentDefaultModel }, "s1", []), { provider: "default", model: "d" });
});

test("拿不到 llm 服务时说明原因，不发碎片", async () => {
  const long = [];
  for (let index = 0; index < 4; index += 1) {
    long.push(turnStart(index * 10), user(index * 10 + 1, `u${index}`, `问题 ${index}：${"甲".repeat(50)}`), assistant(index * 10 + 2, `a${index}`, `回答 ${index}：${"乙".repeat(50)}`), turnEnd(index * 10 + 3));
  }
  const { services, calls } = makeServices({
    llm: undefined,
    sessionController: {
      async list() { return { items: [{ sessionId: "s2", updatedAt: 1, blank: false, cwd: "/a" }] }; },
      async events() { return { records: long.map((event) => ({ event })), hasMore: false }; },
      async prompt(request) { calls.prompted.push(request); return { accepted: true }; }
    }
  });
  const result = await sendHandoff(services, { ...CONFIG, recentTurns: 1, summarizeThreshold: 50 }, {
    sourceSessionId: "s2",
    target: { kind: "existing", sessionId: "s1" }
  });
  assert.equal(result.summaryMode, "excerpt");
  assert.match(result.summaryError, /llm 服务没接上/);
});
