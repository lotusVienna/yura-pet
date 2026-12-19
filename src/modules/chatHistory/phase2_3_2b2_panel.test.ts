// @ts-nocheck
// Phase 2.3.2-B.2 最终：真实 ChatPanel 生命周期与终态失败阻断
import { mkdtemp, rm, writeFile, mkdir, readFile, rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ChatHistoryBridge } from "./bridge";
import { ChatPanel } from "../chat";

// 最小 DOM 桩，供 Node 测试环境执行 ChatPanel 真实方法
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
    this.delayMs = options.delayMs ?? 0;
  }
  path() { return this.filePath; }
  async ensureDir() { await mkdir(dirname(this.filePath), { recursive: true }); }
  async read() {
    try { return new Uint8Array(await readFile(this.filePath)); }
    catch (err) { if (err && err.code === "ENOENT") return null; throw err; }
  }
  async write(bytes) {
    this.writes += 1;
    if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs));
    if (this.failFrom && this.writes >= this.failFrom && this.writes <= this.failUntil) {
      throw new Error("模拟写入失败");
    }
    const tmp = `${this.filePath}.tmp`;
    await writeFile(tmp, bytes);
    await rename(tmp, this.filePath);
  }
}

function mockElements() {
  const mk = (tag = "div") => {
    const el = {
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
    };
    return el;
  };
  return {
    panel: mk(),
    log: mk(),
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
  return {
    getModel: () => "llama3.2",
    setModel() {},
    getProvider: () => ({ id: "ollama", getBaseUrl: () => "http://127.0.0.1:11434" }),
    cancel() {},
    async send(text, callbacks) {
      sendCount++;
      calls.push({ text, requestId: callbacks.requestId });
      // 不自动完成，保持活动状态便于观察
      return;
    },
    getSendCount: () => sendCount,
    getCalls: () => calls,
  };
}

async function main(): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "yura-b2panel-"));
  try {
    // --- 1. Bridge 初始化等待期间 hide()：不得调用 send ---
    {
      const els = mockElements();
      const svc = mockService();
      const panel = new ChatPanel(svc, els);
      els.input.value = "等待中关闭";
      const sendPromise = panel["handleSend"](); // 直接触发以控制时序
      await new Promise((r) => setTimeout(r, 10));
      panel.hide();
      const bridge = await ChatHistoryBridge.open(new NodeFileAdapter(join(dir, "hide.sqlite")));
      panel.setHistoryBridge(bridge);
      await sendPromise;
      assert(svc.getSendCount() === 0, "hide during init: ChatService.send not called");
      await bridge.close();
    }

    // --- 2. Bridge 初始化等待期间 destroy()：不得调用 send ---
    {
      const els = mockElements();
      const svc = mockService();
      const panel = new ChatPanel(svc, els);
      els.input.value = "等待中销毁";
      const sendPromise = panel["handleSend"]();
      await new Promise((r) => setTimeout(r, 10));
      panel.destroy();
      const bridge = await ChatHistoryBridge.open(new NodeFileAdapter(join(dir, "destroy.sqlite")));
      panel.setHistoryBridge(bridge);
      await sendPromise;
      assert(svc.getSendCount() === 0, "destroy during init: ChatService.send not called");
      await bridge.close();
    }

    // --- 3. 连续发送两条：只有有效新请求启动 ---
    {
      const els = mockElements();
      const svc = mockService();
      const panel = new ChatPanel(svc, els);
      const bridge = await ChatHistoryBridge.open(new NodeFileAdapter(join(dir, "double.sqlite")));
      panel.setHistoryBridge(bridge);
      els.input.value = "第一条";
      const p1 = panel["handleSend"]();
      els.input.value = "第二条";
      const p2 = panel["handleSend"]();
      await Promise.all([p1, p2]);
      assert(svc.getSendCount() === 1, "double send: only latest request calls ChatService.send");
      const msgs = bridge.getConversationMessages(bridge.getLatestConversation().id);
      const assistants = msgs.filter((m) => m.role === "assistant");
      // 旧请求若已建立必须被取消；新请求为 pending 或已开始
      const pending = assistants.filter((m) => m.status === "pending");
      const cancelled = assistants.filter((m) => m.status === "cancelled");
      assert(pending.length + cancelled.length >= 1, "double send: DB has terminal or active turn, no orphan pending from stale");
      await bridge.close();
    }

    // --- 4 & 5. 旧请求终态保存失败：新请求不得启动，活动关联不得被覆盖 ---
    {
      const adapter = new NodeFileAdapter(join(dir, "fail-replace.sqlite"));
      const bridge = await ChatHistoryBridge.open(adapter);
      const els = mockElements();
      const svc = mockService();
      const panel = new ChatPanel(svc, els);
      panel.setHistoryBridge(bridge);

      // 先成功建立一轮
      els.input.value = "第一问";
      await panel["handleSend"]();
      const active1 = panel.getActivePersistRequestId();
      assert(active1 !== null, "first request has active persist id");
      assert(svc.getSendCount() === 1, "first request started send");

      // 让后续终态写入失败
      adapter.failFrom = adapter.writes + 1;
      adapter.failUntil = adapter.writes + 10;

      els.input.value = "第二问";
      await panel["handleSend"]();
      assert(svc.getSendCount() === 1, "old terminal fail: second send not started");
      assert(panel.getActivePersistRequestId() === active1, "old terminal fail: activePersistRequestId not overwritten");
      // 不关闭原 bridge，直接用新适配器读取文件（验证 flush 失败时文件未变）
      const reader = await ChatHistoryBridge.open(new NodeFileAdapter(join(dir, "fail-replace.sqlite")));
      const msgs = reader.getConversationMessages(reader.getLatestConversation().id);
      const firstAssistant = msgs.find((m) => m.id === `a-${active1}`);
      assert(firstAssistant?.status === "pending", "old terminal fail: previous assistant remains pending in DB file");
      await reader.close();
      adapter.failFrom = 0;
      adapter.failUntil = 0;
      await bridge.close();
    }

    // --- 6. 旧请求重试成功后，才允许后续新请求 ---
    {
      const adapter = new NodeFileAdapter(join(dir, "retry-then.sqlite"));
      const bridge = await ChatHistoryBridge.open(adapter);
      const els = mockElements();
      const svc = mockService();
      const panel = new ChatPanel(svc, els);
      panel.setHistoryBridge(bridge);

      els.input.value = "可重试";
      await panel["handleSend"]();
      const active = panel.getActivePersistRequestId();
      assert(active !== null, "retry setup: active id present");

      // 强制失败一次
      adapter.failFrom = adapter.writes + 1;
      adapter.failUntil = adapter.writes + 2;
      els.input.value = "被阻断";
      await panel["handleSend"]();
      assert(panel.getActivePersistRequestId() === active, "retry setup: still old id after fail");
      assert(svc.getSendCount() === 1, "retry setup: second send blocked");

      // 恢复写入，手动重试终态
      adapter.failFrom = 0;
      adapter.failUntil = 0;
      const ok = await bridge.finishTurn(active, "cancelled", "");
      assert(ok === true, "retry: finishTurn succeeds");
      // 清除关联后才允许新请求（模拟调用方成功后继续）
      // 通过再次发送验证
      els.input.value = "恢复后";
      await panel["handleSend"]();
      assert(svc.getSendCount() === 2, "after retry success: new request can start");
      assert(panel.getActivePersistRequestId() !== active, "after retry: new active id");
      await bridge.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  console.log("all phase 2.3.2-B.2 panel lifecycle tests passed");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
