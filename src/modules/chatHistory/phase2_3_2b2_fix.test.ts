// @ts-nocheck
// Phase 2.3.2-B.2 修复测试。真实磁盘 SQLite，不是 Windows 实机。
import { mkdtemp, rm, writeFile, mkdir, readFile, rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ChatHistoryBridge } from "./bridge";
import { HistoryAttach } from "../chat";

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
    if (this.failFrom && this.writes >= this.failFrom && this.writes <= this.failUntil) throw new Error("模拟写入失败");
    const tmp = `${this.filePath}.tmp`;
    await writeFile(tmp, bytes);
    await rename(tmp, this.filePath);
  }
}

async function main(): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "yura-b2fix-"));
  try {
    const pending = new HistoryAttach();
    assert(pending.state === "initializing", "history starts initializing");
    let resolved = false;
    void pending.ready.then(() => { resolved = true; });
    await new Promise((r) => setTimeout(r, 10));
    assert(!resolved, "initializing does not resolve before attach");

    const badParent = join(dir, "not-dir");
    await writeFile(badParent, "file");
    const unavailable = await ChatHistoryBridge.open(new NodeFileAdapter(join(badParent, "x.sqlite")));
    pending.attach(unavailable);
    await pending.ready;
    assert(pending.state === "unavailable", "failed open becomes unavailable");

    const okAttach = new HistoryAttach();
    const ok = await ChatHistoryBridge.open(new NodeFileAdapter(join(dir, "ok.sqlite")));
    okAttach.attach(ok);
    assert(okAttach.state === "available", "successful open becomes available");

    const orphanAdapter = new NodeFileAdapter(join(dir, "orphan.sqlite"), { failFrom: 4, failUntil: 4 });
    const orphan = await ChatHistoryBridge.open(orphanAdapter);
    const failed = await orphan.beginTurn({ requestId: "orphan", userText: "孤立", now: 1000 });
    assert(!failed.ok && failed.error.includes("孤立 user"), "assistant failure reports compensation");
    const conv = orphan.getLatestConversation();
    const user = orphan.getConversationMessages(conv.id).find((m) => m.id === "u-orphan");
    assert(user.status === "error", "orphan user compensated to error");
    assert(orphan.getContextMessages(conv.id).length === 0, "orphan user not in AI context");

    const finalAdapter = new NodeFileAdapter(join(dir, "final.sqlite"), { failFrom: 5, failUntil: 7 });
    const finalBridge = await ChatHistoryBridge.open(finalAdapter, { streamFlushMs: 20 });
    let warned = "";
    finalBridge.setWarningHandler((message) => { warned = message; });
    assert((await finalBridge.beginTurn({ requestId: "r1", userText: "问", now: 2000 })).ok, "turn started");
    finalBridge.noteChunk("r1", "流");
    await new Promise((r) => setTimeout(r, 40));
    assert(warned.includes("流式保存失败"), "stream failure is reported");
    let finishFailed = false;
    try { await finalBridge.finishTurn("r1", "complete", "最终"); } catch { finishFailed = true; }
    assert(finishFailed, "terminal write failure is not treated as saved");
    assert(await finalBridge.finishTurn("r1", "complete", "最终"), "terminal retry succeeds");
    assert(await finalBridge.finishTurn("r1", "error", "late") === true, "late finish is idempotent success");
    assert(finalBridge.getConversationMessages(finalBridge.getLatestConversation().id).find((m) => m.id === "a-r1")?.status === "complete", "late callback cannot overwrite saved terminal");
    assert(finalBridge.getContextMessages(finalBridge.getLatestConversation().id).map((m) => m.content).join(",") === "问,最终", "successful terminal enters context");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  console.log("all phase 2.3.2-B.2 fix tests passed");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
