// @ts-nocheck
// Phase 2.3.2-B.3.1：会话切换与隔离
import { mkdtemp, rm, writeFile, mkdir, readFile, rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ChatHistoryBridge } from "./bridge";
import { ChatPanel } from "../chat";
import { SessionSwitchCoordinator } from "./sessionSwitch";

if (typeof globalThis.document === "undefined") {
  globalThis.document = {
    createElement() {
      return { className: "", textContent: "", appendChild() {}, classList: { add() {}, remove() {}, contains() { return false; } } };
    },
    getElementById() { return null; },
  };
}
if (typeof globalThis.window === "undefined") globalThis.window = { setTimeout, clearTimeout };
if (typeof globalThis.localStorage === "undefined") {
  const store = new Map();
  globalThis.localStorage = {
    getItem(k) { return store.get(k) ?? null; },
    setItem(k, v) { store.set(k, String(v)); },
    removeItem(k) { store.delete(k); },
  };
}

function assert(cond, msg) {
  if (!cond) throw new Error("FAIL: " + msg);
  console.log("PASS:", msg);
}

class NodeFileAdapter {
  constructor(filePath) {
    this.filePath = filePath;
  }
  path() { return this.filePath; }
  async ensureDir() { await mkdir(dirname(this.filePath), { recursive: true }); }
  async read() {
    try { return new Uint8Array(await readFile(this.filePath)); }
    catch (err) { if (err && err.code === "ENOENT") return null; throw err; }
  }
  async write(bytes) {
    const tmp = `${this.filePath}.tmp`;
    await writeFile(tmp, bytes);
    await rename(tmp, this.filePath);
  }
}

function trackingLog() {
  const children = [];
  return {
    children,
    className: "",
    textContent: "",
    innerHTML: "",
    scrollTop: 0,
    scrollHeight: 0,
    classList: { add() {}, remove() {}, contains() { return false; } },
    appendChild(node) { children.push(node); return node; },
    removeChild(node) {
      const i = children.indexOf(node);
      if (i >= 0) children.splice(i, 1);
      return node;
    },
    replaceChildren() { children.length = 0; },
    get firstChild() { return children[0] ?? null; },
    focus() {},
    addEventListener() {},
    removeEventListener() {},
  };
}

function mockElements() {
  const mk = () => ({
    classList: { add() {}, remove() {}, contains() { return false; } },
    style: {},
    textContent: "",
    value: "",
    innerHTML: "",
    appendChild() {},
    addEventListener() {},
    removeEventListener() {},
    focus() {},
  });
  return { panel: mk(), log: trackingLog(), input: Object.assign(mk(), { value: "" }), sendBtn: mk(), stopBtn: mk(), closeBtn: mk(), modelSelect: Object.assign(mk(), { value: "llama3.2" }), statusEl: mk() };
}

function mockService(opts = {}) {
  let history = [];
  let active = false;
  let sendCount = 0;
  const chunks = [];
  return {
    getModel: () => "llama3.2",
    setModel() {},
    getProvider: () => ({ id: "ollama", getBaseUrl: () => "http://127.0.0.1:11434" }),
    cancel() { active = false; if (opts.onCancel) opts.onCancel(); },
    hasActiveRequest: () => active,
    loadHistory(msgs) {
      if (active && !opts.allowLoadWhileActive) throw new Error("请求进行中，拒绝装载历史");
      history = msgs.map((m) => ({ role: m.role, content: m.content }));
    },
    getHistory: () => history.map((m) => ({ ...m })),
    async send(text, callbacks) {
      sendCount++;
      active = true;
      if (opts.hold) {
        opts.callbacks = callbacks;
        await new Promise((resolve) => { opts.release = resolve; });
      } else {
        callbacks.onChunk?.(`回复:${text}`);
        callbacks.onDone?.(`回复:${text}`);
        active = false;
      }
    },
    release() { opts.release?.(); },
    getSendCount: () => sendCount,
    emitChunk(text) { chunks.push(text); opts.callbacks?.onChunk?.(text); },
    complete(text) { opts.callbacks?.onDone?.(text); active = false; },
  };
}

async function seedPair(bridge, requestId, user, assistant, now) {
  const ok = await bridge.beginTurn({ requestId, userText: user, now });
  if (!ok.ok) throw new Error(ok.error);
  await bridge.finishTurn(requestId, "complete", assistant);
  return bridge.getActiveConversationId() ?? bridge.getLatestConversation().id;
}

async function main() {
  const dir = await mkdtemp(join(tmpdir(), "yura-b31-"));
  try {
    // 两个会话互相切换，UI 与上下文一致
    {
      localStorage.removeItem("yura-last-conversation-id");
      const bridge = await ChatHistoryBridge.open(new NodeFileAdapter(join(dir, "switch.sqlite")));
      const a = await bridge.createConversation({ id: "conv-a", title: "A", now: 1 });
      const b = await bridge.createConversation({ id: "conv-b", title: "B", now: 2 });
      assert(a.ok && b.ok, "create A and B");
      bridge.setActiveConversation("conv-a");
      await bridge.beginTurn({ requestId: "ra", userText: "A问", conversationId: "conv-a", now: 10 });
      await bridge.finishTurn("ra", "complete", "A答");
      bridge.setActiveConversation("conv-b");
      await bridge.beginTurn({ requestId: "rb", userText: "B问", conversationId: "conv-b", now: 20 });
      await bridge.finishTurn("rb", "complete", "B答");
      const els = mockElements();
      const svc = mockService();
      const panel = new ChatPanel(svc, els);
      panel.setHistoryBridge(bridge);
      await panel.restoreHistoryOnce();
      const toB = await panel.switchConversation("conv-b");
      assert(toB, "switch to B");
      const textsB = els.log.children.map((n) => n.textContent);
      assert(textsB.includes("B问") && textsB.includes("B答") && !textsB.includes("A问"), "UI shows only B");
      assert(svc.getHistory().map((m) => m.content).join(",") === "B问,B答", "context is B");
      assert(panel.getActiveConversationId() === "conv-b", "active is B");
      const toA = await panel.switchConversation("conv-a");
      assert(toA, "switch to A");
      const textsA = els.log.children.map((n) => n.textContent);
      assert(textsA.includes("A问") && textsA.includes("A答") && !textsA.includes("B问"), "UI shows only A");
      assert(svc.getHistory().map((m) => m.content).join(",") === "A问,A答", "context is A");
      assert(bridge.getConversationMessages("conv-a").length === 2, "SQLite A unchanged");
      assert(bridge.getConversationMessages("conv-b").length === 2, "SQLite B unchanged");
      await bridge.close();
    }

    // 活动请求期间切换：取消并落盘，迟到 chunk 不进新会话
    {
      localStorage.removeItem("yura-last-conversation-id");
      const bridge = await ChatHistoryBridge.open(new NodeFileAdapter(join(dir, "active.sqlite")));
      await bridge.createConversation({ id: "ca", title: "A", now: 1 });
      await bridge.createConversation({ id: "cb", title: "B", now: 2 });
      bridge.setActiveConversation("ca");
      await bridge.beginTurn({ requestId: "old", userText: "旧问", conversationId: "ca", now: 10 });
      await bridge.finishTurn("old", "complete", "旧答");
      const els = mockElements();
      let released = false;
      const svc = mockService({
        hold: true,
        onCancel() { released = true; },
      });
      const panel = new ChatPanel(svc, els);
      panel.setHistoryBridge(bridge);
      await panel.restoreHistoryOnce();
      els.input.value = "生成中";
      const sending = panel["handleSend"]();
      for (let i = 0; i < 50 && !panel.getActivePersistRequestId(); i++) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert(panel.getActivePersistRequestId(), "active request exists");
      const switching = panel.switchConversation("cb");
      await new Promise((r) => setTimeout(r, 30));
      svc.emitChunk("迟到片段");
      svc.release();
      await sending;
      const ok = await switching;
      assert(ok, "switch during active request succeeds");
      const texts = els.log.children.map((n) => n.textContent);
      assert(!texts.some((t) => String(t).includes("迟到片段")), "late chunk not in new session UI");
      assert(panel.getActiveConversationId() === "cb", "active became B");
      const aMsgs = bridge.getConversationMessages("ca");
      assert(aMsgs.some((m) => m.id === "a-chat" || m.conversationId === "ca"), "old turn stayed in A");
      const pending = aMsgs.find((m) => m.role === "assistant" && m.id.startsWith("a-chat"));
      if (pending) assert(pending.status === "cancelled" || pending.status === "complete", "old assistant finalized in A");
      await bridge.close();
    }

    // 快速连续切换 B、C、D 只应用 D；旧 generation 不改 conversationId
    {
      localStorage.removeItem("yura-last-conversation-id");
      const bridge = await ChatHistoryBridge.open(new NodeFileAdapter(join(dir, "fast.sqlite")));
      for (const id of ["ca", "cb", "cc", "cd"]) {
        await bridge.createConversation({ id, title: id, now: id.charCodeAt(1) });
        bridge.setActiveConversation(id);
        await bridge.beginTurn({ requestId: `r-${id}`, userText: `${id}问`, conversationId: id, now: id.charCodeAt(1) * 10 });
        await bridge.finishTurn(`r-${id}`, "complete", `${id}答`);
      }
      const els = mockElements();
      const svc = mockService();
      const panel = new ChatPanel(svc, els);
      panel.setHistoryBridge(bridge);
      await panel.restoreHistoryOnce();
      const p1 = panel.switchConversation("cb");
      const p2 = panel.switchConversation("cc");
      const p3 = panel.switchConversation("cd");
      const results = await Promise.all([p1, p2, p3]);
      assert(results[2] === true, "only last switch D applied");
      assert(panel.getActiveConversationId() === "cd", "active is D");
      const texts = els.log.children.map((n) => n.textContent);
      assert(texts.includes("cd问") && !texts.includes("cb问") && !texts.includes("cc问"), "UI is only D");
      assert(svc.getHistory().map((m) => m.content).join(",") === "cd问,cd答", "context is D");
      await bridge.close();
    }

    // 显式无效 conversationId 拒绝；绑定后切换，旧 turn 仍写原会话
    {
      const bridge = await ChatHistoryBridge.open(new NodeFileAdapter(join(dir, "bind.sqlite")));
      await bridge.createConversation({ id: "orig", title: "O", now: 1 });
      await bridge.createConversation({ id: "other", title: "X", now: 2 });
      const bad = await bridge.beginTurn({ requestId: "bad", userText: "x", conversationId: "missing" });
      assert(!bad.ok, "invalid conversationId rejected");
      bridge.setActiveConversation("orig");
      const ok = await bridge.beginTurn({ requestId: "keep", userText: "留在原会话", conversationId: "orig", now: 5 });
      assert(ok.ok, "bind beginTurn ok");
      assert(bridge.getTurnConversationId("keep") === "orig", "turn bound to orig");
      bridge.setActiveConversation("other");
      const finished = await bridge.finishTurn("keep", "complete", "仍在orig");
      assert(finished, "finish uses bound conversation");
      const origMsgs = bridge.getConversationMessages("orig");
      const otherMsgs = bridge.getConversationMessages("other");
      assert(origMsgs.some((m) => m.content === "仍在orig"), "old turn written to original conversation");
      assert(!otherMsgs.some((m) => m.content === "仍在orig"), "old turn not written to new conversation");
      await bridge.close();
    }

    // loadConversation 失败不破坏原会话
    {
      localStorage.removeItem("yura-last-conversation-id");
      const bridge = await ChatHistoryBridge.open(new NodeFileAdapter(join(dir, "fail-load.sqlite")));
      await bridge.createConversation({ id: "safe", title: "S", now: 1 });
      bridge.setActiveConversation("safe");
      await bridge.beginTurn({ requestId: "s1", userText: "安全问", conversationId: "safe", now: 3 });
      await bridge.finishTurn("s1", "complete", "安全答");
      const els = mockElements();
      const svc = mockService();
      const panel = new ChatPanel(svc, els);
      panel.setHistoryBridge(bridge);
      await panel.restoreHistoryOnce();
      const before = els.log.children.map((n) => n.textContent).join("|");
      const missing = await panel.switchConversation("no-such");
      assert(!missing, "missing conversation switch rejected");
      assert(panel.getActiveConversationId() === "safe", "active unchanged after failed switch");
      assert(els.log.children.map((n) => n.textContent).join("|") === before, "UI unchanged after failed switch");
      assert(svc.getHistory().map((m) => m.content).join(",") === "安全问,安全答", "context unchanged after failed switch");
      await bridge.close();
    }

    // finishPersist 失败时拒绝排队切换
    {
      localStorage.removeItem("yura-last-conversation-id");
      const bridge = await ChatHistoryBridge.open(new NodeFileAdapter(join(dir, "persist-fail.sqlite")));
      await bridge.createConversation({ id: "fa", title: "FA", now: 1 });
      await bridge.createConversation({ id: "fb", title: "FB", now: 2 });
      await bridge.createConversation({ id: "fc", title: "FC", now: 3 });
      bridge.setActiveConversation("fa");
      await bridge.beginTurn({ requestId: "pf", userText: "失败问", conversationId: "fa", now: 8 });
      const orig = bridge.finishTurn.bind(bridge);
      bridge.finishTurn = async () => false;
      const els = mockElements();
      const svc = mockService({ hold: true });
      const panel = new ChatPanel(svc, els);
      panel.setHistoryBridge(bridge);
      await panel.restoreHistoryOnce();
      els.input.value = "占用";
      const sending = panel["handleSend"]();
      for (let i = 0; i < 50 && !panel.getActivePersistRequestId(); i++) {
        await new Promise((r) => setTimeout(r, 10));
      }
      const s1 = panel.switchConversation("fb");
      const s2 = panel.switchConversation("fc");
      if (svc.release) svc.release();
      await sending;
      const r1 = await s1;
      const r2 = await s2;
      assert(!r1 && !r2, "persist failure rejects queued switches");
      assert(panel.getActiveConversationId() === "fa", "active stays original after persist failure");
      bridge.finishTurn = orig;
      await bridge.close();
    }
    {
      localStorage.removeItem("yura-last-conversation-id");
      const bridge = await ChatHistoryBridge.open(new NodeFileAdapter(join(dir, "h2.sqlite")));
      await bridge.createConversation({ id: "h2a", title: "H", now: 1 });
      await bridge.createConversation({ id: "h2b", title: "H2", now: 2 });
      bridge.setActiveConversation("h2a");
      await bridge.beginTurn({ requestId: "h", userText: "恢复问", conversationId: "h2a", now: 4 });
      await bridge.finishTurn("h", "complete", "恢复答");
      localStorage.setItem("yura-last-conversation-id", "h2a");
      const els = mockElements();
      const svc = mockService();
      const panel = new ChatPanel(svc, els);
      panel.setHistoryBridge(bridge);
      await panel.restoreHistoryOnce();
      assert(panel.getRestoreState() === "restored", "H2 restore still restored");
      assert(els.log.children.some((n) => n.textContent === "恢复问"), "H2 UI restored");
      assert(panel.getActiveConversationId() === "h2a", "H2 sets active conversation");
      await panel.switchConversation("h2b");
      els.input.value = "写入B";
      await panel["handleSend"]();
      const bMsgs = bridge.getConversationMessages("h2b");
      assert(bMsgs.some((m) => m.content === "写入B"), "send after switch writes target conversation");
      assert(!bridge.getConversationMessages("h2a").some((m) => m.content === "写入B"), "send did not write old conversation");
      await bridge.close();
    }

    // A：run 结束边界同时 requestSwitch，新目标必须被加载
    {
      const loaded = [];
      let cancels = 0;
      let active = "req-1";
      const coord = new SessionSwitchCoordinator({
        isDestroyed: () => false,
        getActiveRequestId: () => active,
        cancelActive: () => { cancels += 1; active = null; },
        finishCancelled: async () => true,
        getPendingText: () => "",
        onSwitchStart: () => {},
        loadConversation: async (id) => {
          loaded.push(id);
          return true;
        },
      });
      const a = coord.requestSwitch("A");
      const b = a.then(() => coord.requestSwitch("B"));
      const aOk = await a;
      const bOk = await b;
      await coord.waitIdle();
      assert(aOk, "boundary switch A result true");
      assert(bOk, "boundary switch B result true");
      assert(loaded.includes("A") && loaded.includes("B"), "boundary new target B actually loaded");
      assert(cancels === 1, "boundary switch does not cancel twice");
    }

    // B：空字符串与无效 ID 拒绝，不创建会话、不写消息
    {
      const bridge = await ChatHistoryBridge.open(new NodeFileAdapter(join(dir, "empty-id.sqlite")));
      await bridge.createConversation({ id: "valid", title: "V", now: 1 });
      const before = bridge.listConversations().length;
      const undef = await bridge.beginTurn({ requestId: "u1", userText: "未指定", now: 2 });
      assert(undef.ok, "undefined conversationId uses existing logic");
      const empty = await bridge.beginTurn({ requestId: "u2", userText: "空", conversationId: "", now: 3 });
      assert(!empty.ok, "empty conversationId rejected");
      const missing = await bridge.beginTurn({ requestId: "u3", userText: "无", conversationId: "nope", now: 4 });
      assert(!missing.ok, "missing conversationId rejected");
      const good = await bridge.beginTurn({ requestId: "u4", userText: "有效", conversationId: "valid", now: 5 });
      assert(good.ok, "valid conversationId accepted");
      assert(bridge.listConversations().length === before, "rejected ids do not create conversations");
      const msgs = bridge.getConversationMessages("valid");
      assert(!msgs.some((m) => m.content === "空" || m.content === "无"), "rejected ids do not create messages");
      assert(msgs.some((m) => m.content === "有效"), "valid id message stored");
      await bridge.close();
    }

    // C：空活动会话时 loadHistory 失败，不得留下目标 UI
    {
      localStorage.removeItem("yura-last-conversation-id");
      const bridge = await ChatHistoryBridge.open(new NodeFileAdapter(join(dir, "rollback.sqlite")));
      await bridge.createConversation({ id: "target", title: "T", now: 1 });
      bridge.setActiveConversation("target");
      await bridge.beginTurn({ requestId: "t", userText: "目标问", conversationId: "target", now: 2 });
      await bridge.finishTurn("t", "complete", "目标答");
      bridge.setActiveConversation(null);
      const els = mockElements();
      let failOnce = true;
      const svc = mockService();
      const origLoad = svc.loadHistory.bind(svc);
      svc.loadHistory = (msgs) => {
        if (failOnce) {
          failOnce = false;
          throw new Error("装载失败");
        }
        return origLoad(msgs);
      };
      const panel = new ChatPanel(svc, els);
      panel.setHistoryBridge(bridge);
      await panel.restoreHistoryOnce();
      bridge.setActiveConversation(null);
      els.log.replaceChildren();
      svc.loadHistory = (msgs) => {
        if (failOnce) {
          failOnce = false;
          throw new Error("装载失败");
        }
        return origLoad(msgs);
      };
      failOnce = true;
      const failed = await panel.switchConversation("target");
      assert(!failed, "loadHistory failure rejects switch");
      assert(els.log.children.length === 0, "failed load does not leave target UI");
      assert(svc.getHistory().length === 0, "failed load does not leave target context");
      assert(panel.getActiveConversationId() === null, "active remains null");
      const retry = await panel.switchConversation("target");
      assert(retry, "retry switch after rollback succeeds");
      assert(els.log.children.some((n) => n.textContent === "目标问"), "retry UI matches target");
      assert(svc.getHistory().some((m) => m.content === "目标问"), "retry context matches target");
      await bridge.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
