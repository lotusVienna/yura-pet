// @ts-nocheck
// Phase 2.3.2-B.2 自动保存测试。使用真实磁盘 SQLite，不是 Windows 实机。
import { mkdtemp, rm, writeFile, mkdir, readFile, rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ChatHistoryBridge } from "./bridge";

function assert(cond: boolean, msg: string): void {
  if (!cond) throw new Error("FAIL: " + msg);
  console.log("PASS:", msg);
}

class NodeFileAdapter {
  constructor(filePath, options = {}) {
    this.filePath = filePath;
    this.failOnWrite = options.failOnWrite ?? 0;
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
    if (this.failOnWrite && this.writes === this.failOnWrite) throw new Error("模拟写入失败");
    const tmp = `${this.filePath}.tmp`;
    await writeFile(tmp, bytes);
    await rename(tmp, this.filePath);
  }
}

async function main(): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "yura-b2-"));
  try {
    const okPath = join(dir, "ok.sqlite");
    const okAdapter = new NodeFileAdapter(okPath);
    const bridge = await ChatHistoryBridge.open(okAdapter, { streamFlushMs: 1000 });
    assert(bridge.isAvailable(), "bridge available");

    const started = await bridge.beginTurn({ requestId: "r1", userText: "你好", now: 1000 });
    assert(started.ok, "beginTurn succeeds only after both messages");
    const conv = bridge.getLatestConversation();
    const msgs = bridge.getConversationMessages(conv.id);
    assert(msgs[0].id === "u-r1" && msgs[0].status === "complete", "user complete saved first");
    assert(msgs[1].id === "a-r1" && msgs[1].status === "pending", "assistant pending saved second");
    assert(bridge.getContextMessages(conv.id).length === 0, "pending turn not in AI context");

    bridge.noteChunk("r1", "一");
    bridge.noteChunk("r1", "一二");
    const writesAfterChunks = okAdapter.writes;
    await new Promise((r) => setTimeout(r, 30));
    assert(okAdapter.writes === writesAfterChunks, "chunks do not write immediately");
    await new Promise((r) => setTimeout(r, 1100));
    assert(bridge.getConversationMessages(conv.id)[1].content === "一二", "throttled content saved");

    assert(await bridge.finishTurn("r1", "complete", "一二三"), "final complete saved immediately");
    assert(bridge.getConversationMessages(conv.id)[1].status === "complete", "assistant complete");
    assert(bridge.getContextMessages(conv.id).map((m) => m.content).join(",") === "你好,一二三", "complete turn enters context");
    assert(await bridge.finishTurn("r1", "error", "late") === true, "late finish is idempotent success");
    assert(bridge.getConversationMessages(conv.id)[1].status === "complete", "late callback does not overwrite");

    const cancelStart = await bridge.beginTurn({ requestId: "r2", userText: "停", now: 2000 });
    assert(cancelStart.ok, "second turn started");
    bridge.noteChunk("old", "nope");
    assert(await bridge.finishTurn("r2", "cancelled", "部分"), "cancel saved");
    assert(bridge.getConversationMessages(conv.id).find((m) => m.id === "a-r2").status === "cancelled", "cancel status isolated");
    assert(bridge.getContextMessages(conv.id).length === 2, "cancelled turn excluded from context");

    const errStart = await bridge.beginTurn({ requestId: "r3", userText: "错", now: 3000 });
    assert(errStart.ok && await bridge.finishTurn("r3", "error", "失败"), "error status saved");
    assert(bridge.getContextMessages(conv.id).every((m) => m.content !== "错"), "error turn excluded");

    const userFailAdapter = new NodeFileAdapter(join(dir, "user-fail.sqlite"), { failOnWrite: 2 });
    const userFail = await ChatHistoryBridge.open(userFailAdapter);
    const userFailed = await userFail.beginTurn({ requestId: "bad-user", userText: "x" });
    assert(!userFailed.ok && userFailed.error.includes("user 消息保存失败"), "user save failure blocks turn");

    const asstFailAdapter = new NodeFileAdapter(join(dir, "asst-fail.sqlite"), { failOnWrite: 4 });
    const asstFail = await ChatHistoryBridge.open(asstFailAdapter);
    const asstFailed = await asstFail.beginTurn({ requestId: "bad-asst", userText: "x" });
    assert(!asstFailed.ok && asstFailed.error.includes("assistant pending 保存失败"), "assistant save failure blocks turn");

    const badParent = join(dir, "not-dir");
    await writeFile(badParent, "file");
    const unavailable = await ChatHistoryBridge.open(new NodeFileAdapter(join(badParent, "x.sqlite")));
    assert(!unavailable.isAvailable(), "open failure does not throw");
    await bridge.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  console.log("all phase 2.3.2-B.2 tests passed");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
