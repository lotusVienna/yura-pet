// @ts-nocheck
// Phase 2.3.2-A 真实磁盘持久化测试
import { mkdtemp, rm, writeFile, mkdir, readFile, rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { existsSync } from "node:fs";
import { PersistentChatStore, CHAT_DB_FILENAME } from "./persistence";
import { SCHEMA_VERSION } from "./schema";

function assert(cond: boolean, msg: string): void {
  if (!cond) throw new Error("FAIL: " + msg);
  console.log("PASS:", msg);
}

class NodeFileAdapter {
  constructor(filePath, options = {}) {
    this.filePath = filePath;
    this.replaceImpl = options.replaceImpl || rename;
  }
  path() {
    return this.filePath;
  }
  async ensureDir() {
    try {
      await mkdir(dirname(this.filePath), { recursive: true });
    } catch (err) {
      throw new Error(`无法创建数据库目录 ${dirname(this.filePath)}: ${String(err)}`);
    }
  }
  async read() {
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
      await this.replaceImpl(tmp, this.filePath);
    } catch (err) {
      await rm(tmp, { force: true, recursive: true }).catch(() => {});
      throw new Error(`写入数据库失败 ${this.filePath}: ${String(err)}`);
    }
  }
}

async function main(): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "yura-chatdb-"));
  const dbPath = join(dir, CHAT_DB_FILENAME);
  try {
    assert(!existsSync(dbPath), "db file absent before first open");
    const store = await PersistentChatStore.open(new NodeFileAdapter(dbPath));
    assert(existsSync(dbPath), "first open creates db file");
    assert(store.store.getSchemaVersion() === SCHEMA_VERSION, "schema initialized");

    await store.createSession({ id: "s1", title: "会话一", now: 1000 });
    await store.addMessage({
      id: "m1",
      conversationId: "s1",
      role: "user",
      content: "你好",
      createdAt: 1100,
      updatedAt: 1100,
      status: "complete",
    });
    await store.addMessage({
      id: "m2",
      conversationId: "s1",
      role: "assistant",
      content: "部分",
      createdAt: 1200,
      updatedAt: 1200,
      status: "pending",
    });
    assert(store.listMessages("s1").length === 2, "query by session id");

    const updated = await store.updateMessage("m2", "cancelled", "部分已停止");
    assert(updated === true, "update message");
    const msgs = store.listMessages("s1");
    assert(msgs[1].status === "cancelled" && msgs[1].content === "部分已停止", "status and content updated");

    await store.close();

    const reopened = await PersistentChatStore.open(new NodeFileAdapter(dbPath));
    assert(reopened.listMessages("s1").length === 2, "reopen keeps data");
    assert(reopened.store.getSchemaVersion() === SCHEMA_VERSION, "reopen does not rebuild schema");
    assert(reopened.listMessages("s1")[0].content === "你好", "content survives restart");

    let fkFailed = false;
    try {
      await reopened.addMessage({
        id: "bad",
        conversationId: "missing-session",
        role: "user",
        content: "x",
        createdAt: 2000,
        updatedAt: 2000,
        status: "complete",
      });
    } catch (err) {
      fkFailed = String(err).includes("会话不存在");
    }
    assert(fkFailed, "missing session_id rejected");
    await reopened.close();

    const badParent = join(dir, "not-a-dir");
    await writeFile(badParent, "file");
    let initFailed = false;
    let initMsg = "";
    try {
      await PersistentChatStore.open(new NodeFileAdapter(join(badParent, CHAT_DB_FILENAME)));
    } catch (err) {
      initFailed = true;
      initMsg = String(err);
    }
    assert(initFailed && initMsg.includes("无法创建数据库目录"), "init failure is reported");

    // 连续多次写入后重新打开，内容正确
    const multi = join(dir, "multi.sqlite");
    const multiStore = await PersistentChatStore.open(new NodeFileAdapter(multi));
    await multiStore.createSession({ id: "m", title: "多次", now: 1 });
    await multiStore.addMessage({ id: "a", conversationId: "m", role: "user", content: "1", createdAt: 1, updatedAt: 1, status: "complete" });
    await multiStore.addMessage({ id: "b", conversationId: "m", role: "user", content: "2", createdAt: 2, updatedAt: 2, status: "complete" });
    await multiStore.addMessage({ id: "c", conversationId: "m", role: "user", content: "3", createdAt: 3, updatedAt: 3, status: "complete" });
    await multiStore.close();
    const multiAgain = await PersistentChatStore.open(new NodeFileAdapter(multi));
    assert(multiAgain.listMessages("m").map((x) => x.content).join(",") === "1,2,3", "multiple writes survive reopen");
    await multiAgain.close();

    // 临时文件写入失败时保留原数据库
    const keep = join(dir, "keep.sqlite");
    await writeFile(keep, "ORIGINAL");
    const blockedTmp = `${keep}.tmp`;
    await mkdir(blockedTmp);
    let writeFailed = false;
    try {
      await new NodeFileAdapter(keep).write(new TextEncoder().encode("NEW"));
    } catch (err) {
      writeFailed = String(err).includes("写入数据库失败");
    }
    const kept = await readFile(keep, "utf8");
    assert(writeFailed && kept === "ORIGINAL", "failed temp write keeps original");
    await rm(blockedTmp, { recursive: true, force: true });

    // 替换失败时原数据库保持完整：故障注入，不修改原文件，不依赖目录重命名
    const lockedDb = join(dir, "locked.sqlite");
    await writeFile(lockedDb, "SAFE");
    const lockedTmp = `${lockedDb}.tmp`;
    const failingAdapter = new NodeFileAdapter(lockedDb, {
      replaceImpl: async () => {
        throw new Error("模拟替换失败");
      },
    });
    let replaceFailed = false;
    try {
      await failingAdapter.write(new TextEncoder().encode("NEW"));
    } catch (err) {
      replaceFailed = String(err).includes("写入数据库失败") && String(err).includes("模拟替换失败");
    }
    const safe = await readFile(lockedDb, "utf8");
    assert(replaceFailed && safe === "SAFE" && !existsSync(lockedTmp), "failed replace keeps original and cleans temp");

    // 并发 flush 串行化：写入不重叠，最终内容是最新状态
    const seqPath = join(dir, "seq.sqlite");
    const events = [];
    const seqAdapter = new NodeFileAdapter(seqPath);
    const realWrite = seqAdapter.write.bind(seqAdapter);
    let active = 0;
    seqAdapter.write = async (bytes) => {
      active += 1;
      events.push(`start:${active}`);
      assert(active === 1, "only one write active");
      await new Promise((r) => setTimeout(r, 20));
      events.push("end");
      active -= 1;
      await realWrite(bytes);
    };
    const seqStore = await PersistentChatStore.open(seqAdapter);
    await seqStore.createSession({ id: "s", title: "并发", now: 1 });
    const p1 = seqStore.flush();
    await new Promise((r) => setTimeout(r, 5));
    await seqStore.addMessage({ id: "n1", conversationId: "s", role: "user", content: "new", createdAt: 2, updatedAt: 2, status: "complete" });
    const p2 = seqStore.flush();
    await Promise.all([p1, p2]);
    assert(events.filter((e) => e.startsWith("start")).length >= 2, "multiple serialized writes");
    assert(events.join(",").includes("start:1,end,start:1,end") || events.filter((e) => e === "end").length >= 2, "writes do not overlap");
    const seqAgain = await PersistentChatStore.open(new NodeFileAdapter(seqPath));
    assert(seqAgain.listMessages("s").some((m) => m.content === "new"), "final content is latest");
    await seqAgain.close();
    await seqStore.close();

    // 一次写入失败后，后续 flush 可以恢复
    const failPath = join(dir, "fail.sqlite");
    const failAdapter = new NodeFileAdapter(failPath);
    const failReal = failAdapter.write.bind(failAdapter);
    let failNext = false;
    failAdapter.write = async (bytes) => {
      if (failNext) {
        failNext = false;
        throw new Error("写入数据库失败");
      }
      await failReal(bytes);
    };
    const failStore = await PersistentChatStore.open(failAdapter);
    await failStore.createSession({ id: "f", title: "失败恢复", now: 1 });
    failNext = true;
    let failed = false;
    try {
      await failStore.flush();
    } catch (err) {
      failed = String(err).includes("写入数据库失败");
    }
    assert(failed, "flush failure returned to caller");
    await failStore.addMessage({ id: "ok", conversationId: "f", role: "user", content: "recovered", createdAt: 3, updatedAt: 3, status: "complete" });
    const recovered = await PersistentChatStore.open(new NodeFileAdapter(failPath));
    assert(recovered.listMessages("f").some((m) => m.content === "recovered"), "later flush recovers");
    await recovered.close();
    await failStore.close();

    // close 等待已提交写入完成，期间不提前关闭
    const closePath = join(dir, "close.sqlite");
    const closeAdapter = new NodeFileAdapter(closePath);
    const closeReal = closeAdapter.write.bind(closeAdapter);
    let writeFinished = false;
    closeAdapter.write = async (bytes) => {
      await new Promise((r) => setTimeout(r, 30));
      writeFinished = true;
      await closeReal(bytes);
    };
    const closeStore = await PersistentChatStore.open(closeAdapter);
    writeFinished = false;
    let closeResolved = false;
    const pending = closeStore.flush();
    const closing = closeStore.close().then(() => {
      closeResolved = true;
    });
    await new Promise((r) => setTimeout(r, 5));
    assert(!closeStore.store.isClosed() && !closeResolved, "close does not finish while write is running");
    await pending;
    await closing;
    assert(writeFinished && closeStore.store.isClosed() && closeResolved, "close waits for committed write");

    // A: 关闭期间拒绝新写入
    const aPath = join(dir, "a.sqlite");
    const aAdapter = new NodeFileAdapter(aPath);
    const aReal = aAdapter.write.bind(aAdapter);
    aAdapter.write = async (bytes) => {
      await new Promise((r) => setTimeout(r, 25));
      await aReal(bytes);
    };
    const aStore = await PersistentChatStore.open(aAdapter);
    const aPending = aStore.flush();
    const aClose = aStore.close();
    let aRejected = false;
    try {
      await aStore.flush();
    } catch (err) {
      aRejected = String(err).includes("拒绝写入");
    }
    assert(aRejected && aStore.isClosing() && !aStore.store.isClosed(), "flush rejected while closing");
    await aPending.catch(() => {});
    await aClose;
    let aAfter = false;
    try {
      await aStore.flush();
    } catch (err) {
      aAfter = String(err).includes("拒绝写入");
    }
    assert(aAfter && aStore.store.isClosed(), "flush rejected after close");

    // B: close 等待全部已接受写入后才关闭
    const bPath = join(dir, "b.sqlite");
    const bEvents = [];
    const bAdapter = new NodeFileAdapter(bPath);
    const bReal = bAdapter.write.bind(bAdapter);
    bAdapter.write = async (bytes) => {
      bEvents.push("start");
      await new Promise((r) => setTimeout(r, 15));
      bEvents.push("end");
      await bReal(bytes);
    };
    const bStore = await PersistentChatStore.open(bAdapter);
    bEvents.length = 0;
    const b1 = bStore.flush();
    const b2 = bStore.flush();
    const bClose = bStore.close();
    await new Promise((r) => setTimeout(r, 5));
    assert(!bStore.store.isClosed(), "not closed before accepted writes finish");
    await Promise.all([b1, b2, bClose]);
    assert(bStore.store.isClosed(), "closed after accepted writes");
    assert(bEvents[0] === "start" && bEvents.includes("end"), "accepted writes actually ran");

    // C: 并发多次 close 只关闭一次
    const cPath = join(dir, "c.sqlite");
    const cStore = await PersistentChatStore.open(new NodeFileAdapter(cPath));
    let closeCount = 0;
    const origClose = cStore.store.close.bind(cStore.store);
    cStore.store.close = () => {
      closeCount += 1;
      origClose();
    };
    const c1 = cStore.close();
    const c2 = cStore.close();
    assert(c1 === c2, "repeated close returns same promise");
    await c1;
    await c2;
    assert(closeCount === 1 && cStore.store.isClosed(), "store closed once");

    // D: 关闭过程写入失败必须报告，不能宣称成功
    const dPath = join(dir, "d.sqlite");
    const dAdapter = new NodeFileAdapter(dPath);
    const dReal = dAdapter.write.bind(dAdapter);
    let dFail = false;
    dAdapter.write = async (bytes) => {
      if (dFail) throw new Error("写入数据库失败");
      await dReal(bytes);
    };
    const dStore = await PersistentChatStore.open(dAdapter);
    dFail = true;
    let dFailed = false;
    try {
      await dStore.close();
    } catch (err) {
      dFailed = String(err).includes("写入数据库失败");
    }
    assert(dFailed && dStore.hasCloseFailed() && !dStore.store.isClosed(), "close reports write failure and does not claim success");

    // E: 关闭后拒绝业务写入，且不修改内存数据
    const ePath = join(dir, "e.sqlite");
    const eAdapter = new NodeFileAdapter(ePath);
    const eReal = eAdapter.write.bind(eAdapter);
    eAdapter.write = async (bytes) => {
      await new Promise((r) => setTimeout(r, 30));
      await eReal(bytes);
    };
    const eStore = await PersistentChatStore.open(eAdapter);
    await eStore.createSession({ id: "e1", title: "原会话", now: 1 });
    await eStore.addMessage({ id: "em", conversationId: "e1", role: "user", content: "原始", createdAt: 2, updatedAt: 2, status: "complete" });
    const beforeSessions = eStore.store.listConversations().map((c) => c.id).join(",");
    const beforeMsg = eStore.listMessages("e1")[0];
    const eClose = eStore.close();
    let eCreate = false;
    let eAdd = false;
    let eUpdate = false;
    try { await eStore.createSession({ id: "e2", title: "新会话" }); } catch (err) { eCreate = String(err).includes("拒绝写入"); }
    try { await eStore.addMessage({ id: "em2", conversationId: "e1", role: "user", content: "新消息", createdAt: 3, updatedAt: 3, status: "complete" }); } catch (err) { eAdd = String(err).includes("拒绝写入"); }
    try { await eStore.updateMessage("em", "error", "被改"); } catch (err) { eUpdate = String(err).includes("拒绝写入"); }
    const midSessions = eStore.store.listConversations().map((c) => c.id).join(",");
    const midMsg = eStore.listMessages("e1")[0];
    assert(eCreate && midSessions === beforeSessions && !midSessions.includes("e2"), "createSession rejected and no new session");
    assert(eAdd && eStore.listMessages("e1").length === 1, "addMessage rejected and no new message");
    assert(eUpdate && midMsg.content === beforeMsg.content && midMsg.status === beforeMsg.status, "updateMessage rejected and content unchanged");
    await eClose;
    let eAfter = 0;
    for (const run of [
      () => eStore.createSession({ id: "e3", title: "后" }),
      () => eStore.addMessage({ id: "em3", conversationId: "e1", role: "user", content: "后", createdAt: 4, updatedAt: 4, status: "complete" }),
      () => eStore.updateMessage("em", "cancelled", "后"),
    ]) {
      try { await run(); } catch (err) { if (String(err).includes("拒绝写入")) eAfter += 1; }
    }
    assert(eAfter === 3, "all three writes rejected after close");
    const eAgain = await PersistentChatStore.open(new NodeFileAdapter(ePath));
    assert(eAgain.store.listConversations().map((c) => c.id).join(",") === "e1", "reopened sessions unchanged");
    const saved = eAgain.listMessages("e1")[0];
    assert(saved.content === "原始" && saved.status === "complete", "reopened message unchanged");
    await eAgain.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  console.log("all phase 2.3.2-A tests passed");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
