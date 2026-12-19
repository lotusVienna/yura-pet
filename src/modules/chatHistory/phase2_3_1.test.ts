// @ts-nocheck
// Phase 2.3.1 聊天历史数据层测试（真实 sql.js SQLite）
import { ChatHistoryStore } from "./store";
import { SCHEMA_VERSION } from "./schema";

function assert(cond: boolean, msg: string): void {
  if (!cond) throw new Error("FAIL: " + msg);
  console.log("PASS:", msg);
}

async function main(): Promise<void> {
  const store = await ChatHistoryStore.open();
  assert(store.getSchemaVersion() === SCHEMA_VERSION, "schema version after first open");

  const c1 = store.createConversation({ id: "c1", title: "会话一", provider: "ollama", model: "qwen", now: 1000 });
  const c2 = store.createConversation({ id: "c2", title: "会话二", provider: "ollama", model: "llama", now: 2000 });
  assert(c1.id === "c1" && c2.id === "c2", "create conversations");

  let list = store.listConversations();
  assert(list[0].id === "c2" && list[1].id === "c1", "list ordered by updated_at desc");

  store.addMessage({ id: "m1", conversationId: "c1", role: "user", content: "你好", createdAt: 1100, status: "complete" });
  store.addMessage({ id: "m2", conversationId: "c1", role: "assistant", content: "你好！", createdAt: 1200, status: "complete" });
  store.addMessage({ id: "m3", conversationId: "c2", role: "user", content: "其他", createdAt: 2100, status: "complete" });

  const msgs1 = store.listMessages("c1");
  assert(msgs1.length === 2 && msgs1[0].role === "user" && msgs1[1].role === "assistant", "messages of c1");
  assert(store.listMessages("c2").length === 1, "messages of c2 isolated");

  assert(store.renameConversation("c1", "已重命名") === true, "rename");
  assert(store.listConversations().find((c) => c.id === "c1")?.title === "已重命名", "title updated");

  assert(store.deleteConversation("missing") === false, "delete missing returns false");
  assert(store.deleteConversation("c2") === true, "delete existing returns true");
  assert(store.listConversations().every((c) => c.id !== "c2"), "c2 gone");
  assert(store.listMessages("c2").length === 0, "c2 messages cascaded");

  store.addMessage({ id: "m4", conversationId: "c1", role: "assistant", content: "部分", createdAt: 1300, status: "pending" });
  assert(store.updateMessageStatus("m4", "cancelled", "部分") === true, "mark cancelled");
  assert(store.listMessages("c1").find((m) => m.id === "m4")?.status === "cancelled", "status cancelled");

  store.addMessage({ id: "m-b", conversationId: "c1", role: "user", content: "B", createdAt: 1500, status: "complete" });
  store.addMessage({ id: "m-a", conversationId: "c1", role: "user", content: "A", createdAt: 1500, status: "complete" });
  const sameTs = store.listMessages("c1").filter((m) => m.createdAt === 1500);
  assert(sameTs[0].id === "m-a" && sameTs[1].id === "m-b", "stable secondary sort by id");

  const bytes = store.export();
  store.close();
  const restored = await ChatHistoryStore.openFromBytes(bytes);
  assert(restored.getSchemaVersion() === SCHEMA_VERSION, "restored schema");
  const restoredMsgs = restored.listMessages("c1");
  assert(restoredMsgs.length === 5, "restored messages");
  assert(restoredMsgs[0].content === "你好", "order preserved");

  const again = await ChatHistoryStore.openFromBytes(restored.export());
  assert(again.getSchemaVersion() === SCHEMA_VERSION, "migrate idempotent");

  again.close();
  let threw = false;
  try {
    again.listConversations();
  } catch {
    threw = true;
  }
  assert(threw, "closed store rejects");

  const SQL = (await import("sql.js/dist/sql-asm.js")).default;
  const sql = await SQL();
  const futureDb = new sql.Database(restored.export());
  futureDb.run("INSERT OR REPLACE INTO schema_version (version) VALUES (99)");
  const futureExport = futureDb.export();
  futureDb.close();
  let rejected = false;
  try {
    await ChatHistoryStore.openFromBytes(futureExport);
  } catch (err) {
    rejected = String(err).includes("高于当前程序支持");
  }
  assert(rejected, "future schema rejected");
  const check = new sql.Database(futureExport);
  const ver = check.exec("SELECT version FROM schema_version ORDER BY version DESC LIMIT 1");
  assert(Number(ver[0].values[0][0]) === 99, "future db version unchanged");
  const tables = check.exec("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name");
  const names = tables[0].values.map((r) => String(r[0]));
  assert(names.includes("conversations") && names.includes("messages"), "future db tables unchanged");
  check.close();

  restored.close();
  console.log("all phase 2.3.1 tests passed");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
