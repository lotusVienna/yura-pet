// @ts-nocheck
// Phase 2.3.2-B.3.2：会话管理（新建 / 重命名 / 删除 / 回滚）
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
    this.failWrites = 0;
  }
  path() { return this.filePath; }
  async ensureDir() { await mkdir(dirname(this.filePath), { recursive: true }); }
  async read() {
    try { return new Uint8Array(await readFile(this.filePath)); }
    catch (err) { if (err && err.code === "ENOENT") return null; throw err; }
  }
  async write(bytes) {
    if (this.failWrites > 0) { this.failWrites--; throw new Error("注入的写盘失败"); }
    const tmp = `${this.filePath}.tmp`;
    await writeFile(tmp, bytes);
    await rename(tmp, this.filePath);
  }
}

class BlockedFailAdapter extends NodeFileAdapter {
  constructor(filePath) {
    super(filePath);
    this.blockNextWrite = false;
    this.writeStarted = null;
    this.signalWriteStarted = null;
    this.writeGate = null;
    this.releaseWrite = null;
  }
  armBlockedFailure() {
    this.blockNextWrite = true;
    this.writeStarted = new Promise((resolve) => { this.signalWriteStarted = resolve; });
    this.writeGate = new Promise((resolve) => { this.releaseWrite = resolve; });
  }
  async waitForBlockedWrite() {
    await this.writeStarted;
  }
  releaseBlockedWrite() {
    this.releaseWrite?.();
  }
  async write(bytes) {
    if (this.blockNextWrite) {
      this.blockNextWrite = false;
      this.signalWriteStarted?.();
      await this.writeGate;
      throw new Error("注入的并发关闭写盘失败");
    }
    await super.write(bytes);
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
  const mk = () => {
    const listeners = {};
    const classes = new Set();
    return {
      classList: {
        add(name) { classes.add(name); },
        remove(name) { classes.delete(name); },
        contains(name) { return classes.has(name); },
        toggle(name, force) { if (force === undefined ? !classes.has(name) : force) classes.add(name); else classes.delete(name); },
      },
      style: {},
      textContent: "",
      value: "",
      innerHTML: "",
      hidden: false,
      maxLength: 0,
      appendChild() {},
      addEventListener(type, fn) { (listeners[type] ??= []).push(fn); },
      removeEventListener() {},
      setAttribute() {},
      focus() {},
      click() { for (const fn of listeners.click ?? []) fn({ target: this, stopPropagation() {} }); },
    };
  };
  return {
    panel: mk(), log: trackingLog(), input: Object.assign(mk(), { value: "" }),
    sendBtn: mk(), stopBtn: mk(), closeBtn: mk(),
    modelSelect: Object.assign(mk(), { value: "llama3.2" }), statusEl: mk(),
    sessionDialog: mk(), sessionDialogTitle: mk(), sessionDialogMessage: mk(),
    sessionDialogInput: mk(), sessionDialogCancel: mk(), sessionDialogConfirm: mk(),
  };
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

async function seed(bridge, convId, requestId, user, assistant, now) {
  bridge.setActiveConversation(convId);
  const r = await bridge.beginTurn({ requestId, userText: user, conversationId: convId, now });
  if (!r.ok) throw new Error(r.error);
  await bridge.finishTurn(requestId, "complete", assistant);
}

async function reopen(path) {
  const b = await ChatHistoryBridge.open(new NodeFileAdapter(path));
  return b;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const dir = await mkdtemp(join(tmpdir(), "yura-b32-"));
  try {
    // 1. 删除失败：会话与消息保留，后续正常 flush 不会提交删除
    {
      const file = join(dir, "del-fail.sqlite");
      const adapter = new NodeFileAdapter(file);
      const bridge = await ChatHistoryBridge.open(adapter);
      await bridge.createConversation({ id: "a", title: "A", now: 1 });
      await bridge.createConversation({ id: "b", title: "B", now: 2 });
      await seed(bridge, "a", "ra", "A问", "A答", 10);
      await seed(bridge, "b", "rb", "B问", "B答", 20);
      bridge.setActiveConversation("a");
      const beforeMsgs = JSON.stringify(bridge.getConversationMessages("a"));
      const beforeConv = JSON.stringify(bridge.getConversationById("a"));
      adapter.failWrites = 1;
      const res = await bridge.deleteConversation("a");
      assert(res.ok === false && /已保留/.test(res.error), "delete failure is reported, not swallowed");
      assert(JSON.stringify(bridge.getConversationById("a")) === beforeConv, "conversation row restored exactly (incl. updatedAt)");
      assert(JSON.stringify(bridge.getConversationMessages("a")) === beforeMsgs, "all messages restored exactly");
      assert(bridge.getActiveConversationId() === "a", "active conversation unchanged after failed delete");
      // 之后正常写入另一个会话，触发 flush
      await seed(bridge, "b", "rb2", "B问2", "B答2", 30);
      await bridge.close();
      const re = await reopen(file);
      assert(re.getConversationById("a") !== null, "disk still has A after later normal flush");
      assert(re.getConversationMessages("a").length === 2, "disk still has A's messages");
      assert(re.getConversationMessages("b").length === 4, "other session's later messages persisted");
      await re.close();
    }

    // 1b. 删除写盘失败期间并发 close：关闭必须等待 Bridge 补偿后再最终 flush
    {
      const file = join(dir, "del-close-race.sqlite");
      const adapter = new BlockedFailAdapter(file);
      const bridge = await ChatHistoryBridge.open(adapter);
      await bridge.createConversation({ id: "a", title: "A", now: 1 });
      await seed(bridge, "a", "ra", "A问", "A答", 10);
      const beforeConversation = JSON.stringify(bridge.getConversationById("a"));
      const beforeMessages = JSON.stringify(bridge.getConversationMessages("a"));

      adapter.armBlockedFailure();
      const deleting = bridge.deleteConversation("a");
      await adapter.waitForBlockedWrite();
      const closing = bridge.close();
      adapter.releaseBlockedWrite();

      const result = await deleting;
      assert(result.ok === false && /已保留/.test(result.error), "delete fails while close is waiting");
      await closing;

      const reopened = await reopen(file);
      assert(JSON.stringify(reopened.getConversationById("a")) === beforeConversation, "concurrent close preserves conversation after delete rollback");
      assert(JSON.stringify(reopened.getConversationMessages("a")) === beforeMessages, "concurrent close preserves messages after delete rollback");
      await reopened.close();
    }

    // 2. 重命名失败：名称与 updatedAt 恢复，后续 flush 不提交
    {
      const file = join(dir, "ren-fail.sqlite");
      const adapter = new NodeFileAdapter(file);
      const bridge = await ChatHistoryBridge.open(adapter);
      await bridge.createConversation({ id: "a", title: "旧名", now: 5 });
      await bridge.createConversation({ id: "b", title: "B", now: 6 });
      const before = bridge.getConversationById("a");
      adapter.failWrites = 1;
      const res = await bridge.renameConversation("a", "新名");
      assert(!res.ok, "rename failure reported");
      const after = bridge.getConversationById("a");
      assert(after.title === "旧名" && after.updatedAt === before.updatedAt, "title and updatedAt restored");
      await seed(bridge, "b", "rb", "问", "答", 50);
      await bridge.close();
      const re = await reopen(file);
      assert(re.getConversationById("a").title === "旧名", "disk keeps old title after later flush");
      assert(re.getConversationById("a").updatedAt === 5, "disk keeps old updatedAt");
      await re.close();
    }

    // 3. 并发：删除失败时，并发写入其他会话的消息不被回滚，也不夹带删除落盘
    {
      const file = join(dir, "concurrent.sqlite");
      const adapter = new NodeFileAdapter(file);
      const bridge = await ChatHistoryBridge.open(adapter);
      await bridge.createConversation({ id: "a", title: "A", now: 1 });
      await bridge.createConversation({ id: "b", title: "B", now: 2 });
      await seed(bridge, "a", "ra", "A问", "A答", 10);
      bridge.setActiveConversation("b");
      adapter.failWrites = 1;
      const deleting = bridge.deleteConversation("a");
      const writing = bridge.beginTurn({ requestId: "rb", userText: "并发B", conversationId: "b", now: 100 });
      const [d, w] = await Promise.all([deleting, writing]);
      assert(!d.ok, "concurrent: delete failed");
      assert(w.ok, "concurrent: other session's write succeeded");
      await bridge.finishTurn("rb", "complete", "并发答");
      await bridge.close();
      const re = await reopen(file);
      assert(re.getConversationMessages("a").length === 2, "concurrent: A fully preserved on disk");
      assert(re.getConversationMessages("b").map((m) => m.content).join(",") === "并发B,并发答", "concurrent: B messages preserved");
      await re.close();
    }

    // 4. 创建失败：撤销内存中的新会话
    {
      const file = join(dir, "create-fail.sqlite");
      const adapter = new NodeFileAdapter(file);
      const bridge = await ChatHistoryBridge.open(adapter);
      adapter.failWrites = 1;
      const res = await bridge.createConversation({ id: "x", title: "X" });
      assert(!res.ok && bridge.getConversationById("x") === null, "failed create is undone in memory");
      await bridge.createConversation({ id: "y", title: "Y" });
      await bridge.close();
      const re = await reopen(file);
      assert(re.getConversationById("x") === null && re.getConversationById("y") !== null, "failed create never reaches disk");
      await re.close();
    }

    // 5. 删除成功：磁盘无会话和消息，活动会话为 null；pending turn 拒绝删除
    {
      const file = join(dir, "del-ok.sqlite");
      const bridge = await reopen(file);
      await bridge.createConversation({ id: "a", title: "A", now: 1 });
      await seed(bridge, "a", "ra", "问", "答", 10);
      bridge.setActiveConversation("a");
      await bridge.beginTurn({ requestId: "pend", userText: "进行中", conversationId: "a", now: 20 });
      const refused = await bridge.deleteConversation("a");
      assert(!refused.ok && bridge.getConversationById("a") !== null, "delete refused while a turn is pending");
      await bridge.finishTurn("pend", "cancelled", "");
      const ok = await bridge.deleteConversation("a");
      assert(ok.ok && bridge.getActiveConversationId() === null, "delete ok clears active id");
      assert(bridge.getConversationMessages("a").length === 0, "messages cascaded");
      await bridge.close();
      const re = await reopen(file);
      assert(re.listConversations().length === 0, "disk has no conversations after delete");
      await re.close();
    }

    // 6. 重命名校验
    {
      const bridge = await reopen(join(dir, "ren-valid.sqlite"));
      await bridge.createConversation({ id: "a", title: "A", now: 1 });
      assert(!(await bridge.renameConversation("a", "   ")).ok, "empty title rejected");
      assert(!(await bridge.renameConversation("a", "长".repeat(200))).ok, "too-long title rejected");
      assert(!(await bridge.renameConversation("nope", "x")).ok, "unknown id rejected");
      const r = await bridge.renameConversation("a", "  新标题  ");
      assert(r.ok && bridge.getConversationById("a").title === "新标题", "title trimmed and saved");
      await bridge.close();
    }

    // 7. ChatPanel：新建 / 列表排序 / 重命名 / 删除 / 空状态 / 重启
    {
      localStorage.removeItem("yura-last-conversation-id");
      const file = join(dir, "panel.sqlite");
      const bridge = await reopen(file);
      const els = mockElements();
      const svc = mockService();
      const panel = new ChatPanel(svc, els);
      panel.setHistoryBridge(bridge);
      await panel.restoreHistoryOnce();
      assert(await panel.createNewConversation(), "create first session");
      const first = panel.getActiveConversationId();
      assert(first && panel.getSessionList().length === 1 && panel.getSessionList()[0].title === "新会话", "list shows default title");
      els.input.value = "你好";
      await panel["handleSend"]();
      await sleep(30);
      assert(await panel.createNewConversation(), "create second session");
      const second = panel.getActiveConversationId();
      assert(second !== first, "new session is active");
      assert(els.log.children.length === 0 && svc.getHistory().length === 0, "new session has empty UI and context");
      const list = panel.getSessionList();
      assert(list[0].id === second && list[0].active && list.some((i) => i.id === first && i.preview.includes("你好")), "list sorted by updatedAt desc, active highlighted, preview shown");
      assert(await panel.renameConversation(first, "项目讨论"), "rename session");
      assert(panel.getSessionList().find((i) => i.id === first).title === "项目讨论", "list shows new name");
      assert(!(await panel.renameConversation(first, "")), "empty rename rejected");
      assert(await panel.deleteConversation(second), "delete active session");
      assert(panel.getActiveConversationId() === first, "switches to remaining session");
      assert(els.log.children.map((n) => n.textContent).includes("你好"), "remaining session UI restored");
      assert(await panel.deleteConversation(first), "delete last session");
      assert(panel.isEmptyState() && panel.getActiveConversationId() === null, "empty state after deleting last");
      assert(bridge.listConversations().length === 0, "no session auto-created");
      els.input.value = "空状态发送";
      await panel["handleSend"]();
      assert(bridge.listConversations().length === 0 && svc.getSendCount() === 1, "send blocked in empty state, no auto-create");
      assert(await panel.createNewConversation() && !panel.isEmptyState(), "new session leaves empty state");
      const kept = panel.getActiveConversationId();
      await bridge.close();
      panel.destroy();
      localStorage.setItem("yura-last-conversation-id", kept);
      const bridge2 = await reopen(file);
      const panel2 = new ChatPanel(mockService(), mockElements());
      panel2.setHistoryBridge(bridge2);
      await panel2.restoreHistoryOnce();
      assert(panel2.getActiveConversationId() === kept && panel2.getSessionList().length === 1, "restart restores last session");
      await bridge2.close();
      panel2.destroy();
    }

    // 8. 应用内会话弹窗：重命名预填、确认返回、取消关闭，删除不显示输入框
    {
      const bridge = await reopen(join(dir, "dialog.sqlite"));
      await bridge.createConversation({ id: "dlg", title: "原名称", now: 1 });
      const els = mockElements();
      const panel = new ChatPanel(mockService(), els);
      panel.setHistoryBridge(bridge);
      await panel.restoreHistoryOnce();
      const renamePromise = panel["showSessionDialog"]({ mode: "rename", title: "原名称" });
      assert(!els.sessionDialog.classList.contains("hidden"), "rename dialog becomes visible");
      assert(els.sessionDialogInput.value === "原名称" && els.sessionDialogInput.maxLength === 60, "rename dialog prefills and limits title");
      els.sessionDialogInput.value = "新名称";
      els.sessionDialogConfirm.click();
      assert(await renamePromise === "新名称" && els.sessionDialog.classList.contains("hidden"), "rename dialog confirms entered title");
      const deletePromise = panel["showSessionDialog"]({ mode: "delete", title: "原名称" });
      assert(els.sessionDialogInput.hidden && els.sessionDialogMessage.textContent.includes("不可恢复"), "delete dialog hides input and warns about permanence");
      els.sessionDialogCancel.click();
      assert(await deletePromise === null && bridge.getConversationById("dlg") !== null, "cancelled delete leaves conversation intact");
      panel.destroy();
      await bridge.close();
    }

    // 8. 删除生成中的活动会话：先取消并落盘终态，再删除
    {
      localStorage.removeItem("yura-last-conversation-id");
      const file = join(dir, "active-del.sqlite");
      const bridge = await reopen(file);
      await bridge.createConversation({ id: "ca", title: "A", now: 1 });
      await bridge.createConversation({ id: "cb", title: "B", now: 2 });
      await seed(bridge, "cb", "rb", "B问", "B答", 3);
      bridge.setActiveConversation("ca");
      const els = mockElements();
      const svc = mockService({ hold: true });
      const panel = new ChatPanel(svc, els);
      panel.setHistoryBridge(bridge);
      await panel.restoreHistoryOnce();
      await panel.switchConversation("ca");
      els.input.value = "生成中";
      const sending = panel["handleSend"]();
      for (let i = 0; i < 50 && !panel.getActivePersistRequestId(); i++) await sleep(10);
      assert(panel.getActivePersistRequestId(), "request active");
      const del = panel.deleteConversation("ca");
      await sleep(30);
      svc.emitChunk("迟到片段");
      svc.release();
      await sending;
      assert(await del, "delete active generating session ok");
      assert(bridge.getConversationById("ca") === null, "session deleted");
      assert(panel.getActivePersistRequestId() === null, "active request cleared");
      assert(panel.getActiveConversationId() === "cb", "switched to remaining session");
      assert(!els.log.children.some((n) => String(n.textContent).includes("迟到片段")), "late chunk not shown");
      assert(bridge.getConversationMessages("cb").length === 2, "other session untouched");
      await bridge.close();
      panel.destroy();
    }

    // 9. 删除时落盘失败：不删除，UI 与上下文不变
    {
      localStorage.removeItem("yura-last-conversation-id");
      const file = join(dir, "panel-fail.sqlite");
      const adapter = new NodeFileAdapter(file);
      const bridge = await ChatHistoryBridge.open(adapter);
      await bridge.createConversation({ id: "a", title: "A", now: 1 });
      await seed(bridge, "a", "ra", "A问", "A答", 10);
      bridge.setActiveConversation("a");
      const els = mockElements();
      const svc = mockService();
      const panel = new ChatPanel(svc, els);
      panel.setHistoryBridge(bridge);
      await panel.restoreHistoryOnce();
      adapter.failWrites = 1;
      assert(!(await panel.deleteConversation("a")), "panel delete reports failure");
      assert(panel.getActiveConversationId() === "a" && !panel.isEmptyState(), "active id unchanged");
      assert(svc.getHistory().length === 2 && els.log.children.map((n) => n.textContent).includes("A答"), "UI and AI context unchanged");
      assert(bridge.getConversationMessages("a").length === 2, "messages kept");
      await bridge.close();
      panel.destroy();
    }

    // B.3.3：受控关闭等待正在发送的请求与终态持久化，再关闭 Bridge
    {
      localStorage.removeItem("yura-last-conversation-id");
      const file = join(dir, "controlled-shutdown.sqlite");
      const bridge = await reopen(file);
      await bridge.createConversation({ id: "shutdown", title: "Shutdown", now: 1 });
      bridge.setActiveConversation("shutdown");
      const els = mockElements();
      const svc = mockService({ hold: true });
      const panel = new ChatPanel(svc, els);
      panel.setHistoryBridge(bridge);
      await panel.restoreHistoryOnce();
      els.input.value = "退出前保存";
      panel["startSend"]();
      for (let i = 0; i < 50 && !panel.getActivePersistRequestId(); i++) await sleep(10);
      assert(panel.getActivePersistRequestId(), "shutdown test has active persisted request");

      let shutdownDone = false;
      const shuttingDown = panel.shutdown().then(() => { shutdownDone = true; });
      await sleep(20);
      assert(!shutdownDone, "shutdown waits for in-flight send task");
      svc.release();
      await shuttingDown;
      assert(shutdownDone, "shutdown completes after send task and terminal persistence");
      const reopened = await reopen(file);
      const messages = reopened.getConversationMessages("shutdown");
      assert(messages.length === 2 && messages[1].status === "cancelled", "shutdown persists cancelled assistant turn before Bridge close");
      await reopened.close();
    }

    // B.3.3：等待超时后旧 shutdown 链必须中止；原任务结束后可安全重试
    {
      const file = join(dir, "shutdown-timeout-retry.sqlite");
      const bridge = await reopen(file);
      await bridge.createConversation({ id: "shutdown-timeout", title: "Shutdown timeout", now: 1 });
      bridge.setActiveConversation("shutdown-timeout");
      const els = mockElements();
      const svc = mockService({ hold: true });
      const panel = new ChatPanel(svc, els);
      panel.setHistoryBridge(bridge);
      await panel.restoreHistoryOnce();
      els.input.value = "超时后仍要安全保存";
      panel["startSend"]();
      for (let i = 0; i < 50 && !panel.getActivePersistRequestId(); i++) await sleep(10);
      assert(panel.getActivePersistRequestId(), "timeout test has active persisted request");
      panel["shutdownWaitTimeoutMs"] = 20;

      let timeoutKind = "";
      try {
        await panel.shutdown();
      } catch (err) {
        timeoutKind = err.kind ?? "";
      }
      assert(timeoutKind === "timeout", "shutdown reports a classified wait timeout");
      assert(bridge.isAvailable(), "timeout leaves Bridge available and does not close it");

      // 释放原发送任务；第一次 shutdown 已因 timeout 中止，不得在后台继续 close。
      svc.release();
      await sleep(30);
      assert(bridge.isAvailable(), "timed-out shutdown does not continue closing Bridge in background");

      await panel.shutdown();
      assert(!bridge.isAvailable(), "shutdown retry closes Bridge after the original task settles");
      const reopened = await reopen(file);
      const messages = reopened.getConversationMessages("shutdown-timeout");
      assert(messages.length === 2 && messages[1].status === "cancelled", "retry persists cancelled turn after timeout");
      await reopened.close();
    }

    // B.3.3：终态保存失败必须阻止关闭，修复后允许重试
    {
      const file = join(dir, "shutdown-persist-failure.sqlite");
      const adapter = new NodeFileAdapter(file);
      const bridge = await ChatHistoryBridge.open(adapter);
      await bridge.createConversation({ id: "shutdown-fail", title: "Shutdown fail", now: 1 });
      bridge.setActiveConversation("shutdown-fail");
      const els = mockElements();
      const svc = mockService({ hold: true });
      const panel = new ChatPanel(svc, els);
      panel.setHistoryBridge(bridge);
      await panel.restoreHistoryOnce();
      els.input.value = "必须保存";
      panel["startSend"]();
      for (let i = 0; i < 50 && !panel.getActivePersistRequestId(); i++) await sleep(10);
      assert(panel.getActivePersistRequestId(), "failure test has active persisted request");
      svc.release();
      // wait until the send task has settled, leaving its turn pending for shutdown to finalize
      for (let i = 0; i < 50 && svc.hasActiveRequest(); i++) await sleep(10);
      adapter.failWrites = 2;
      let failed = false;
      try { await panel.shutdown(); } catch { failed = true; }
      assert(failed && bridge.isAvailable(), "persistence failure rejects shutdown and keeps Bridge open");
      await panel.shutdown();
      const reopened = await reopen(file);
      const messages = reopened.getConversationMessages("shutdown-fail");
      assert(messages.length === 2 && messages[1].status === "cancelled", "shutdown retry persists terminal state");
      await reopened.close();
    }

    // B.3.3：历史初始化失败时必须 fail closed，不能在没有可用 Bridge 时退出
    {
      const panel = new ChatPanel(mockService(), mockElements());
      panel.markHistoryUnavailable(new Error("模拟 SQLite 初始化失败"));
      let firstKind = "";
      try {
        await panel.shutdown();
      } catch (err) {
        firstKind = err.kind ?? "";
      }
      assert(firstKind === "persistence", "history initialization failure blocks controlled shutdown");
      assert(!panel["destroyed"], "panel is not destroyed when history initialization failed");
      assert(panel["historyBridge"] === null, "failed initialization does not fabricate a Bridge");

      let retryKind = "";
      try {
        await panel.shutdown();
      } catch (err) {
        retryKind = err.kind ?? "";
      }
      assert(retryKind === "persistence" && !panel["destroyed"], "repeated shutdown attempt remains fail closed");
      panel.destroy();
    }

    // 10. 销毁后的操作不更新 DOM，也不抛错
    {
      const bridge = await reopen(join(dir, "destroyed.sqlite"));
      const panel = new ChatPanel(mockService(), mockElements());
      panel.setHistoryBridge(bridge);
      panel.destroy();
      assert(!(await panel.createNewConversation()), "create after destroy is a no-op");
      assert(bridge.listConversations().length === 0, "no session created after destroy");
      await bridge.close();
    }
    console.log("ALL B.3.2 TESTS DONE");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
