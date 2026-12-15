// @ts-nocheck
// Phase 2.3.2-B.2-H2：启动历史恢复
import { mkdtemp, rm, writeFile, mkdir, readFile, rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ChatHistoryBridge } from "./bridge";
import { ChatPanel } from "../chat";
import { ChatService } from "../ai/chatService";

if (typeof globalThis.document === "undefined") {
  globalThis.document = {
    createElement() {
      return {
        className: "",
        textContent: "",
        appendChild() {},
        classList: { add() {}, remove() {}, contains() { return false; } },
      };
    },
    getElementById() { return null; },
  };
}
if (typeof globalThis.window === "undefined") {
  globalThis.window = { setTimeout, clearTimeout };
}
if (typeof globalThis.localStorage === "undefined") {
  const store = new Map();
  globalThis.localStorage = {
    getItem(k) { return store.get(k) ?? null; },
    setItem(k, v) { store.set(k, String(v)); },
    removeItem(k) { store.delete(k); },
  };
}

function assert(cond: boolean, msg: string): void {
  if (!cond) throw new Error("FAIL: " + msg);
  console.log("PASS:", msg);
}

class NodeFileAdapter {
  constructor(filePath, options = {}) {
    this.filePath = filePath;
    this.failFrom = options.failFrom ?? 0;
    this.failUntil = options.failUntil ?? 0;
    this.writes = 0;
  }
  path() { return this.filePath; }
  async ensureDir() { await mkdir(dirname(this.filePath), { recursive: true }); }
  async read() {
    try { return new Uint8Array(await readFile(this.filePath)); }
    catch (err) { if (err && err.code === "ENOENT") return null; throw err; }
  }
  async write(bytes) {
    this.writes += 1;
    if (this.failFrom && this.writes >= this.failFrom && this.writes <= this.failUntil) {
      throw new Error("模拟写入失败");
    }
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
    classList: {
      add() {},
      remove() {},
      contains() { return false; },
    },
    appendChild(node) {
      children.push(node);
      return node;
    },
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
  const mk = (tag = "div") => ({
    tagName: tag.toUpperCase(),
    classList: { add() {}, remove() {}, contains() { return false; } },
    style: {},
    textContent: "",
    value: "",
    innerHTML: "",
    appendChild() {},
    addEventListener() {},
    removeEventListener() {},
    focus() {},
    scrollTop: 0,
    scrollHeight: 0,
  });
  return {
    panel: Object.assign(mk(), { classList: { add() {}, remove() {}, contains(c) { return c === "hidden" ? this._hidden : false; }, _hidden: false } }),
    log: trackingLog(),
    input: Object.assign(mk("input"), { value: "" }),
    sendBtn: mk("button"),
    stopBtn: mk("button"),
    closeBtn: mk("button"),
    modelSelect: Object.assign(mk("select"), { value: "llama3.2" }),
    statusEl: mk(),
  };
}

function mockService() {
  let sendCount = 0;
  const calls = [];
  let history = [];
  let active = false;
  return {
    getModel: () => "llama3.2",
    setModel() {},
    getProvider: () => ({ id: "ollama", getBaseUrl: () => "http://127.0.0.1:11434" }),
    cancel() { active = false; },
    hasActiveRequest: () => active,
    loadHistory(msgs) {
      if (active) throw new Error("请求进行中，拒绝装载历史");
      history = msgs.map((m) => ({ role: m.role, content: m.content }));
    },
    getHistory: () => history.map((m) => ({ ...m })),
    async send(text, callbacks) {
      sendCount++;
      active = true;
      calls.push({ text, requestId: callbacks.requestId });
      const reply = `回复:${text}`;
      if (callbacks.onChunk) callbacks.onChunk(reply);
      if (callbacks.onDone) callbacks.onDone(reply);
      active = false;
      return;
    },
    getSendCount: () => sendCount,
    getCalls: () => calls,
  };
}

async function seedSixteen(bridge) {
  // 5 complete + 1 cancelled + 1 error + 1 pending = 16 messages
  for (let i = 1; i <= 5; i++) {
    const id = `c${i}`;
    const ok = await bridge.beginTurn({ requestId: id, userText: `问${i}`, now: 1000 + i });
    if (!ok.ok) throw new Error("begin complete failed");
    await bridge.finishTurn(id, "complete", `答${i}`);
  }
  {
    const ok = await bridge.beginTurn({ requestId: "can", userText: "取消问", now: 2000 });
    if (!ok.ok) throw new Error("begin cancel failed");
    await bridge.finishTurn("can", "cancelled", "取消答");
  }
  {
    const ok = await bridge.beginTurn({ requestId: "err", userText: "错误问", now: 3000 });
    if (!ok.ok) throw new Error("begin error failed");
    await bridge.finishTurn("err", "error", "错误答");
  }
  {
    const ok = await bridge.beginTurn({ requestId: "pen", userText: "中断问", now: 4000 });
    if (!ok.ok) throw new Error("begin pending failed");
  }
  const conv = bridge.getLatestConversation();
  const msgs = bridge.getConversationMessages(conv.id);
  if (msgs.length !== 16) throw new Error(`expected 16 messages, got ${msgs.length}`);
  return conv;
}

async function main(): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "yura-h2-"));
  try {
    // --- 1. 恢复 16 条：UI 全部，上下文仅完整轮次 ---
    {
      localStorage.removeItem("yura-last-conversation-id");
      const bridge = await ChatHistoryBridge.open(new NodeFileAdapter(join(dir, "sixteen.sqlite")));
      await seedSixteen(bridge);
      const els = mockElements();
      const svc = mockService();
      const panel = new ChatPanel(svc, els);
      panel.setHistoryBridge(bridge);
      await panel.restoreHistoryOnce();
      assert(panel.getRestoreState() === "restored", "16-msg restore state restored");
      assert(els.log.children.length === 16, "UI shows all 16 raw messages");
      const texts = els.log.children.map((n) => n.textContent);
      assert(texts.some((t) => t.includes("问1") && !t.includes("[")), "complete user shown plain");
      assert(texts.some((t) => t.includes("答1") && !t.includes("[")), "complete assistant shown plain");
      assert(texts.some((t) => t.includes("取消答") && t.includes("[已停止]")), "cancelled marked stopped");
      assert(texts.some((t) => t.includes("错误答") && t.includes("[失败]")), "error marked failed");
      assert(texts.some((t) => t.includes("[中断]")), "pending marked interrupted");
      const hist = svc.getHistory();
      assert(hist.length === 10, "AI context has only 5 complete turns (10 messages)");
      assert(hist.every((m) => !String(m.content).includes("取消") && !String(m.content).includes("错误") && !String(m.content).includes("中断")), "cancelled/error/pending excluded from context");
      assert(hist[0].content === "问1" && hist[1].content === "答1", "context order starts with first complete turn");
      // DB unchanged
      const after = bridge.getConversationMessages(bridge.getLatestConversation().id);
      assert(after.length === 16, "DB message count unchanged after restore");
      await bridge.close();
    }

    // --- 2. 无效 lastConversationId 回退最新 ---
    {
      localStorage.setItem("yura-last-conversation-id", "does-not-exist");
      const bridge = await ChatHistoryBridge.open(new NodeFileAdapter(join(dir, "fallback.sqlite")));
      const ok = await bridge.beginTurn({ requestId: "fb", userText: "回退问", now: 5000 });
      assert(ok.ok, "fallback seed ok");
      await bridge.finishTurn("fb", "complete", "回退答");
      const els = mockElements();
      const svc = mockService();
      const panel = new ChatPanel(svc, els);
      panel.setHistoryBridge(bridge);
      await panel.restoreHistoryOnce();
      assert(els.log.children.length === 2, "invalid last id falls back to latest conversation");
      assert(svc.getHistory().map((m) => m.content).join(",") === "回退问,回退答", "fallback context correct");
      assert(localStorage.getItem("yura-last-conversation-id") === bridge.getLatestConversation().id, "valid id written back");
      await bridge.close();
    }

    // --- 3. 空数据库 ---
    {
      localStorage.removeItem("yura-last-conversation-id");
      const bridge = await ChatHistoryBridge.open(new NodeFileAdapter(join(dir, "empty.sqlite")));
      const els = mockElements();
      const svc = mockService();
      const panel = new ChatPanel(svc, els);
      panel.setHistoryBridge(bridge);
      await panel.restoreHistoryOnce();
      assert(panel.getRestoreState() === "restored", "empty db restore succeeds");
      assert(els.log.children.length === 0, "empty db renders nothing");
      assert(svc.getHistory().length === 0, "empty db does not load context");
      await bridge.close();
    }

    // --- 4. Bridge 不可用不阻止启动 ---
    {
      const els = mockElements();
      const svc = mockService();
      const panel = new ChatPanel(svc, els);
      panel.markHistoryUnavailable(new Error("open failed"));
      assert(panel.getHistoryState() === "unavailable", "bridge failure marks unavailable");
      assert(panel.getRestoreState() === "not-started", "unavailable does not start restore");
      els.input.value = "仍可发送";
      await panel["handleSend"]();
      assert(svc.getSendCount() === 1, "bridge unavailable does not block send");
    }

    // --- 5. 恢复失败不阻止正常聊天 ---
    {
      localStorage.removeItem("yura-last-conversation-id");
      const bridge = await ChatHistoryBridge.open(new NodeFileAdapter(join(dir, "readfail.sqlite")));
      await bridge.beginTurn({ requestId: "rf", userText: "有", now: 6000 });
      await bridge.finishTurn("rf", "complete", "答");
      const orig = bridge.getRawHistory.bind(bridge);
      bridge.getRawHistory = () => { throw new Error("读取失败"); };
      const els = mockElements();
      const svc = mockService();
      const panel = new ChatPanel(svc, els);
      panel.setHistoryBridge(bridge);
      await panel.restoreHistoryOnce();
      assert(panel.getRestoreState() === "failed", "read failure sets failed");
      els.input.value = "失败后仍可发";
      await panel["handleSend"]();
      assert(svc.getSendCount() === 1, "restore failure does not block send");
      bridge.getRawHistory = orig;
      await bridge.close();
    }

    // --- 6. 重复恢复不重复渲染 ---
    {
      localStorage.removeItem("yura-last-conversation-id");
      const bridge = await ChatHistoryBridge.open(new NodeFileAdapter(join(dir, "dup.sqlite")));
      await bridge.beginTurn({ requestId: "d1", userText: "一次", now: 7000 });
      await bridge.finishTurn("d1", "complete", "一次答");
      const els = mockElements();
      const svc = mockService();
      const panel = new ChatPanel(svc, els);
      panel.setHistoryBridge(bridge);
      await panel.restoreHistoryOnce();
      await panel.restoreHistoryOnce();
      await panel.restoreHistoryOnce();
      assert(els.log.children.length === 2, "duplicate restore does not duplicate bubbles");
      await bridge.close();
    }

    // --- 7. 恢复期间发送：等待恢复，不覆盖新上下文 ---
    {
      localStorage.removeItem("yura-last-conversation-id");
      const bridge = await ChatHistoryBridge.open(new NodeFileAdapter(join(dir, "race-send.sqlite")));
      await bridge.beginTurn({ requestId: "rs", userText: "旧上下文", now: 8000 });
      await bridge.finishTurn("rs", "complete", "旧回答");
      const els = mockElements();
      const svc = mockService();
      const panel = new ChatPanel(svc, els);
      panel.setHistoryBridge(bridge);
      els.input.value = "新消息";
      const sendP = panel["handleSend"]();
      await sendP;
      assert(svc.getSendCount() === 1, "send during restore still sends once");
      assert(svc.getHistory().map((m) => m.content).join(",") === "旧上下文,旧回答", "restore loaded context before send; send did not get overwritten after");
      await bridge.close();
    }

    // --- 8. 恢复期间 hide 不产生迟到 DOM ---
    {
      localStorage.removeItem("yura-last-conversation-id");
      const bridge = await ChatHistoryBridge.open(new NodeFileAdapter(join(dir, "race-hide.sqlite")));
      await bridge.beginTurn({ requestId: "rh", userText: "隐藏", now: 9000 });
      await bridge.finishTurn("rh", "complete", "隐藏答");
      const els = mockElements();
      const svc = mockService();
      const panel = new ChatPanel(svc, els);
      panel.setHistoryBridge(bridge);
      panel.hide();
      await panel.restoreHistoryOnce();
      assert(els.log.children.length === 0, "hide during restore skips DOM render");
      await bridge.close();
    }

    // --- 9. 恢复期间 destroy 不产生迟到 DOM ---
    {
      localStorage.removeItem("yura-last-conversation-id");
      const bridge = await ChatHistoryBridge.open(new NodeFileAdapter(join(dir, "race-destroy.sqlite")));
      await bridge.beginTurn({ requestId: "rd", userText: "销毁", now: 10000 });
      await bridge.finishTurn("rd", "complete", "销毁答");
      const els = mockElements();
      const svc = mockService();
      const panel = new ChatPanel(svc, els);
      panel.setHistoryBridge(bridge);
      panel.destroy();
      await panel.restoreHistoryOnce();
      assert(els.log.children.length === 0, "destroy during restore skips DOM render");
      await bridge.close();
    }

    // T01/T02: 恢复期间发送，结束后 user 气泡仍在，assistant 完整回复仍在容器内
    {
      localStorage.removeItem("yura-last-conversation-id");
      const bridge = await ChatHistoryBridge.open(new NodeFileAdapter(join(dir, "t01.sqlite")));
      await bridge.beginTurn({ requestId: "t01", userText: "历史问", now: 11000 });
      await bridge.finishTurn("t01", "complete", "历史答");
      const els = mockElements();
      const svc = mockService();
      const panel = new ChatPanel(svc, els);
      panel.setHistoryBridge(bridge);
      els.input.value = "新问题";
      await panel["handleSend"]();
      const texts = els.log.children.map((n) => n.textContent);
      assert(texts.some((t) => t === "新问题"), "T01 user bubble still in log after restore");
      assert(texts.some((t) => t.includes("回复:新问题")), "T02 assistant bubble has full reply and stays in log");
      assert(els.log.children.includes(els.log.children.find((n) => n.textContent === "新问题")), "T01 user bubble is attached to log");
      const histCount = texts.filter((t) => t.includes("历史")).length;
      assert(histCount === 2, "T01 history still present and not duplicated");
      await bridge.close();
    }

    // T03: 恢复期间连续发送，历史恢复不能清除新消息
    {
      localStorage.removeItem("yura-last-conversation-id");
      const bridge = await ChatHistoryBridge.open(new NodeFileAdapter(join(dir, "t03.sqlite")));
      await bridge.beginTurn({ requestId: "t03", userText: "旧", now: 12000 });
      await bridge.finishTurn("t03", "complete", "旧答");
      const els = mockElements();
      const svc = mockService();
      const panel = new ChatPanel(svc, els);
      panel.setHistoryBridge(bridge);
      els.input.value = "第一条";
      const p1 = panel["handleSend"]();
      els.input.value = "第二条";
      const p2 = panel["handleSend"]();
      await Promise.all([p1, p2]);
      const texts = els.log.children.map((n) => n.textContent);
      assert(texts.includes("第二条"), "T03 latest user message survives restore clear");
      assert(texts.filter((t) => t === "第一条").length <= 1, "T03 first message not duplicated by restore");
      assert(texts.filter((t) => t.includes("旧")).length === 2, "T03 history rendered once");
      await bridge.close();
    }

    // T04/T05: 第一次恢复失败，第二次成功，且不重复渲染
    {
      localStorage.removeItem("yura-last-conversation-id");
      const bridge = await ChatHistoryBridge.open(new NodeFileAdapter(join(dir, "t04.sqlite")));
      await bridge.beginTurn({ requestId: "t04", userText: "重试问", now: 13000 });
      await bridge.finishTurn("t04", "complete", "重试答");
      let failOnce = true;
      const orig = bridge.getRawHistory.bind(bridge);
      bridge.getRawHistory = (id) => {
        if (failOnce) {
          failOnce = false;
          throw new Error("第一次失败");
        }
        return orig(id);
      };
      const els = mockElements();
      const svc = mockService();
      const panel = new ChatPanel(svc, els);
      panel.setHistoryBridge(bridge);
      await panel.restoreHistoryOnce();
      assert(panel.getRestoreState() === "failed", "T04 first restore fails");
      await panel.restoreHistoryOnce();
      assert(panel.getRestoreState() === "restored", "T04 second restore succeeds");
      assert(els.log.children.length === 2, "T05 retry success renders history once");
      await panel.restoreHistoryOnce();
      assert(els.log.children.length === 2, "T05 further calls do not duplicate");
      await bridge.close();
    }

    // T06: 恢复失败后正常发送仍可用
    {
      localStorage.removeItem("yura-last-conversation-id");
      const bridge = await ChatHistoryBridge.open(new NodeFileAdapter(join(dir, "t06.sqlite")));
      await bridge.beginTurn({ requestId: "t06", userText: "有", now: 14000 });
      await bridge.finishTurn("t06", "complete", "答");
      bridge.getRawHistory = () => { throw new Error("失败"); };
      const els = mockElements();
      const svc = mockService();
      const panel = new ChatPanel(svc, els);
      panel.setHistoryBridge(bridge);
      await panel.restoreHistoryOnce();
      assert(panel.getRestoreState() === "failed", "T06 restore failed");
      els.input.value = "失败后发送";
      await panel["handleSend"]();
      const texts = els.log.children.map((n) => n.textContent);
      assert(texts.includes("失败后发送"), "T06 user bubble exists after failed restore");
      assert(texts.some((t) => t.includes("回复:失败后发送")), "T06 assistant reply present");
      await bridge.close();
    }

    // T07/T08 already covered above; reaffirm no detached nodes after hide/destroy
    {
      localStorage.removeItem("yura-last-conversation-id");
      const bridge = await ChatHistoryBridge.open(new NodeFileAdapter(join(dir, "t07.sqlite")));
      await bridge.beginTurn({ requestId: "t07", userText: "隐藏2", now: 15000 });
      await bridge.finishTurn("t07", "complete", "隐藏答2");
      const els = mockElements();
      const svc = mockService();
      const panel = new ChatPanel(svc, els);
      panel.setHistoryBridge(bridge);
      const before = els.log.children.length;
      panel.hide();
      await panel.restoreHistoryOnce();
      assert(els.log.children.length === before, "T07 hide produces no late DOM nodes");
      await bridge.close();
    }
    {
      localStorage.removeItem("yura-last-conversation-id");
      const bridge = await ChatHistoryBridge.open(new NodeFileAdapter(join(dir, "t08.sqlite")));
      await bridge.beginTurn({ requestId: "t08", userText: "销毁2", now: 16000 });
      await bridge.finishTurn("t08", "complete", "销毁答2");
      const els = mockElements();
      const svc = mockService();
      const panel = new ChatPanel(svc, els);
      panel.setHistoryBridge(bridge);
      const before = els.log.children.length;
      panel.destroy();
      await panel.restoreHistoryOnce();
      assert(els.log.children.length === before, "T08 destroy produces no late DOM nodes");
      await bridge.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  console.log("all phase 2.3.2-B.2-H2 restore tests passed");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
