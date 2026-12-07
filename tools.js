// 工具层：把「把需求派给另一个会话」做成对话里能调的四个工具。
//
// 和按钮那条路的关系：按钮带走整段讨论、要求目标先复述再等指示；工具只带走一段
// 自包含的任务描述，目标直接开工。两条路共用 handoff.js 的会话发现与投递，
// 互不影响——工具注册失败也只是没有工具，按钮照旧。
//
// 几个刻意的取舍：
//   1. 不做语义匹配。「名称差不多的会话」交给模型自己从 handoff_targets 里挑，
//      这里只做字面匹配（完全相同 / 互相包含 / 字二元组重合），命中唯一才发。
//   2. 匹配不上不是错误，是一份候选清单：模型可以换说法再来，也可以直接把
//      sessionId 交给它。
//   3. 所有对外结果都是数据，不是异常：ok/reason 描述发生了什么，让模型自己决定
//      下一步。只有参数明显写错才抛。
import { clamp, composeTaskMessage, readUtterance } from "./context.js";
import { createTarget, listTargets, nameSession, readSessionTitle, readSourceMeta, readTail } from "./handoff.js";

const MAX_CANDIDATES = 5;
const MAX_LISTED_PER_WORKSPACE = 80;
const MAX_LISTED_TOTAL = 120;
const REPLY_MAX_CHARS = 4000;
const WAIT_DEFAULT_MS = 45_000;
const WAIT_CAP_MS = 90_000;
const POLL_MS = 2_000;

/**
 * render 的参数顺序。
 * 执行器调用的是 `render(args, value)`（`defineTool` 与 harness.defineTool 都把
 * 参数原样透传），但这里再兜一层：只传一个参数时那个参数就是结果。
 * @param {unknown} args 工具入参
 * @param {unknown} value 执行结果
 * @returns {object} 要渲染的结果
 */
function resultOf(args, value) {
  if (value !== undefined && value !== null && typeof value === "object") return value;
  return args !== null && typeof args === "object" ? args : {};
}

/** 一次把结果包成一条文本内容块。 */
function text(content) {
  return [{ type: "text", text: content }];
}

function shortId(sessionId) {
  return typeof sessionId === "string" ? sessionId.slice(-8) : "????";
}

/** 渲染文本里的可回填 id 片段：模型只能看到渲染结果，短 id 它抄不全。 */
function idTag(sessionId) {
  return typeof sessionId === "string" && sessionId.length > 0 ? `id=${sessionId}` : "id=?";
}

/** 「3 分钟前」这种粗粒度时间，列表里够用。 */
function ago(at) {
  if (!Number.isFinite(at) || at <= 0) return "时间未知";
  const minutes = Math.floor((Date.now() - at) / 60_000);
  if (minutes < 1) return "刚刚";
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days} 天前`;
  return `${Math.floor(days / 30)} 个月前`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

function signalOf(services) {
  return services.signal?.() ?? new AbortController().signal;
}

/**
 * 把这次工具执行的取消信号换成服务集合的信号。
 * 不换的话，工具超时或用户中断都停不下正在轮询的等待——执行器已经放弃，
 * 我们还在后台继续读日志。
 */
function withSignal(serviceSet, signal) {
  if (signal === undefined || signal === null) return serviceSet;
  return { ...serviceSet, signal: () => signal };
}

/** 当前工具的调用会话，用来判断「目标不能是它自己」。 */
function sessionIdOf(execution) {
  const fromAgent = execution?.agent?.session?.id;
  if (typeof fromAgent === "string" && fromAgent.length > 0) return fromAgent;
  const fromExecution = execution?.session?.id;
  return typeof fromExecution === "string" && fromExecution.length > 0 ? fromExecution : undefined;
}

/** 规范化标题：去掉空白、标点和大小写差异，只留可比较的字符。 */
export function normalizeTitle(value) {
  return String(value ?? "")
    .toLowerCase()
    .replace(/[\s\-_·:：,，。.!！?？'"“”‘’()（）[\]【】/\\|]/g, "");
}

/** 字二元组重合计分：中文没有空格，「会话列表」和「列表会话」要能对上。 */
export function overlapScore(needle, haystack) {
  if (needle.length === 0 || haystack.length === 0) return 0;
  const grams = new Set();
  for (let index = 0; index + 1 < needle.length; index += 1) grams.add(needle.slice(index, index + 2));
  if (grams.size === 0) return haystack.includes(needle) ? 1 : 0;
  let hits = 0;
  for (const gram of grams) if (haystack.includes(gram)) hits += 1;
  return hits / grams.size;
}

/**
 * 在一组工作区里按标题找目标会话。
 * 命中唯一才返回 hit；多个 → ambiguous（列候选）；一个都没有 → none（列最接近的）。
 * @param {Array<object>} groups listTargets 的工作区分组
 * @param {{ title?: string, workspaceId?: string }} request 查询
 * @returns {{ kind: 'hit'|'ambiguous'|'none', session?: object, candidates: object[] }}
 */
export function matchTarget(groups, request) {
  const workspaceId =
    typeof request?.workspaceId === "string" && request.workspaceId.trim().length > 0
      ? request.workspaceId.trim()
      : undefined;
  const pool = [];
  for (const group of Array.isArray(groups) ? groups : []) {
    if (workspaceId !== undefined && group.id !== workspaceId) continue;
    for (const session of Array.isArray(group.sessions) ? group.sessions : []) {
      pool.push({ ...session, workspaceId: group.id, workspaceTitle: group.title });
    }
  }
  const wanted = typeof request?.title === "string" ? request.title.trim() : "";
  if (wanted.length === 0) return { kind: "none", candidates: pool.slice(0, MAX_CANDIDATES) };

  const needle = normalizeTitle(wanted);
  const exact = pool.filter((session) => normalizeTitle(session.title) === needle);
  if (exact.length === 1) return { kind: "hit", session: exact[0], candidates: exact };
  if (exact.length > 1) return { kind: "ambiguous", candidates: exact.slice(0, MAX_CANDIDATES) };

  const partial = pool.filter((session) => {
    const title = normalizeTitle(session.title);
    return title.length > 0 && (title.includes(needle) || needle.includes(title));
  });
  if (partial.length === 1) return { kind: "hit", session: partial[0], candidates: partial };
  if (partial.length > 1) return { kind: "ambiguous", candidates: partial.slice(0, MAX_CANDIDATES) };

  const scored = pool
    .map((session) => ({ session, score: overlapScore(needle, normalizeTitle(session.title)) }))
    .filter((entry) => entry.score >= 0.34)
    .sort((left, right) => right.score - left.score);
  return { kind: "none", candidates: scored.slice(0, MAX_CANDIDATES).map((entry) => entry.session) };
}

/** 投递之后才出现的助手正文。 */
export function assistantAfter(events, baselineSeq) {
  const answers = [];
  for (const event of Array.isArray(events) ? events : []) {
    if (event?.type !== "assistant/message") continue;
    const seq = Number.isFinite(event.seq) ? event.seq : 0;
    if (Number.isFinite(baselineSeq) && seq <= baselineSeq) continue;
    const utterance = readUtterance(event);
    if (utterance !== null && utterance.role === "assistant" && utterance.text.length > 0) {
      answers.push({ seq, text: utterance.text, interrupted: utterance.interrupted === true });
    }
  }
  return answers;
}

/** 会话日志里最后一条事件的 seq，作为「投递前」的基线。 */
async function lastSeq(services, sessionId) {
  try {
    const tail = await readTail(services, sessionId, 1);
    const last = tail.events.at(-1);
    return Number.isFinite(last?.seq) ? last.seq : 0;
  } catch {
    return 0;
  }
}

/**
 * 目标在不在跑。
 * 查不到时返回 null（未知）：调用方对「未知」要保守处理——既不能因为查不到就
 * 判定它完成了，也不该在派单时武断拒绝。
 */
async function isRunning(services, sessionId) {
  try {
    const listed = await services.sessionController.list({}, signalOf(services));
    const item = (Array.isArray(listed?.items) ? listed.items : []).find((entry) => entry?.sessionId === sessionId);
    if (item === undefined) return null;
    return item?.running === true;
  } catch {
    return null;
  }
}

async function titleOfSession(services, sessionId) {
  try {
    return await readSessionTitle(services, sessionId);
  } catch {
    return undefined;
  }
}

function describeTarget(session) {
  if (session === undefined || session === null) return "未知会话";
  const workspace = typeof session.workspaceTitle === "string" && session.workspaceTitle.length > 0
    ? `（${session.workspaceTitle}）`
    : "";
  return `${session.title}${workspace} · ${shortId(session.sessionId)}`;
}

function candidateLines(candidates) {
  if (!Array.isArray(candidates) || candidates.length === 0) return "（没有相近的会话）";
  return candidates
    .map((session) => `- ${session.title}${session.workspaceTitle ? `（${session.workspaceTitle}）` : ""} · ${shortId(session.sessionId)}${session.running ? " · 在跑" : ""}`)
    .join("\n");
}

/** 按 requestId 在日志里找我们投递的那条 user/message。 */
export function locateHandoffMessage(events, requestId) {
  if (typeof requestId !== "string" || requestId.length === 0) return null;
  for (const event of Array.isArray(events) ? events : []) {
    if (event?.type !== "user/message") continue;
    if (event.data?.source?.rpcId !== requestId) continue;
    if (Number.isFinite(event.seq)) return event.seq;
  }
  return null;
}

/**
 * 我们这条消息所在的那一轮：结束了没有、这一轮最后一条文字是什么。
 *
 * 判据从"任意新文本 + 空闲"换成"**这一单的轮次**出现 turn/end"：中间步骤的过程话、
 * 目标自己跑的其他轮次，都不会再被当成结论。
 */
export function turnOutcome(events, ourSeq) {
  const list = Array.isArray(events) ? events : [];
  if (!Number.isFinite(ourSeq)) return null;
  let turnNo;
  let turnStartSeq = Number.NEGATIVE_INFINITY;
  for (const event of list) {
    if (event?.type !== "turn/start") continue;
    if (!Number.isFinite(event.seq) || event.seq > ourSeq) continue;
    if (event.seq > turnStartSeq) {
      turnStartSeq = event.seq;
      turnNo = event.data?.turn;
    }
  }
  const inTurn = (event) => {
    if (turnNo !== undefined) return event?.data?.turn === turnNo;
    return Number.isFinite(event?.seq) && event.seq > ourSeq;
  };
  let ended = null;
  let reply = null;
  let laterTurn = false;
  for (const event of list) {
    // 窗口里已经出现后续轮次，说明我们这一轮更早以前就结束了（只是 turn/end 被挤出窗口）。
    if (event?.type === "turn/start") {
      const after = Number.isFinite(event.seq) && event.seq > ourSeq;
      const newer = Number.isFinite(event.data?.turn) && turnNo !== undefined && event.data.turn > turnNo;
      if (after || newer) laterTurn = true;
    }
    if (!inTurn(event)) continue;
    if (event.type === "turn/end") ended = { seq: event.seq, reason: event.data?.reason };
    if (event.type === "assistant/message") {
      const utterance = readUtterance(event);
      if (utterance !== null && utterance.role === "assistant" && utterance.text.length > 0) {
        reply = { seq: event.seq, text: utterance.text, interrupted: utterance.interrupted === true };
      }
    }
  }
  return { turnNo, ended, reply, laterTurn };
}

/**
 * 等到目标会话把我们这一单做完。
 *
 * 有 requestId 时用轮次判据（我们那条消息 → 它所在轮次的 turn/end），
 * 没有时退回旧判据（基线之后的新文本 + 连续两次空闲），按钮派出去的老记录走这条。
 */
async function waitOutcome(services, { sessionId, baselineSeq, requestId, timeoutMs, signal }) {
  const started = Date.now();
  const limit = Math.max(1_000, Math.min(timeoutMs, WAIT_CAP_MS));
  const cancel = signal ?? signalOf(services);
  const elapsed = () => Date.now() - started;
  let lastAnswer = null;
  let running = true;
  let visible = true;
  let confirmed = 0;
  let ourSeq = Number.NaN;
  const byTurn = typeof requestId === "string" && requestId.length > 0;

  while (elapsed() < limit) {
    if (cancel.aborted === true) {
      return {
        state: "aborted",
        reply: lastAnswer,
        running,
        visible,
        interrupted: lastAnswer?.interrupted === true,
        elapsedMs: elapsed()
      };
    }
    let tail = null;
    try {
      tail = await readTail(services, sessionId, 80);
    } catch {
      tail = null;
    }
    if (tail !== null) {
      if (byTurn) {
        if (!Number.isFinite(ourSeq)) ourSeq = locateHandoffMessage(tail.events, requestId) ?? Number.NaN;
        if (Number.isFinite(ourSeq)) {
          const window = turnOutcome(tail.events, ourSeq);
          if (window !== null && (window.ended !== null || window.laterTurn === true)) {
            return {
              state: "done",
              reply: window.reply,
              running: false,
              visible: true,
              interrupted: window.reply?.interrupted === true,
              turnReason: window.ended?.reason,
              elapsedMs: elapsed()
            };
          }
        }
      } else {
        const answers = assistantAfter(tail.events, baselineSeq);
        if (answers.length > 0) lastAnswer = answers.at(-1);
      }
    }

    const looked = await isRunning(services, sessionId);
    if (looked === null) visible = false;
    running = looked === true;

    if (!byTurn) {
      if (looked === false && lastAnswer !== null) {
        confirmed += 1;
        if (confirmed >= 2) {
          return { state: "done", reply: lastAnswer, running: false, visible, interrupted: lastAnswer.interrupted === true, elapsedMs: elapsed() };
        }
      } else {
        confirmed = 0;
      }
    }
    await sleepUnless(cancel, Math.min(POLL_MS, Math.max(0, limit - elapsed())));
  }

  return {
    state: "timeout",
    reply: lastAnswer,
    running,
    visible,
    interrupted: lastAnswer?.interrupted === true,
    elapsedMs: elapsed(),
    ourSeq: Number.isFinite(ourSeq) ? ourSeq : undefined
  };
}

/** 可被打断的 sleep：把长等待切成小段，取消后立刻返回。 */
async function sleepUnless(signal, ms) {
  const until = Date.now() + Math.max(0, ms);
  while (Date.now() < until) {
    if (signal.aborted === true) return;
    await sleep(Math.min(100, until - Date.now()));
  }
}

const TARGET_SCHEMA = {
  type: "object",
  properties: {
    kind: { type: "string", enum: ["session", "pick", "new"] },
    sessionId: { type: "string" },
    title: { type: "string" },
    workspaceId: { type: "string" }
  },
  required: ["kind"]
};

const SEND_RESULT_SCHEMA = {
  type: "object",
  properties: {
    ok: { type: "boolean" },
    reason: { type: "string" },
    message: { type: "string" },
    sessionId: { type: "string" },
    targetTitle: { type: "string" },
    created: { type: "boolean" },
    jobId: { type: "string" },
    taskChars: { type: "integer" },
    composed: { type: "string" },
    candidates: { type: "array", items: { type: "string" } },
    wait: {
      type: "object",
      properties: {
        state: { type: "string" },
        elapsedMs: { type: "number" },
        reply: { type: "string" }
      }
    }
  },
  required: ["ok", "message"]
};

/**
 * 构造四个工具定义。
 * @param {{ services: () => object, config: object, jobs: object, logger?: object }} deps
 * @returns {Array<object>} ctx.tools.register 的定义数组
 */
export function buildTools({ services, config, jobs, logger }) {
  const targetsTool = {
    name: "handoff_targets",
    description:
      "列出所有工作区里的会话（序号、标题、空闲/在跑、最近活动）。想把任务派给另一个会话但不确定" +
      "有哪些时先调它；handoff_send 按标题匹配不上时也用它拿全量清单。",
    parameters: {
      type: "object",
      properties: {
        workspaceId: { type: "string", description: "只看某个工作区" }
      }
    },
    output: {
      schema: {
        type: "object",
        properties: {
          total: { type: "integer" },
          listed: { type: "integer" },
          message: { type: "string" },
          groups: {
            type: "array",
            items: {
              type: "object",
              properties: {
                workspaceId: { type: "string" },
                title: { type: "string" },
                sessions: {
                  type: "array",
                  items: {
                    type: "object",
                    properties: {
                      index: { type: "integer" },
                      sessionId: { type: "string" },
                      title: { type: "string" },
                      running: { type: "boolean" },
                      updatedAt: { type: "number" }
                    }
                  }
                }
              }
            }
          }
        },
        required: ["total", "groups"]
      },
      render: (args, value) => text(renderTargets(resultOf(args, value)))
    },
    timeoutMs: 20_000,
    async execute(args, execution) {
      const listed = await listTargets(withSignal(services(), execution?.signal));
      if (listed?.error !== undefined && (listed.groups?.length ?? 0) === 0) {
        return { total: 0, groups: [], listed: 0, message: `列不出会话：${listed.error.message ?? "未知错误"}` };
      }
      const only = typeof args?.workspaceId === "string" ? args.workspaceId.trim() : "";
      const pool = [];
      const totals = new Map();
      for (const group of listed.groups ?? []) {
        if (only.length > 0 && group.id !== only) continue;
        for (const session of group.sessions ?? []) {
          pool.push({ group, session });
          totals.set(group.id, (totals.get(group.id) ?? 0) + 1);
        }
      }
      // 会话可能上百个，全塞进上下文会淹掉对话；但截断必须丢**最旧的**，
      // 而不是因为遍历顺序丢掉后面整个工作区。
      pool.sort((left, right) => (right.session.updatedAt ?? 0) - (left.session.updatedAt ?? 0));
      const perGroup = new Map();
      const grouped = new Map();
      let listedCount = 0;
      for (const { group, session } of pool) {
        if (listedCount >= MAX_LISTED_TOTAL) break;
        const used = perGroup.get(group.id) ?? 0;
        if (used >= MAX_LISTED_PER_WORKSPACE) continue;
        perGroup.set(group.id, used + 1);
        listedCount += 1;
        let bucket = grouped.get(group.id);
        if (bucket === undefined) {
          bucket = { workspaceId: group.id, title: group.title, sessions: [] };
          grouped.set(group.id, bucket);
        }
        bucket.sessions.push({
          index: listedCount,
          sessionId: session.sessionId,
          title: session.title,
          running: session.running === true,
          updatedAt: session.updatedAt
        });
      }
      const groups = [...grouped.values()].map((bucket) => ({
        ...bucket,
        omitted: Math.max(0, (totals.get(bucket.workspaceId) ?? bucket.sessions.length) - bucket.sessions.length)
      }));
      return { total: pool.length, groups, listed: listedCount };
    }
  };

  const sendTool = {
    name: "handoff_send",
    description:
      "把一件任务派给另一个会话去做（不是复制对话，只发一条自包含的任务描述）。task 必须由你从" +
      "当前讨论里提炼：做什么、范围、约束、验收标准——对方看不到这段讨论。" +
      "target: {kind:'session',sessionId} 指定；{kind:'pick',title} 按标题唯一匹配；" +
      "{kind:'new',workspaceId?} 新开一个会话；不给 workspaceId 就落在当前会话所在的工作区。" +
      "只有用户明确说要新开会话才用 new。",
    parameters: {
      type: "object",
      properties: {
        target: TARGET_SCHEMA,
        task: { type: "string", description: "自包含的任务描述，几十到几百字" },
        dry_run: { type: "boolean", description: "只看会发出去的正文，不真发" },
        wait: { type: "boolean", description: "投递后最多等约 45 秒拿回复，默认不等" }
      },
      required: ["target", "task"]
    },
    output: { schema: SEND_RESULT_SCHEMA, render: (args, value) => text(renderSend(resultOf(args, value))) },
    timeoutMs: 130_000,
    async execute(args, execution) {
      return sendHandoffTool({ args, execution, services, config, jobs, logger });
    }
  };

  const waitTool = {
    name: "handoff_wait",
    description:
      "看一个会话的当前状态；默认最多等 45 秒，等到它给出新回复就返回。超时不算失败，再调一次继续等。",
    parameters: {
      type: "object",
      properties: {
        sessionId: { type: "string" },
        timeoutMs: { type: "integer", description: "最多等多久，默认 45000，最大 90000" }
      },
      required: ["sessionId"]
    },
    output: {
      schema: {
        type: "object",
        properties: {
          sessionId: { type: "string" },
          state: { type: "string" },
          running: { type: "boolean" },
          elapsedMs: { type: "number" },
          baselineSeq: { type: "number" },
          reply: { type: "string" },
          message: { type: "string" }
        },
        required: ["sessionId", "state", "message"]
      },
      render: (args, value) => text(renderWait(resultOf(args, value)))
    },
    timeoutMs: 130_000,
    async execute(args, execution) {
      const serviceSet = withSignal(services(), execution?.signal);
      const sessionId = typeof args?.sessionId === "string" ? args.sessionId.trim() : "";
      if (sessionId.length === 0) throw new Error("handoff_wait 需要 sessionId");
      const job = jobs.latestForTarget(sessionId);
      const baselineSeq = Number.isFinite(job?.baselineSeq) ? job.baselineSeq : await lastSeq(serviceSet, sessionId);
      const requestId = typeof job?.requestId === "string" ? job.requestId : undefined;
      const timeoutMs = Number.isFinite(args?.timeoutMs) ? args.timeoutMs : WAIT_DEFAULT_MS;
      const outcome = await waitOutcome(serviceSet, { sessionId, baselineSeq, requestId, timeoutMs, signal: signalOf(serviceSet) });
      if (outcome.state === "done" && job !== null && job !== undefined) {
        jobs.update(job.id, { status: "replied", repliedAt: Date.now() });
      }
      const reply = outcome.reply === null || outcome.reply === undefined ? "" : clamp(outcome.reply.text, REPLY_MAX_CHARS);
      return {
        sessionId,
        state: outcome.state,
        running: outcome.running === true,
        elapsedMs: outcome.elapsedMs,
        baselineSeq,
        reply,
        message:
          (outcome.state === "done"
            ? outcome.reply === "" || outcome.reply === undefined
              ? "对方这一轮结束了，但没有文字回复（可能只做了工具调用）："
              : outcome.interrupted === true
                ? "对方这条回复被中断，可能不完整："
                : "对方回复了："
            : outcome.state === "aborted"
              ? "这次等待被取消（工具超时或用户中断）；可以再调一次继续等。"
              : describeOutcome(outcome).trim() + " ")
      };
    }
  };

  const jobsTool = {
    name: "handoff_jobs",
    description: "列出从这个会话派出去的活、目标会话和状态。用户问「那个活做得怎么样了」时先看它。",
    parameters: { type: "object", properties: { limit: { type: "integer" } } },
    output: {
      schema: {
        type: "object",
        properties: {
          total: { type: "integer" },
          jobs: {
            type: "array",
            items: {
              type: "object",
              properties: {
                id: { type: "string" },
                target: { type: "string" },
                targetTitle: { type: "string" },
                status: { type: "string" },
                createdAt: { type: "number" },
                taskChars: { type: "integer" }
              }
            }
          }
        },
        required: ["total", "jobs"]
      },
      render: (args, value) => text(renderJobs(resultOf(args, value)))
    },
    timeoutMs: 10_000,
    async execute(args, execution) {
      const limit = Number.isFinite(args?.limit) ? Math.max(1, Math.min(args.limit, 50)) : 20;
      const source = sessionIdOf(execution);
      const mine = jobs.list().filter((job) => source === undefined || job.source === source);
      const items = mine.slice(0, limit).map((job) => ({
        id: job.id,
        target: job.target,
        targetTitle: job.targetTitle ?? "",
        status: job.status ?? "sent",
        createdAt: job.createdAt ?? 0,
        taskChars: Number.isFinite(job.taskChars) ? job.taskChars : 0
      }));
      const all = mine;
      return { total: all.length, jobs: items };
    }
  };

  return [targetsTool, sendTool, waitTool, jobsTool];
}

/**
 * 把四个工具挂到 tools 服务上。
 *
 * 单独抽出来是为了能用一个假的 ctx 测：真机上这段一旦抛错，表现是「插件的按钮还在、
 * 但模型看不到工具」，很难在界面上分辨，所以这里刻意写得没有惊喜——全部 try/catch，
 * 注册失败只 warn。
 * @param {object} ctx Cordis 上下文（有 inject / effect / logger）
 * @param {{ services: () => object, config: object, jobs: object }} deps 依赖
 * @returns {boolean} 是否成功走完注册流程（不代表工具已激活）
 */
export function attachTools(ctx, deps) {
  try {
    ctx.inject(["tools"], (toolsCtx) => {
      try {
        const definitions = buildTools({ ...deps, logger: ctx.logger });
        toolsCtx.effect(() => {
          const disposers = definitions.map((definition) => toolsCtx.tools.register(definition));
          return () => {
            for (const dispose of disposers) {
              try {
                dispose();
              } catch {
                // 注销失败没有补救手段，忽略。
              }
            }
          };
        }, "session-handoff tools");
      } catch (error) {
        ctx.logger?.warn?.(`session-handoff: 工具注册失败（按钮不受影响）：${String(error)}`);
      }
    });
    return true;
  } catch (error) {
    ctx.logger?.warn?.(`session-handoff: 无法注入 tools（按钮不受影响）：${String(error)}`);
    return false;
  }
}

/** handoff_send 的实现；返回数据而不是抛错，让模型自己决定下一步。 */
async function sendHandoffTool({ args, execution, services, config, jobs, logger }) {
  const serviceSet = withSignal(services(), execution?.signal);
  const task = typeof args?.task === "string" ? args.task.trim() : "";
  if (task.length < 8) {
    return { ok: false, reason: "bad-task", message: "task 太短：写清要做什么、范围、验收标准，对方看不到这段讨论。" };
  }
  const sourceSessionId = sessionIdOf(execution);
  const target = args?.target ?? {};
  const kind = target.kind === "session" ? "session" : target.kind === "pick" ? "pick" : target.kind === "new" ? "new" : null;
  if (kind === null) {
    return { ok: false, reason: "bad-target", message: "target.kind 必须是 session / pick / new。" };
  }
  const dryRun = args?.dry_run === true;

  // 用**未截断**的完整清单：按 id 派活要能命中任何会话，预览也要说清落点。
  // 截断只发生在 handoff_targets 的输出里，不该影响这里的判断。
  const listed = await listTargets(serviceSet);
  const groups = Array.isArray(listed?.groups) ? listed.groups : [];

  let sessionId;
  let targetTitle;
  let createRequest;
  let placeNote = "";

  if (kind === "new") {
    // 新建会话默认落在**当前会话所在的工作区**：和按钮那条路一样先读源会话的 cwd，
    // Host 会据此把它挂进同一个工作区。只有读不到 cwd 时才退回按分组推断。
    const requested = typeof target.workspaceId === "string" ? target.workspaceId.trim() : "";
    let workspaceId = requested.length > 0 ? requested : undefined;
    let cwd;
    if (workspaceId === undefined && sourceSessionId !== undefined) {
      const meta = await readSourceMeta(serviceSet, sourceSessionId);
      cwd = meta.cwd;
      if (cwd === undefined) workspaceId = findInGroups(groups, sourceSessionId)?.workspaceId;
    }
    createRequest = { workspaceId, cwd };
    placeNote =
      workspaceId !== undefined
        ? `工作区「${workspaceLabel(groups, workspaceId)}」`
        : cwd !== undefined
          ? `当前工作区（${cwd}）`
          : "默认工作区";
    targetTitle = `新会话（${placeNote}）`;
  } else if (kind === "session") {
    const wanted = typeof target.sessionId === "string" ? target.sessionId.trim() : "";
    if (wanted.length === 0) return { ok: false, reason: "bad-target", message: "kind=session 时必须给 sessionId。" };
    const found = findInGroups(groups, wanted);
    if (found === undefined) {
      return {
        ok: false,
        reason: "not-found",
        message: `没找到会话 ${shortId(wanted)}（sessionId 要整段复制，或至少末 8 位）。先调 handoff_targets 拿准确清单。`,
        candidates: []
      };
    }
    sessionId = found.sessionId;
    targetTitle = found.title;
  } else {
    const wantedTitle = typeof target.title === "string" ? target.title.trim() : "";
    if (wantedTitle.length === 0) {
      return {
        ok: false,
        reason: "bad-target",
        message: "kind=pick 时必须给 title（会话标题的一部分也可以）；不确定标题就先调 handoff_targets。"
      };
    }
    const matched = matchTarget(groups, { ...target, title: wantedTitle });
    if (matched.kind === "ambiguous") {
      return {
        ok: false,
        reason: "ambiguous",
        message: `「${target.title}」匹配到多个会话，没发。改用 target.sessionId 指定其中一个：\n${candidateLines(matched.candidates)}`,
        candidates: matched.candidates.map((session) => `${session.title} · ${session.sessionId}`)
      };
    }
    if (matched.kind === "none") {
      return {
        ok: false,
        reason: "not-found",
        message:
          `没有标题含「${target.title}」的会话，没发。最接近的是：\n${candidateLines(matched.candidates)}\n` +
          "换个说法再试，或直接给 target.sessionId；也可以调 handoff_targets 看全量。",
        candidates: matched.candidates.map((session) => `${session.title} · ${session.sessionId}`)
      };
    }
    sessionId = matched.session.sessionId;
    targetTitle = matched.session.title;
  }

  if (sourceSessionId !== undefined && sessionId !== undefined && sessionId === sourceSessionId) {
    return { ok: false, reason: "same-session", message: "目标就是这个会话自己，不用派。" };
  }

  const sourceTitle = sourceSessionId === undefined ? undefined : await titleOfSession(serviceSet, sourceSessionId);
  const composed = composeTaskMessage({ task, sourceTitle });

  // dry_run 必须在**任何写操作之前**返回：预览不该建会话、不该改名、不该投递，
  // 也不该因为目标正在跑而被拒绝。
  if (dryRun) {
    const where = sessionId === undefined ? `${targetTitle}（还没建）` : `${targetTitle ?? shortId(sessionId)} · ${idTag(sessionId)}`;
    return {
      ok: true,
      reason: "dry-run",
      message: `预览，还没发。目标：${where}；正文 ${composed.length} 字。没有建会话、没有改名、没有投递。`,
      sessionId: sessionId ?? "",
      targetTitle,
      created: false,
      taskChars: task.length,
      composed
    };
  }

  let created = false;
  let queued = false;
  if (kind === "new") {
    const result = await createTarget(serviceSet, createRequest);
    sessionId = result.sessionId;
    created = true;
    targetTitle = `新会话 · ${shortId(sessionId)}`;
    if (config?.nameNewSessions !== false && sourceSessionId !== undefined) {
      const title = await titleOfSession(serviceSet, sourceSessionId);
      if (title !== undefined) {
        await nameSession(serviceSet, sessionId, title);
        targetTitle = `来自：${title}`;
      }
    }
  } else {
    // 忙检查挪到"真要发"之前：预览不该被目标正在跑挡住。
    const looked = await isRunning(serviceSet, sessionId);
    if (looked === true) {
      return {
        ok: false,
        reason: "busy",
        message: `「${targetTitle}」正在跑，等它这轮结束再派；想先看正文就加 dry_run:true。`,
        sessionId
      };
    }
    if (looked === null) queued = true;
  }

  const requestId = `handoff-tool-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const beforeSeq = created ? 0 : await lastSeq(serviceSet, sessionId);
  try {
    await serviceSet.sessionController.prompt(
      { sessionId, requestId, mode: "queue", content: [{ type: "text", text: composed }] },
      signalOf(serviceSet)
    );
  } catch (error) {
    logger?.warn?.(`session-handoff: 派单投递失败：${String(error)}`);
    return { ok: false, reason: "prompt-failed", message: `投递失败：${String(error?.message ?? error)}`, sessionId };
  }

  // 基线用**我们这条消息自己的 seq**，不是投递前的 cursor：排队时目标可能先跑完
  // 别的活，那一轮的 turn/end 会被误当成"我们这单做完了"。
  const baselineSeq = await baselineFor(serviceSet, sessionId, requestId, beforeSeq);

  const job = jobs.add({
    source: sourceSessionId,
    target: sessionId,
    targetTitle: targetTitle ?? shortId(sessionId),
    created: created === true,
    baselineSeq,
    requestId,
    taskChars: task.length,
    task: task.slice(0, 500),
    status: "sent"
  });

  const result = {
    ok: true,
    message:
      (created
        ? `已开新会话「${targetTitle ?? shortId(sessionId)}」并派过去（${task.length} 字任务）。`
        : `已派给「${targetTitle ?? shortId(sessionId)}」（${task.length} 字任务）。`) +
      (queued ? "查不到目标状态，可能还在排队。" : ""),
    sessionId,
    targetTitle,
    created,
    jobId: job.id,
    taskChars: task.length
  };

  if (args?.wait === true) {
    try {
      const outcome = await waitOutcome(serviceSet, {
        sessionId,
        baselineSeq,
        requestId,
        timeoutMs: WAIT_DEFAULT_MS,
        signal: signalOf(serviceSet)
      });
      jobs.update(job.id, outcome.state === "done" ? { status: "replied", repliedAt: Date.now() } : { status: "sent" });
      result.wait = {
        state: outcome.state,
        elapsedMs: outcome.elapsedMs,
        reply: outcome.reply === null || outcome.reply === undefined ? "" : clamp(outcome.reply.text, REPLY_MAX_CHARS)
      };
      result.message += describeOutcome(outcome);
    } catch (error) {
      logger?.warn?.(`session-handoff: 等待回复失败（单已派出）：${String(error)}`);
      result.wait = { state: "error", elapsedMs: 0, reply: "", error: String(error?.message ?? error) };
      result.message += `单已派出，但等待时出错：${String(error?.message ?? error)}。稍后用 handoff_wait 再等。`;
    }
  }

  return result;
}

/** 把等待结果翻译成一句人话，send 和 wait 共用。 */
function describeOutcome(outcome) {
  if (outcome.state === "done") {
    if (outcome.reply === null || outcome.reply === undefined) {
      return " 对方这一轮结束了，但没有文字回复（可能只做了工具调用）——需要结论就去看那个会话。";
    }
    return outcome.interrupted === true ? " 对方这条回复被中断，可能不完整。" : " 对方已回复。";
  }
  if (outcome.state === "aborted") return " 等待被取消。";
  if (outcome.visible === false) return " 查不到这个目标会话（可能已删除或不可见）。";
  if (outcome.running === true) return " 目标还在跑，没等到这一轮结束；稍后用 handoff_wait 继续等。";
  return " 还没等到这一轮结束，稍后用 handoff_wait 继续等。";
}

/**
 * 等我们那条消息落盘，拿它的 seq 当基线。
 *
 * `prompt` 只是持久化入队，返回时日志可能还没写入；直接取 `lastSeq` 会漏掉随后
 * 才落盘的、属于**上一轮**的 tail 事件。找不到就退回投递前的 cursor。
 */
async function baselineFor(services, sessionId, requestId, fallback) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const tail = await readTail(services, sessionId, 20);
      const seq = locateHandoffMessage(tail.events, requestId);
      if (Number.isFinite(seq)) return seq;
    } catch {
      // 读不到就再试，最后一次退回 fallback。
    }
    if (attempt < 2) await sleepUnless(signalOf(services), 300);
  }
  return Number.isFinite(fallback) ? fallback : 0;
}

/** 工作区 id 换成标题，找不到就用 id 本身。 */
function workspaceLabel(groups, workspaceId) {
  for (const group of Array.isArray(groups) ? groups : []) {
    if (group.id === workspaceId) return group.title ?? workspaceId;
  }
  return workspaceId;
}

function findInGroups(groups, sessionId) {
  const wanted = typeof sessionId === "string" ? sessionId.trim() : "";
  if (wanted.length === 0) return undefined;
  const pool = [];
  for (const group of Array.isArray(groups) ? groups : []) {
    for (const session of group.sessions ?? []) pool.push({ ...session, workspaceId: group.id, workspaceTitle: group.title });
  }
  const exact = pool.find((session) => session.sessionId === wanted);
  if (exact !== undefined) return exact;
  // 模型只看得见渲染文本里的 id；允许复制末 8 位或开头一段，但必须唯一。
  const bySuffix = pool.filter((session) => session.sessionId.endsWith(wanted));
  if (bySuffix.length === 1) return bySuffix[0];
  if (bySuffix.length > 1) return undefined;
  const byPrefix = pool.filter((session) => session.sessionId.startsWith(wanted));
  return byPrefix.length === 1 ? byPrefix[0] : undefined;
}


/* ---------- 渲染：给模型看的纯文本摘录 ---------- */

function renderTargets(value) {
  if (typeof value?.message === "string" && value.message.length > 0) return value.message;
  if (!Array.isArray(value?.groups) || value.groups.length === 0) return "没有可用的会话。";
  const listed = Number.isFinite(value.listed) ? value.listed : value.total;
  const lines = [listed < value.total ? `共 ${value.total} 个会话，这里列出前 ${listed} 个（可用 workspaceId 缩小范围）：` : `共 ${value.total} 个会话：`];
  for (const group of value.groups) {
    lines.push(`\n## ${group.title ?? group.workspaceId}（workspaceId=${group.workspaceId}）`);
    for (const session of group.sessions) {
      lines.push(
        `${session.index}. ${session.title}${session.running ? " · 在跑" : ""} · ${ago(session.updatedAt)} · id=${session.sessionId}`
      );
    }
    if (Number.isFinite(group.omitted) && group.omitted > 0) lines.push(`   （这个工作区还有 ${group.omitted} 个会话没列出）`);
  }
  return lines.join("\n");
}

function renderSend(value) {
  if (value?.ok !== true) return `没发：${value?.message ?? "未知原因"}`;
  // 模型只能看到渲染出来的文字：不回填完整 id，它就没办法接着用 handoff_wait / handoff_jobs。
  const tags = [];
  if (typeof value.sessionId === "string" && value.sessionId.length > 0) tags.push(`id=${value.sessionId}`);
  if (typeof value.jobId === "string" && value.jobId.length > 0) tags.push(`jobId=${value.jobId}`);
  const head = tags.length > 0 ? `${value.message}\n${tags.join(" · ")}` : value.message;
  if (value.reason === "dry-run" && typeof value.composed === "string") return `${head}\n\n${value.composed}`;
  if (typeof value.wait === "object" && value.wait !== null && typeof value.wait.reply === "string" && value.wait.reply.length > 0) {
    return `${head}\n\n${value.wait.reply}`;
  }
  return head;
}

function renderWait(value) {
  const head = typeof value?.sessionId === "string" && value.sessionId.length > 0 ? `${value.message} (id=${value.sessionId})` : `${value.message}`;
  return value.reply ? `${head}\n\n${value.reply}` : head;
}

function renderJobs(value) {
  if (!Array.isArray(value?.jobs) || value.jobs.length === 0) return "还没有派过活。";
  const lines = [`共 ${value.total} 条记录：`];
  for (const job of value.jobs) {
    lines.push(`- ${job.targetTitle || shortId(job.target)} · ${job.status} · ${ago(job.createdAt)} · jobId=${job.id} · id=${job.target}`);
  }
  return lines.join("\n");
}
