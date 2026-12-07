// 会话交接的内容拼装：纯函数，不依赖任何 DSH 服务，便于单测。
//
// 输入是一份原始事件日志（sessionQuery.readSession 的 events）和用户点击的那条
// 助手消息 id；输出是「最近 N 轮的原文」+「更早部分的待摘要文本」。
//
// 几条取舍：
//   1. 只取人类的 user/message（source.kind === 'user'）和 assistant/message 的
//      文本块；agent.inject 注入的合成上下文、工具调用、工具结果一律不进交接包
//      —— 用户要的是「讨论」，不是整份日志。
//   2. 轮次按 turn/end 切，而不是按消息条数：一个 turn 里可能只有一句话，也可能
//      有十几次工具调用。
//   3. 找不到被点击的消息时退回日志末尾，绝不因为定位失败就整单失败。

const USER_KIND = "user";

/** 从 LLM 内容块里抽纯文本。 */
export function partsText(parts) {
  if (!Array.isArray(parts)) return "";
  const chunks = [];
  for (const part of parts) {
    if (part === null || typeof part !== "object") continue;
    if (part.type === "text" && typeof part.text === "string" && part.text.trim().length > 0) {
      chunks.push(part.text.trim());
    }
  }
  return chunks.join("\n").trim();
}

/** 一条事件如果携带人类可见的对话文本，返回 { role, text }；否则 null。 */
export function readUtterance(event) {
  if (event === null || typeof event !== "object") return null;
  if (event.type === "user/message") {
    const data = event.data ?? {};
    const source = data.source ?? {};
    if (source.kind !== USER_KIND) return null;
    const text = partsText(data.content);
    return text.length > 0 ? { role: "user", text } : null;
  }
  if (event.type === "assistant/message") {
    const message = event.data?.message ?? {};
    const text = partsText(message.content);
    if (text.length === 0) return null;
    // 被用户中断的回复只有半句，带上标记：带去交接时照用，但「等回复」不能
    // 把半句话当成结论。
    return { role: "assistant", text, interrupted: event.data?.interrupted === true };
  }
  return null;
}

/** 事件携带的消息 id（用户消息在 data.id，助手消息在 data.message.id）。 */
export function messageIdOf(event) {
  if (event === null || typeof event !== "object") return undefined;
  if (event.type === "user/message") return event.data?.id;
  if (event.type === "assistant/message") return event.data?.message?.id;
  return undefined;
}

/** 把正文压到不超过 maxChars，尽量在换行处截断。 */
/** 从**尾部**截断：保留最近的讨论，宁可丢开头也不丢结论。 */
export function clampTail(text, maxChars) {
  if (typeof text !== "string") return "";
  if (maxChars <= 0 || text.length <= maxChars) return text;
  const tailPart = text.slice(-maxChars);
  const cut = tailPart.indexOf("\n");
  // 不要从半个词中间切开：第一个换行来得太早就在换行后开始。
  const body = cut !== -1 && cut < maxChars * 0.4 ? tailPart.slice(cut + 1) : tailPart;
  return `（更早的部分已省略）\n${body.trimStart()}`;
}

export function clamp(text, maxChars) {
  if (typeof text !== "string") return "";
  if (maxChars <= 0 || text.length <= maxChars) return text;
  const head = text.slice(0, maxChars);
  const cut = head.lastIndexOf("\n");
  const body = cut > maxChars * 0.6 ? head.slice(0, cut) : head;
  return `${body.trimEnd()}\n…（后文已省略）`;
}

/**
 * 定位被点击的那条消息，并把它之前的对话切成「更早（待摘要）」和「最近 N 轮」。
 * @param {Array<{seq:number,type:string,data?:object}>} events 按 seq 升序的原始事件
 * @param {{ messageId?: string, recentTurns?: number, verbatimMaxChars?: number }} options
 * @returns {{ cutSeq:number|null, recentText:string, historyText:string,
 *             recentTurns:number, totalTurns:number, found:boolean }}
 */
export function splitConversation(events, options = {}) {
  const list = Array.isArray(events) ? events : [];
  const recentTurns = Number.isInteger(options.recentTurns) && options.recentTurns > 0 ? options.recentTurns : 3;
  const verbatimMaxChars = Number.isFinite(options.verbatimMaxChars) ? options.verbatimMaxChars : 12000;

  let cutSeq = null;
  let found = false;
  if (typeof options.messageId === "string" && options.messageId.length > 0) {
    for (const event of list) {
      if (messageIdOf(event) === options.messageId) {
        cutSeq = event.seq;
        found = true;
      }
    }
  }
  if (cutSeq === null) cutSeq = list.length > 0 ? list[list.length - 1].seq : null;

  const upto = list.filter((event) => cutSeq === null || event.seq <= cutSeq);

  // 轮次边界用 turn/start：用户点在最后一条回复上时，这一轮通常还没写出 turn/end，
  // 按 turn/end 数会把当前这轮漏掉。没有 turn/start 的旧日志再退回 turn/end。
  let turnStarts = [];
  for (const event of upto) {
    if (event.type === "turn/start") turnStarts.push(event.seq);
  }
  if (turnStarts.length === 0) {
    for (const event of upto) {
      if (event.type === "turn/end") turnStarts.push(event.seq);
    }
  }
  const totalTurns = turnStarts.length;
  const startSeq =
    turnStarts.length > recentTurns ? turnStarts[turnStarts.length - recentTurns] : Number.NEGATIVE_INFINITY;

  const recentLines = [];
  const historyLines = [];
  for (const event of upto) {
    const utterance = readUtterance(event);
    if (utterance === null) continue;
    const line = utterance.role === "user" ? `用户：${utterance.text}` : `助手：${utterance.text}`;
    if (event.seq >= startSeq) recentLines.push(line);
    else historyLines.push(line);
  }

  // 最后一轮还没写 turn/end：说明这条回复可能还在生成，不能当完整结论用。
  const lastEnd = upto.reduce((max, event) => (event.type === "turn/end" ? Math.max(max, event.seq) : max), Number.NEGATIVE_INFINITY);
  const openTurn = upto.some((event) => event.type === "assistant/message" && event.seq > lastEnd);

  return {
    cutSeq,
    found,
    totalTurns,
    recentTurns: Math.min(recentTurns, totalTurns),
    openTurn,
    recentText: clamp(recentLines.join("\n\n"), verbatimMaxChars),
    historyText: historyLines.join("\n\n")
  };
}

/** 交接包末尾的指令：先复述理解、不要动手，等人确认。 */
export const HANDOFF_INSTRUCTION =
  "请先不要动手。用要点复述你对这次交接的理解：要做什么、范围与约束是什么、已经完成了哪些、" +
  "你打算怎么开始。复述完就停下，等我的进一步指示；不要在这条回复里开始执行。";

/** 拼出最终发给目标会话的那条消息。 */
export function composeBundle({ sourceTitle, summary, summaryNote = "", recentText, summaryIsRaw = false, truncated = false }) {
  const sections = [];
  const from = typeof sourceTitle === "string" && sourceTitle.trim().length > 0 ? sourceTitle.trim() : "另一个会话";
  sections.push(`以下是「${from}」里的讨论，作为你接下来工作的上下文。`);
  if (typeof summary === "string" && summary.trim().length > 0) {
    const label = summaryIsRaw ? "## 更早的讨论（原文节选）" : "## 更早的讨论摘要";
    const note = typeof summaryNote === "string" && summaryNote.trim().length > 0 ? `\n${summaryNote.trim()}` : "";
    sections.push(`${label}${note}\n${summary.trim()}`);
  }
  if (truncated === true) {
    sections.push("（更早的对话还有未包含的部分；需要细节就去问用户。）");
  }
  if (typeof recentText === "string" && recentText.trim().length > 0) {
    sections.push(`## 最近的对话\n${recentText.trim()}`);
  }
  sections.push(HANDOFF_INSTRUCTION);
  return sections.join("\n\n");
}

/**
 * 工具派单的指令：这一条是「去干活」。
 *
 * 按钮那条（HANDOFF_INSTRUCTION）带走整段讨论、要求先复述再等指示；工具这条只带
 * 一段任务描述，目标是让对方直接接手，所以语义相反——不重述、不反问、做完给结论。
 */
export const EXECUTE_INSTRUCTION =
  "这是从另一个会话派过来的任务。原始讨论没有一起带过来，但任务描述本身是自包含的：" +
  "需要你自己去看代码、日志和数据来补齐细节。" +
  "请直接开始处理，不要复述任务，也不要反问『你具体指哪个』；" +
  "只有任务里确实缺了无法从仓库推断的关键信息时才提问。" +
  "做完用几句话交代：改了什么、结果如何、还有什么没做。";

/** 拼出工具派单发给目标会话的那条消息：只有任务，没有历史。 */
export function composeTaskMessage({ task, sourceTitle }) {
  const from = typeof sourceTitle === "string" && sourceTitle.trim().length > 0 ? sourceTitle.trim() : "另一个会话";
  return [`（这条任务来自另一个会话：「${from}」）`, EXECUTE_INSTRUCTION, `## 任务\n\n${String(task ?? "").trim()}`].join(
    "\n\n"
  );
}

/** 摘要请求的提示词。 */
export const SUMMARY_SYSTEM_PROMPT =
  "你在做会话交接：把一段对话整理成摘要，交给另一个会话接着干活。按下面四段输出，" +
  "每段用短句要点，不要寒暄，不要编造没出现过的事实，控制在 800 字以内：\n" +
  "## 目标\n用户想要什么、有哪些约束。\n" +
  "## 已确定的决定\n已经拍板的方案、取舍和理由。\n" +
  "## 现状\n已经做了什么、结果如何、哪些结论是验证过的。\n" +
  "## 未决问题\n还没定的事、已知的坑、下一步该先做什么。";
