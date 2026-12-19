// @ts-nocheck
// Phase 2.3.2-B.1 Bridge 与 loadHistory 测试
import { mkdtemp, rm, writeFile, mkdir, readFile, rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { existsSync } from "node:fs";
import { ChatHistoryBridge, buildCompleteTurns } from "./bridge";
import { ChatService } from "../ai/chatService";

function assert(cond: boolean, msg: string): void {
  if (!cond) throw new Error("FAIL: " + msg);
  console.log("PASS:", msg);
}

class NodeFileAdapter {
  constructor(filePath, options = {}) {
    this.filePath = filePath;
    this.failRead = options.failRead || false;
  }
  path() { return this.filePath; }
  async ensureDir() {
    try {
      await mkdir(dirname(this.filePath), { recursive: true });
    } catch (err) {
      throw new Error(`无法创建数据库目录 ${dirname(this.filePath)}: ${String(err)}`);
    }
  }
  async read() {
    if (this.failRead) throw new Error("读取数据库失败");
    try {
      return new Uint8Array(await readFile(this.filePath));
    } catch (err) {
      if (err && err.code === "ENOENT") return null;
      throw new Error(`读取数据库失败 ${this.filePath}: ${String(err)}`);
    }
  }
  async write(bytes) {
    await this.ensureDir();
    const tmp = `${this.filePath}.tmp`;
    try {
      await writeFile(tmp, bytes);
      await rename(tmp, this.filePath);
    } catch (err) {
      await rm(tmp, { force: true, recursive: true }).catch(() => {});
      throw new Error(`写入数据库失败 ${this.filePath}: ${String(err)}`);
    }
  }
}

function msg(partial) {
  return {
    id: partial.id,
    conversationId: partial.conversationId,
    role: partial.role,
    content: partial.content,
    createdAt: partial.createdAt,
    updatedAt: partial.updatedAt ?? partial.createdAt,
    status: partial.status,
  };
}

class MockProvider {
  constructor() {
    this.id = "mock";
    this.seen = [];
    this.release = null;
  }
  async listModels() { return ["m"]; }
  async testConnection() { return true; }
  chatStream(messages, options, onChunk) {
    this.seen.push(messages);
    onChunk({ content: "ok", done: false });
    if (this.release) {
      return new Promise((resolve) => { this.release = resolve; });
    }
    onChunk({ content: "ok", done: true });
    return Promise.resolve();
  }
}

async function main(): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "yura-bridge-"));
  const dbPath = join(dir, "yura-chat.sqlite");
  try {
    const bridge = await ChatHistoryBridge.open(new NodeFileAdapter(dbPath));
    assert(bridge.isAvailable() && existsSync(dbPath), "bridge opens database");
    assert(bridge.getError() === null, "open success has no error");

    const badParent = join(dir, "not-a-dir");
    await writeFile(badParent, "file");
    const failed = await ChatHistoryBridge.open(new NodeFileAdapter(join(badParent, "yura-chat.sqlite")));
    assert(!failed.isAvailable() && String(failed.getError()).includes("无法创建数据库目录"), "open failure is isolated");
    let readRejected = false;
    try { failed.listConversations(); } catch (err) { readRejected = String(err).includes("聊天历史不可用"); }
    assert(readRejected, "unavailable bridge rejects reads");

    const readFail = await ChatHistoryBridge.open(new NodeFileAdapter(join(dir, "missing-read.sqlite"), { failRead: true }));
    assert(!readFail.isAvailable() && String(readFail.getError()).includes("读取数据库失败"), "read failure is isolated");

    const store = bridge["store"];
    await store.createSession({ id: "new", title: "较新", now: 2000 });
    await store.createSession({ id: "old", title: "较旧", now: 1000 });
    await store.addMessage(msg({ id: "u-r1", conversationId: "old", role: "user", content: "第一问", createdAt: 1100, status: "complete" }));
    await store.addMessage(msg({ id: "a-r1", conversationId: "old", role: "assistant", content: "第一答", createdAt: 1200, status: "complete" }));
    await store.addMessage(msg({ id: "u-r2", conversationId: "old", role: "user", content: "取消问", createdAt: 1300, status: "complete" }));
    await store.addMessage(msg({ id: "a-r2", conversationId: "old", role: "assistant", content: "取消答", createdAt: 1400, status: "cancelled" }));
    await store.addMessage(msg({ id: "u-other", conversationId: "new", role: "user", content: "新会话", createdAt: 2100, status: "complete" }));
    await store.addMessage(msg({ id: "a-other", conversationId: "new", role: "assistant", content: "新回复", createdAt: 2200, status: "complete" }));

    assert(bridge.listConversations().map((c) => c.id).join(",") === "new,old", "list conversations");
    assert(bridge.getLatestConversation()?.id === "new", "latest conversation");
    assert(bridge.getConversationById("old")?.title === "较旧", "get conversation by id");
    assert(bridge.getConversationById("missing") === null, "missing conversation");
    assert(bridge.getConversationMessages("old").length === 4, "raw messages");

    const context = bridge.getContextMessages("old");
    assert(context.length === 2 && context[0].content === "第一问" && context[1].content === "第一答", "only complete turn enters context");

    const samples = [
      ["cancelled", "cancelled"],
      ["error", "error"],
      ["pending", "pending"],
    ];
    for (const [status, label] of samples) {
      const turns = buildCompleteTurns([
        msg({ id: "u-x", conversationId: "c", role: "user", content: "q", createdAt: 1, status: "complete" }),
        msg({ id: "a-x", conversationId: "c", role: "assistant", content: "a", createdAt: 2, status }),
      ]);
      assert(turns.length === 0, `${label} turn excluded`);
    }
    assert(buildCompleteTurns([msg({ id: "u-only", conversationId: "c", role: "user", content: "q", createdAt: 1, status: "complete" })]).length === 0, "missing assistant excluded");
    assert(buildCompleteTurns([msg({ id: "a-only", conversationId: "c", role: "assistant", content: "a", createdAt: 1, status: "complete" })]).length === 0, "missing user excluded");
    assert(buildCompleteTurns([
      msg({ id: "u-d", conversationId: "c", role: "user", content: "q", createdAt: 1, status: "complete" }),
      msg({ id: "u-d", conversationId: "c", role: "user", content: "dup", createdAt: 2, status: "complete" }),
      msg({ id: "a-d", conversationId: "c", role: "assistant", content: "a", createdAt: 3, status: "complete" }),
    ]).length === 0, "duplicate pairing excluded");
    assert(buildCompleteTurns([
      msg({ id: "user-bad", conversationId: "c", role: "user", content: "q", createdAt: 1, status: "complete" }),
      msg({ id: "assistant-bad", conversationId: "c", role: "assistant", content: "a", createdAt: 2, status: "complete" }),
    ]).length === 0, "bad id prefix excluded");
    assert(buildCompleteTurns([
      msg({ id: "u-cross", conversationId: "c1", role: "user", content: "q", createdAt: 1, status: "complete" }),
      msg({ id: "a-cross", conversationId: "c2", role: "assistant", content: "a", createdAt: 2, status: "complete" }),
    ]).length === 0, "cross conversation excluded");
    const ordered = buildCompleteTurns([
      msg({ id: "u-b", conversationId: "c", role: "user", content: "second", createdAt: 20, status: "complete" }),
      msg({ id: "a-b", conversationId: "c", role: "assistant", content: "B", createdAt: 21, status: "complete" }),
      msg({ id: "u-a", conversationId: "c", role: "user", content: "first", createdAt: 10, status: "complete" }),
      msg({ id: "a-a", conversationId: "c", role: "assistant", content: "A", createdAt: 11, status: "complete" }),
    ]);
    assert(ordered.map((m) => m.content).join(",") === "first,A,second,B", "turns sorted by user created_at");

    const provider = new MockProvider();
    const service = new ChatService(provider, "m");
    service.loadHistory([{ role: "user", content: "旧" }, { role: "assistant", content: "答" }]);
    service.loadHistory([{ role: "user", content: "新" }, { role: "assistant", content: "新答" }]);
    assert(service.getHistory().map((m) => m.content).join(",") === "新,新答", "loadHistory replaces history");
    await service.send("现在", { requestId: "live", onChunk() {}, onDone() {}, onError() {}, onCancel() {} });
    assert(provider.seen[0].some((m) => m.content === "新") && provider.seen[0].some((m) => m.content === "现在"), "send uses loaded history");

    const long = [];
    for (let i = 0; i < 20; i++) long.push({ role: i % 2 === 0 ? "user" : "assistant", content: "x".repeat(1000) });
    service.loadHistory(long);
    await service.send("tail", { requestId: "trim", onChunk() {}, onDone() {}, onError() {}, onCancel() {} });
    const sent = provider.seen[1].filter((m) => m.role !== "system").map((m) => m.content).join("");
    assert(sent.length < 9000 && sent.includes("tail"), "context trim still applies");

    const hanging = new MockProvider();
    hanging.release = () => {};
    const busy = new ChatService(hanging, "m");
    const pending = busy.send("wait", { requestId: "busy", onChunk() {}, onDone() {}, onError() {}, onCancel() {} });
    await new Promise((r) => setTimeout(r, 10));
    let protectedLoad = false;
    try { busy.loadHistory([{ role: "user", content: "no" }]); } catch (err) { protectedLoad = String(err).includes("请求进行中"); }
    assert(protectedLoad && busy.getHistory().length === 0, "loadHistory rejected while request active");
    busy.cancel("user");
    hanging.release();
    await pending;
    assert(!busy.hasActiveRequest(), "cancel still clears active request");

    await bridge.close();
    let closedRead = false;
    try { bridge.listConversations(); } catch (err) { closedRead = String(err).includes("数据库已关闭"); }
    assert(closedRead, "closed bridge rejects reads");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  console.log("all phase 2.3.2-B.1 tests passed");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
