import assert from "node:assert/strict";

// 别把真实运行时写的诊断文件覆盖掉。
process.env.DSH_HANDOFF_DEBUG = "0";
import { test } from "node:test";

import {
  clamp,
  clampTail,
  composeBundle,
  messageIdOf,
  partsText,
  readUtterance,
  splitConversation
} from "../context.js";

/** 造一条人类用户消息。 */
const user = (seq, id, text) => ({
  seq,
  type: "user/message",
  data: { id, source: { kind: "user" }, content: [{ type: "text", text }] }
});

/** 造一条助手消息。 */
const assistant = (seq, id, text) => ({
  seq,
  type: "assistant/message",
  data: { message: { id, content: [{ type: "text", text }] } }
});

const turnStart = (seq) => ({ seq, type: "turn/start", data: { turn: seq } });
const turnEnd = (seq) => ({ seq, type: "turn/end", data: { turn: seq } });

/** 四轮对话，每轮 user + assistant + turn/end。 */
function fourTurns() {
  const events = [];
  let seq = 0;
  for (let index = 1; index <= 4; index += 1) {
    events.push(turnStart(seq++));
    events.push(user(seq++, `u${index}`, `问题 ${index}`));
    events.push(assistant(seq++, `a${index}`, `回答 ${index}`));
    events.push(turnEnd(seq++));
  }
  return events;
}

test("partsText 只取文本块并拼接", () => {
  assert.equal(partsText([{ type: "text", text: " a " }, { type: "tool-call" }, { type: "text", text: "b" }]), "a\nb");
  assert.equal(partsText(undefined), "");
});

test("readUtterance 忽略非人类来源与工具消息", () => {
  assert.equal(readUtterance({ type: "user/message", data: { source: { kind: "agent" }, content: [] } }), null);
  assert.equal(readUtterance({ type: "tool/result", data: {} }), null);
  assert.deepEqual(readUtterance(user(1, "x", "hi")), { role: "user", text: "hi" });
});

test("messageIdOf 能认用户与助手两种消息 id", () => {
  assert.equal(messageIdOf(user(0, "u1", "x")), "u1");
  assert.equal(messageIdOf(assistant(1, "a1", "x")), "a1");
});

test("splitConversation 按轮次切分：最近 3 轮原文，更早的进摘要", () => {
  const split = splitConversation(fourTurns(), { messageId: "a4", recentTurns: 3 });
  assert.equal(split.found, true);
  assert.equal(split.totalTurns, 4);
  assert.match(split.recentText, /问题 2/);
  assert.match(split.recentText, /回答 4/);
  assert.doesNotMatch(split.recentText, /问题 1/);
  assert.match(split.historyText, /问题 1/);
  assert.doesNotMatch(split.historyText, /问题 2/);
});

test("splitConversation 在点击旧消息时以那条为界", () => {
  const split = splitConversation(fourTurns(), { messageId: "a2", recentTurns: 3 });
  assert.equal(split.cutSeq, 6);
  assert.match(split.recentText, /回答 2/);
  assert.doesNotMatch(split.recentText, /问题 3/);
});

test("splitConversation 找不到消息时退回日志末尾", () => {
  const split = splitConversation(fourTurns(), { messageId: "missing", recentTurns: 2 });
  assert.equal(split.found, false);
  assert.equal(split.recentTurns, 2);
  assert.match(split.recentText, /回答 4/);
  assert.match(split.historyText, /问题 1/);
});

test("splitConversation 容忍空日志", () => {
  const split = splitConversation([], { messageId: "a1" });
  assert.equal(split.cutSeq, null);
  assert.equal(split.recentText, "");
  assert.equal(split.historyText, "");
});

test("clamp 在超长时截断并标注", () => {
  const text = "x".repeat(50);
  assert.equal(clamp(text, 10).startsWith("xxxxxxxxxx"), true);
  assert.equal(clamp(text, 10).includes("后文已省略"), true);
  assert.equal(clamp("short", 10), "short");
});

test("composeBundle 同时给出摘要、原文和「先复述再等指示」的收尾指令", () => {
  const body = composeBundle({ sourceTitle: "插件讨论", summary: "S", recentText: "R" });
  assert.match(body, /「插件讨论」/);
  assert.match(body, /## 更早的讨论摘要\nS/);
  assert.match(body, /## 最近的对话\nR/);
  assert.match(body, /请先不要动手/);
  assert.match(body, /复述你对这次交接的理解/);
  assert.match(body, /等我的进一步指示/);
  assert.doesNotMatch(body, /接着往下做/);
});

test("composeBundle 只有原文时不出现空摘要段", () => {
  const body = composeBundle({ sourceTitle: "x", summary: "", recentText: "R" });
  assert.doesNotMatch(body, /更早的讨论摘要/);
  assert.match(body, /请先不要动手/);
});

test("clampTail 保留最近的文字，并标注开头已省略", () => {
  const text = ["很早之前：第一句", "中间：第二句", "刚刚：最后一句"].join("\n");
  const cut = clampTail(text, 20);
  assert.match(cut, /最后一句/);
  assert.match(cut, /更早的部分已省略/);
  assert.doesNotMatch(cut, /第一句/);
  // 放得下就原样返回
  assert.equal(clampTail(text, 1000), text);
});

test("composeBundle 会带上摘要说明", () => {
  const bundle = composeBundle({
    sourceTitle: "源",
    summary: "节选内容",
    summaryNote: "（没能自动生成摘要：超时）",
    recentText: "用户：继续",
    summaryIsRaw: true
  });
  assert.match(bundle, /## 更早的讨论（原文节选）\n（没能自动生成摘要：超时）/);
  assert.match(bundle, /## 最近的对话/);
});

test("splitConversation 能看出最后一轮还没结束", () => {
  const open = [turnStart(0), user(1, "u1", "问题"), assistant(2, "a1", "答到一半")];
  assert.equal(splitConversation(open, { recentTurns: 1 }).openTurn, true);
  const closed = [...open, turnEnd(3)];
  assert.equal(splitConversation(closed, { recentTurns: 1 }).openTurn, false);
});
