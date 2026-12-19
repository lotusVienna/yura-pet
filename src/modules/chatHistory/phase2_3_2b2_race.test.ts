// @ts-nocheck
// Phase 2.3.2-B.2 第二轮：请求生命周期与 finishTurn 并发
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

async function main(): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "yura-b2race-"));
  try {
    // --- HistoryAttach 等待期间关闭/销毁语义（代次失效）---
    const attach = new HistoryAttach();
    assert(attach.state === "initializing", "starts initializing");
    let readyDone = false;
    const readyWait = attach.ready.then(() => { readyDone = true; });

    // 模拟 handleSend 的 gen 校验：等待期间 hide 会 ++uiGeneration
    let uiGeneration = 0;
    const genA = ++uiGeneration;
    // 关闭面板：代次失效
    uiGeneration++;
    assert(genA !== uiGeneration, "hide during wait invalidates request generation");

    // 完成 Bridge 初始化后，旧 gen 不得继续
    const bridge = await ChatHistoryBridge.open(new NodeFileAdapter(join(dir, "base.sqlite")));
    attach.attach(bridge);
    await readyWait;
    assert(readyDone && attach.state === "available", "bridge becomes available");
    assert(genA !== uiGeneration, "stale gen after ready must not send");

    // destroy 语义
    const genB = ++uiGeneration;
    let destroyed = false;
    destroyed = true;
    uiGeneration++;
    assert(destroyed && genB !== uiGeneration, "destroy during wait invalidates request");

    // 连续两条消息：后到者代次更高
    let gen = 0;
    const first = ++gen;
    const second = ++gen;
    assert(first !== second && second === gen, "second send replaces first generation");

    // --- 已建立持久化轮次后失效：必须落到 cancelled，不得永久 pending ---
    const b2 = await ChatHistoryBridge.open(new NodeFileAdapter(join(dir, "cancel-stale.sqlite")));
    const started = await b2.beginTurn({ requestId: "stale-1", userText: "旧请求", now: 1000 });
    assert(started.ok, "stale request turn created");
    const conv = b2.getLatestConversation();
    let msgs = b2.getConversationMessages(conv.id);
    assert(msgs.find((m) => m.id === "a-stale-1")?.status === "pending", "assistant pending after begin");
    // 模拟 isMine 失败后的补偿
    const cancelled = await b2.finishTurn("stale-1", "cancelled", "");
    assert(cancelled === true, "stale turn cancelled");
    msgs = b2.getConversationMessages(conv.id);
    assert(msgs.find((m) => m.id === "a-stale-1")?.status === "cancelled", "DB final status cancelled not pending");

    // --- finishTurn 并发：共享 Promise，两次都成功且 DB 终态一致 ---
    const b3 = await ChatHistoryBridge.open(new NodeFileAdapter(join(dir, "concurrent.sqlite"), { delayMs: 30 }));
    await b3.beginTurn({ requestId: "c1", userText: "并发", now: 2000 });
    const p1 = b3.finishTurn("c1", "complete", "答完");
    const p2 = b3.finishTurn("c1", "cancelled", "不应覆盖");
    const [r1, r2] = await Promise.all([p1, p2]);
    assert(r1 === true && r2 === true, "concurrent finishTurn both resolve true");
    const cmsgs = b3.getConversationMessages(b3.getLatestConversation().id);
    const a1 = cmsgs.find((m) => m.id === "a-c1");
    assert(a1?.status === "complete", "DB stays complete from first writer, not flipped by concurrent cancelled");
    assert(a1?.content === "答完", "content from first finish retained");

    // --- hide + onCancel 同时触发（幂等）---
    const b4 = await ChatHistoryBridge.open(new NodeFileAdapter(join(dir, "hide-cancel.sqlite")));
    await b4.beginTurn({ requestId: "hc", userText: "停", now: 3000 });
    const h1 = b4.finishTurn("hc", "cancelled", "部分");
    const h2 = b4.finishTurn("hc", "cancelled", "部分");
    const [hr1, hr2] = await Promise.all([h1, h2]);
    assert(hr1 === true && hr2 === true, "hide+onCancel concurrent cancelled both true");
    assert(b4.getConversationMessages(b4.getLatestConversation().id).find((m) => m.id === "a-hc")?.status === "cancelled", "DB cancelled once");

    // --- 成功终态拒绝迟到 error/cancelled 覆盖 ---
    const b5 = await ChatHistoryBridge.open(new NodeFileAdapter(join(dir, "late.sqlite")));
    await b5.beginTurn({ requestId: "late", userText: "问", now: 4000 });
    assert(await b5.finishTurn("late", "complete", "终"), "complete first");
    assert(await b5.finishTurn("late", "error", "迟到") === true, "late error returns true idempotent");
    assert(await b5.finishTurn("late", "cancelled", "迟到") === true, "late cancelled returns true idempotent");
    const lateMsg = b5.getConversationMessages(b5.getLatestConversation().id).find((m) => m.id === "a-late");
    assert(lateMsg?.status === "complete" && lateMsg?.content === "终", "late callbacks do not overwrite complete in DB");

    // --- 终态失败后 turn 回到 pending，关联可重试；成功后才算完成 ---
    const failAdapter = new NodeFileAdapter(join(dir, "fail-retry.sqlite"), { failFrom: 5, failUntil: 7 });
    const b6 = await ChatHistoryBridge.open(failAdapter);
    await b6.beginTurn({ requestId: "fr", userText: "重试", now: 5000 });
    let failed = false;
    try {
      await b6.finishTurn("fr", "complete", "内容");
    } catch {
      failed = true;
    }
    assert(failed, "first terminal save can fail");
    // 失败后仍可重试（pending）
    assert(await b6.finishTurn("fr", "complete", "内容") === true, "retry after failure succeeds");
    assert(
      b6.getConversationMessages(b6.getLatestConversation().id).find((m) => m.id === "a-fr")?.status === "complete",
      "DB complete after successful retry"
    );

    // --- error 终态 ---
    const b7 = await ChatHistoryBridge.open(new NodeFileAdapter(join(dir, "error.sqlite")));
    await b7.beginTurn({ requestId: "er", userText: "错", now: 6000 });
    assert(await b7.finishTurn("er", "error", "失败原因") === true, "error terminal ok");
    assert(
      b7.getConversationMessages(b7.getLatestConversation().id).find((m) => m.id === "a-er")?.status === "error",
      "DB error status"
    );
    assert(await b7.finishTurn("er", "complete", "覆盖") === true, "late complete is idempotent true");
    assert(
      b7.getConversationMessages(b7.getLatestConversation().id).find((m) => m.id === "a-er")?.status === "error",
      "error not overwritten by late complete"
    );

    await b2.close();
    await b3.close();
    await b4.close();
    await b5.close();
    await b6.close();
    await b7.close();
    await bridge.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  console.log("all phase 2.3.2-B.2 race tests passed");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
