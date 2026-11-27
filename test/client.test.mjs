import assert from "node:assert/strict";
import { test } from "node:test";

import { TYPERT } from "../typert.host.js";

// React 只需够组件渲染一次的最小面：本测试验证的是接线与渲染不崩，
// 不是视觉效果（视觉效果要在真实的 Web GUI 里看）。
const reactStub = {
  createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
  useState: (initial) => [typeof initial === "function" ? initial() : initial, () => {}],
  useEffect: () => {},
  useMemo: (factory) => factory(),
  useRef: (initial) => ({ current: initial })
};

// 固定语言，避免不同机器上兜底词典选中英文。
try {
  Object.defineProperty(globalThis, "navigator", { value: { language: "zh-CN" }, configurable: true });
} catch {
  // 某些 Node 版本 navigator 只读；兜底断言会放宽。
}

let loaded = null;
globalThis.window = {
  __ModuleLoader__: {
    load(entry) {
      loaded = entry;
    }
  },
  setTimeout: () => 0,
  clearTimeout: () => {},
  addEventListener: () => {},
  removeEventListener: () => {}
};

await import("../client.js");
assert.ok(loaded !== null, "client 没有注册到 ModuleLoader");
assert.equal(loaded.id, "@skyrocks/dsh-session-handoff");

const exports = loaded.factory((name) => {
  if (name === "react") return reactStub;
  throw new Error(`unexpected require: ${name}`);
});

test("client 暴露 apply 并声明依赖", () => {
  assert.equal(typeof exports.apply, "function");
  assert.deepEqual(exports.inject, ["slots", "remote", "locale", "uiWorkspace"]);
});

test("apply 把按钮与弹层挂到正确的 slot 上", () => {
  const registrations = [];
  const disposed = [];
  let mounted = null;
  const ctx = {
    remote: {
      $mount(remote) {
        mounted = remote;
        return Promise.resolve();
      }
    },
    effect(fn) {
      const dispose = fn();
      if (typeof dispose === "function") disposed.push(dispose);
      return dispose;
    },
    get(name) {
      if (name === "slots") {
        return {
          inject(_owner, callback) {
            return callback();
          },
          register(options, component) {
            registrations.push({ options, component });
            return () => {};
          }
        };
      }
      if (name === "locale") {
        return { register: () => () => {}, bind: () => (key) => key };
      }
      return undefined;
    }
  };

  exports.apply(ctx);

  assert.ok(mounted !== null, "没有挂载 Remote 清单");
  assert.deepEqual(
    mounted.descriptors.map((descriptor) => descriptor.id),
    [
      "@skyrocks/dsh-session-handoff#sessionHandoff/targets",
      "@skyrocks/dsh-session-handoff#sessionHandoff/titles",
      "@skyrocks/dsh-session-handoff#sessionHandoff/create",
      "@skyrocks/dsh-session-handoff#sessionHandoff/send"
    ]
  );

  // Host 清单与 Client 描述符必须逐字对齐：strict codec 按 typeSymbol 校验，
  // 对不上时调用会「成功」但拿到 undefined。
  assert.equal(mounted.descriptors.length, TYPERT.invocations.length);
  for (const invocation of TYPERT.invocations) {
    const descriptor = mounted.descriptors.find((entry) => entry.id === invocation.id);
    assert.ok(descriptor !== undefined, `Client 缺少描述符 ${invocation.id}`);
    assert.equal(descriptor.service, invocation.service);
    assert.equal(descriptor.namespace, invocation.namespace);
    assert.equal(descriptor.method, invocation.method);
    assert.equal(descriptor.result.typeSymbol, invocation.result.typeSymbol, `${invocation.method} 结果类型不一致`);
    assert.equal(descriptor.parameters.length, invocation.parameters.length);
    for (let index = 0; index < invocation.parameters.length; index += 1) {
      assert.equal(
        descriptor.parameters[index].codec.typeSymbol,
        invocation.parameters[index].codec.typeSymbol,
        `${invocation.method} 参数类型不一致`
      );
    }
  }

  const names = registrations.map((entry) => entry.options.name).sort();
  assert.deepEqual(names, [
    "conversation.chat.assistant-actions",
    "shell.overlay",
    "shell.overlay"
  ]);
  const action = registrations.find((entry) => entry.options.name === "conversation.chat.assistant-actions");
  assert.equal(action.options.order, 20);
  assert.equal(typeof action.options.inject, "function");
  assert.deepEqual(action.options.inject("sess-1"), { sessionId: "sess-1" });
});

test("按钮渲染成可点击元素，缺 id 时禁用", () => {
  const button = loaded.factory((name) => {
    if (name === "react") return reactStub;
    throw new Error("unexpected");
  });
  assert.equal(typeof button.apply, "function");

  const registrations = [];
  const ctx = {
    remote: { $mount: () => Promise.resolve() },
    effect: (fn) => {
      const dispose = fn();
      return dispose;
    },
    get(name) {
      if (name === "slots") {
        return {
          inject: (_owner, callback) => callback(),
          register: (options, component) => {
            registrations.push({ options, component });
            return () => {};
          }
        };
      }
      if (name === "locale") return { register: () => () => {}, bind: () => (key) => key };
      return undefined;
    }
  };
  button.apply(ctx);
  const action = registrations.find((entry) => entry.options.name === "conversation.chat.assistant-actions");

  const enabled = action.component({ sessionId: "s1", messageId: "m1" });
  assert.equal(enabled.type, "button");
  assert.equal(enabled.props.disabled, false);
  // 没有 locale 服务时用内置词典兜底，绝不把 key 直接显示出来
  assert.match(enabled.props["aria-label"], /发送到会话|Send to session/);
  assert.doesNotMatch(enabled.props["aria-label"], /^action$/);
  assert.match(enabled.props.title, /带到另一个会话|Carry this discussion/);

  const disabled = action.component({ sessionId: "", messageId: "" });
  assert.equal(disabled.props.disabled, true);
});

/** 在元素树里找带指定 session 标题的行。 */
function findSessionTitles(node, found = []) {
  if (Array.isArray(node)) {
    for (const child of node) findSessionTitles(child, found);
    return found;
  }
  if (node === null || typeof node !== "object") return found;
  if (node.props && node.props.session && typeof node.props.session.title === "string") {
    found.push(node.props.session.title);
  }
  for (const child of Array.isArray(node.children) ? node.children : []) findSessionTitles(child, found);
  return found;
}

test("RPC 返回信封时解包 value（回归：直接读 .groups 会永远为空）", async () => {
  const registrations = [];
  let calls = 0;
  const ctx = {
    remote: {
      $mount: () => Promise.resolve()
    },
    effect: (fn) => {
      const dispose = fn();
      return dispose;
    },
    get(name) {
      if (name === "slots") {
        return {
          inject: (_owner, callback) => callback(),
          register: (options, component) => {
            registrations.push({ options, component });
            return () => {};
          }
        };
      }
      if (name === "locale") return { register: () => () => {}, bind: () => (key) => key };
      if (name === "remote.sessionHandoff") {
        return {
          async titles() {
            return { ok: true, value: { titles: {} } };
          },
          async create() {
            return { ok: true, value: { sessionId: "new-1" } };
          },
          async targets() {
            calls += 1;
            return {
              ok: true,
              value: {
                groups: [
                  {
                    id: "w1",
                    title: "项目 A",
                    path: "/a",
                    sessions: [{ sessionId: "s1", title: "待接手的会话", updatedAt: Date.now(), running: false }]
                  }
                ],
                stats: { listed: 1, records: 1, sessions: 1, workspaces: 1, skipped: {} }
              }
            };
          }
        };
      }
      return undefined;
    }
  };

  const api = loaded.factory((name) => {
    if (name === "react") return reactStub;
    throw new Error("unexpected");
  });
  api.apply(ctx);
  assert.equal(calls, 0);

  const action = registrations.find((entry) => entry.options.name === "conversation.chat.assistant-actions");
  await action.component({ sessionId: "s1", messageId: "m1" }).props.onClick();
  assert.equal(calls, 1, "点击后应该调用 targets");

  const dialog = registrations.find((entry) => entry.options.id === "session-handoff-dialog");
  const tree = dialog.component({});
  assert.deepEqual(findSessionTitles(tree), ["待接手的会话"], "信封里的 groups 应该被渲染出来");
});

/** 收集树里 className 命中（可含多个类）的元素。 */
function findAll(node, className, found = []) {
  if (Array.isArray(node)) {
    for (const child of node) findAll(child, className, found);
    return found;
  }
  if (node === null || typeof node !== "object") return found;
  const classes = typeof node.props?.className === "string" ? node.props.className.split(/\s+/) : [];
  if (classes.includes(className)) found.push(node);
  for (const child of Array.isArray(node.children) ? node.children : []) findAll(child, className, found);
  return found;
}

test("会话按工作区分组：默认只展开源会话所在组，可折叠，每组各有一个新会话入口", async () => {
  const registrations = [];
  const sent = [];
  const ctx = {
    remote: { $mount: () => Promise.resolve() },
    effect: (fn) => fn(),
    get(name) {
      if (name === "slots") {
        return {
          inject: (_owner, callback) => callback(),
          register: (options, component) => {
            registrations.push({ options, component });
            return () => {};
          }
        };
      }
      if (name === "locale") return { register: () => () => {}, bind: () => (key) => key };
      if (name === "remote.sessionHandoff") {
        return {
          async create() {
            return { ok: true, value: { sessionId: "new-1" } };
          },
          async targets() {
            return {
              ok: true,
              value: {
                groups: [
                  {
                    id: "w1",
                    title: "项目 A",
                    path: "/a",
                    sessions: [
                      { sessionId: "s1", title: "源会话", updatedAt: Date.now() },
                      { sessionId: "s2", title: "A 的另一个", updatedAt: Date.now() }
                    ]
                  },
                  {
                    id: "w2",
                    title: "项目 B",
                    path: "/b",
                    sessions: [{ sessionId: "s3", title: "B 的会话", updatedAt: Date.now() }]
                  },
                  {
                    id: "",
                    title: "未分组",
                    path: "",
                    sessions: [{ sessionId: "s5", title: "散会话", updatedAt: Date.now() }]
                  }
                ],
                stats: { listed: 4, records: 4, sessions: 4, workspaces: 2, skipped: {} }
              }
            };
          },
          async titles() {
            return { ok: true, value: { titles: {} } };
          },
          async send(argument) {
            sent.push(argument);
            return { ok: true, value: { sessionId: "new-1" } };
          }
        };
      }
      return undefined;
    }
  };

  const api = loaded.factory((name) => {
    if (name === "react") return reactStub;
    throw new Error("unexpected");
  });
  api.apply(ctx);

  const action = registrations.find((entry) => entry.options.name === "conversation.chat.assistant-actions");
  await action.component({ sessionId: "s1", messageId: "m1" }).props.onClick();

  const dialog = registrations.find((entry) => entry.options.id === "session-handoff-dialog");
  const render = () => dialog.component({});

  // 三个分组头，默认只展开源会话所在的 w1
  let tree = render();
  assert.equal(findAll(tree, "dsh-sh-grouphead").length, 3);
  assert.deepEqual(findSessionTitles(tree), ["源会话", "A 的另一个"]);

  // 点开 w2 后它的会话出现，且不重复展开别的组
  findAll(tree, "dsh-sh-grouphead")[1].props.onClick();
  tree = render();
  assert.deepEqual(findSessionTitles(tree), ["源会话", "A 的另一个", "B 的会话"]);

  // 搜索时忽略折叠状态，跨组过滤
  findAll(tree, "dsh-sh-search")[0].props.onChange({ target: { value: "B 的" } });
  tree = render();
  assert.deepEqual(findSessionTitles(tree), ["B 的会话"]);
  assert.equal(findAll(tree, "dsh-sh-grouphead").length, 1, "没有命中的分组应整体隐藏");

  // 清空搜索后回到折叠视图：每个展开的工作区头部下都有自己的「新建」行
  findAll(tree, "dsh-sh-search")[0].props.onChange({ target: { value: "" } });
  tree = render();
  const blocks = findAll(tree, "dsh-sh-group");
  assert.equal(blocks.length, 3);
  const newRows = findAll(tree, "dsh-sh-newrow");
  assert.equal(newRows.length, 2, "只有展开的组才渲染新建入口");
  await newRows[1].props.onClick();
  assert.equal(sent.length, 1);
  // 两段式：先 create 拿到空会话 id，send 再带着它投递（Host 不再自己建）
  assert.deepEqual(sent[0].target, { kind: "new", workspaceId: "w2", sessionId: "new-1" });
});

/** 构造一个只提供必要服务的 ctx；send 由调用方决定如何响应。 */
function makeCtx(send, registrations = []) {
  return {
    remote: { $mount: () => Promise.resolve() },
    effect: (fn) => fn(),
    get(name) {
      if (name === "slots") {
        return {
          inject: (_owner, callback) => callback(),
          register: (options, component) => {
            registrations.push({ options, component });
            return () => {};
          }
        };
      }
      if (name === "locale") return { register: () => () => {}, bind: () => (key) => key };
      if (name === "remote.sessionHandoff") {
        return {
          async titles() {
            return { ok: true, value: { titles: {} } };
          },
          async targets() {
            return {
              ok: true,
              value: {
                groups: [
                  {
                    id: "w1",
                    title: "项目 A",
                    path: "/a",
                    sessions: [{ sessionId: "s1", title: "待接手的会话", updatedAt: Date.now(), running: false }]
                  }
                ],
                stats: { listed: 1, records: 1, sessions: 1, workspaces: 1, skipped: {} }
              }
            };
          },
          send
        };
      }
      return undefined;
    }
  };
}

function findNode(node, predicate, found = []) {
  if (Array.isArray(node)) {
    for (const child of node) findNode(child, predicate, found);
    return found;
  }
  if (node === null || typeof node !== "object") return found;
  if (predicate(node)) found.push(node);
  for (const child of Array.isArray(node.children) ? node.children : []) findNode(child, predicate, found);
  return found;
}

function findAllByText(node, text, found = []) {
  if (Array.isArray(node)) {
    for (const child of node) findAllByText(child, text, found);
    return found;
  }
  if (typeof node === "string") {
    if (node.includes(text)) found.push(node);
    return found;
  }
  if (node === null || typeof node !== "object") return found;
  for (const child of Array.isArray(node.children) ? node.children : []) findAllByText(child, text, found);
  return found;
}

test("发送中显示进度态而不是卡住的列表（回归：点击后整页像死了）", async () => {
  const registrations = [];
  const pending = new Promise(() => {});
  const ctx = makeCtx(() => pending, registrations);
  const api = loaded.factory((name) => {
    if (name === "react") return reactStub;
    throw new Error("unexpected");
  });
  api.apply(ctx);

  const action = registrations.find((entry) => entry.options.name === "conversation.chat.assistant-actions");
  await action.component({ sessionId: "s1", messageId: "m1" }).props.onClick();

  const dialog = registrations.find((entry) => entry.options.id === "session-handoff-dialog");
  const before = dialog.component({});
  assert.equal(findAll(before, "dsh-sh-progress").length, 0, "没发送时不该有进度条");
  assert.deepEqual(findSessionTitles(before), ["待接手的会话"]);

  // SessionRow 是自定义组件元素，测试里不展开；直接调它的 onPick
  const row = findNode(before, (node) => node.props?.session?.sessionId === "s1")[0];
  assert.ok(row !== undefined, "应该渲染出会话行");
  row.props.onPick(row.props.session);

  const after = dialog.component({});
  assert.equal(findAll(after, "dsh-sh-progress").length, 1, "发送中应该显示进度态");
  assert.equal(findAll(after, "dsh-sh-spinner").length, 1, "应该有转圈");
  assert.ok(findAllByText(after, "正在整理上下文并发送").length > 0, "应该说明在做什么");
  assert.deepEqual(findSessionTitles(after), [], "发送中不再渲染列表，避免误点到别的会话");
});
