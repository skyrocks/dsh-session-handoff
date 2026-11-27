import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const read = (name) => readFileSync(join(root, name), "utf8");
const json = (name) => JSON.parse(read(name));

const manifest = json("package.json");
assert.equal(manifest.type, "module");
assert.equal(manifest.dsh.bundle.patch, "./cordis.patch.yml");
assert.ok(manifest.exports["./client"], "必须导出 ./client");
assert.ok(manifest.exports["./icon"], "必须导出 ./icon");
for (const locale of ["en", "zh"]) {
  assert.ok(manifest.exports["./locale/*.json"], "必须导出 locale");
  const data = json(`locale/${locale}.json`);
  assert.ok(data.meta.title.length > 0, `${locale} 缺少标题`);
  assert.ok(data.meta.description.length > 0, `${locale} 缺少描述`);
}
assert.ok(existsSync(join(root, "icon.svg")), "缺少图标");
assert.ok(read("icon.svg").includes("<svg"), "图标不是 SVG");

const patch = read("cordis.patch.yml");
assert.ok(patch.includes("id: session-handoff"), "patch 缺少插件行");
assert.ok(patch.includes("@skyrocks/dsh-session-handoff"), "patch 名称不匹配");

const client = read("client.js");
assert.ok(client.includes("window.__ModuleLoader__.load"), "client 不是 lazy-CJS bundle");
assert.ok(client.includes("conversation.chat.assistant-actions"), "client 没有挂到消息工具条");

const host = read("index.js");
assert.ok(host.includes('super(ctx, "sessionHandoff")'), "Host 服务名不匹配");
assert.ok(host.includes('"sessionQuery"'), "Host 未注入 sessionQuery");

console.log("manifest ok");
