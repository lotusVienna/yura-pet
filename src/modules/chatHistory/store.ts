/** 聊天历史 SQLite 数据层（Phase 2.3.1）
 * 使用真实 sql.js（SQLite）。不接入 ChatService，不改请求生命周期。
 */

import initSqlJs from "sql.js/dist/sql-asm.js";
import { MIGRATIONS, SCHEMA_VERSION } from "./schema";

export interface Conversation {
  id: string;
  title: string;
  provider: string;
  model: string;
  createdAt: number;
  updatedAt: number;
}

export interface ChatHistoryMessage {
  id: string;
  conversationId: string;
  role: "system" | "user" | "assistant";
  content: string;
  createdAt: number;
  updatedAt: number;
  status: "pending" | "complete" | "cancelled" | "error";
}

export class ChatHistoryStore {
  private db: {
    run(sql: string, params?: unknown[]): void;
    exec(sql: string): Array<{ columns: string[]; values: unknown[][] }>;
    prepare(sql: string): { bind(params?: unknown[]): boolean; step(): boolean; get(): unknown[]; free(): void };
    export(): Uint8Array;
    close(): void;
    getRowsModified(): number;
  };
  private closed = false;

  private constructor(db: ChatHistoryStore["db"]) {
    this.db = db;
    this.db.run("PRAGMA foreign_keys = ON");
    this.ensureCompatible();
    this.migrate();
  }

  private ensureCompatible(): void {
    const exists = this.db.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='schema_version'");
    if (!exists.length || !exists[0].values.length) return;
    const ver = this.db.exec("SELECT version FROM schema_version ORDER BY version DESC LIMIT 1");
    const current = ver.length && ver[0].values.length ? Number(ver[0].values[0][0]) : 0;
    if (current > SCHEMA_VERSION) {
      throw new Error(`数据库版本 ${current} 高于当前程序支持的 ${SCHEMA_VERSION}，拒绝打开且不修改数据库`);
    }
  }

  static async open(_wasmPath?: string): Promise<ChatHistoryStore> {
    const SQL = await loadSql();
    const db = new SQL.Database();
    return new ChatHistoryStore(db);
  }

  static async openFromBytes(bytes: Uint8Array, _wasmPath?: string): Promise<ChatHistoryStore> {
    const SQL = await loadSql();
    const db = new SQL.Database(bytes);
    return new ChatHistoryStore(db);
  }

  export(): Uint8Array {
    this.assertOpen();
    return this.db.export();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  isClosed(): boolean {
    return this.closed;
  }

  getSchemaVersion(): number {
    this.assertOpen();
    const rows = this.db.exec("SELECT version FROM schema_version ORDER BY version DESC LIMIT 1");
    if (!rows.length || !rows[0].values.length) return 0;
    return Number(rows[0].values[0][0]);
  }

  private migrate(): void {
    this.db.run("CREATE TABLE IF NOT EXISTS schema_version (version INTEGER PRIMARY KEY)");
    const current = this.getSchemaVersion();
    for (const m of MIGRATIONS) {
      if (m.version <= current) continue;
      this.db.run("BEGIN");
      try {
        this.db.run(m.sql);
        this.db.run("INSERT OR REPLACE INTO schema_version (version) VALUES (?)", [m.version]);
        this.db.run("COMMIT");
      } catch (err) {
        try {
          this.db.run("ROLLBACK");
        } catch {
          /* ignore */
        }
        throw new Error(`migration ${m.version} failed: ${String(err)}`);
      }
    }
  }

  createConversation(input: { id: string; title: string; provider: string; model: string; now?: number }): Conversation {
    this.assertOpen();
    const now = input.now ?? Date.now();
    this.db.run(
      "INSERT INTO conversations (id, title, provider, model, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
      [input.id, input.title, input.provider, input.model, now, now]
    );
    return { id: input.id, title: input.title, provider: input.provider, model: input.model, createdAt: now, updatedAt: now };
  }

  listConversations(): Conversation[] {
    this.assertOpen();
    const rows = this.db.exec("SELECT id, title, provider, model, created_at, updated_at FROM conversations ORDER BY updated_at DESC, id ASC");
    if (!rows.length) return [];
    return rows[0].values.map((r: unknown[]) => ({
      id: String(r[0]),
      title: String(r[1]),
      provider: String(r[2]),
      model: String(r[3]),
      createdAt: Number(r[4]),
      updatedAt: Number(r[5]),
    }));
  }

  renameConversation(id: string, title: string): boolean {
    this.assertOpen();
    this.db.run("UPDATE conversations SET title = ?, updated_at = ? WHERE id = ?", [title, Date.now(), id]);
    return this.db.getRowsModified() > 0;
  }

  deleteConversation(id: string): boolean {
    this.assertOpen();
    this.db.run("BEGIN");
    try {
      this.db.run("DELETE FROM conversations WHERE id = ?", [id]);
      const deleted = this.db.getRowsModified() > 0;
      this.db.run("COMMIT");
      return deleted;
    } catch (err) {
      try {
        this.db.run("ROLLBACK");
      } catch {
        /* ignore */
      }
      throw err;
    }
  }

  addMessage(msg: ChatHistoryMessage): void {
    this.assertOpen();
    const exists = this.db.prepare("SELECT 1 FROM conversations WHERE id = ?");
    try {
      exists.bind([msg.conversationId]);
      if (!exists.step()) {
        throw new Error(`会话不存在，拒绝写入消息: ${msg.conversationId}`);
      }
    } finally {
      exists.free();
    }
    this.db.run("BEGIN");
    try {
      this.db.run(
        "INSERT INTO messages (id, conversation_id, role, content, created_at, updated_at, status) VALUES (?, ?, ?, ?, ?, ?, ?)",
        [msg.id, msg.conversationId, msg.role, msg.content, msg.createdAt, msg.updatedAt ?? msg.createdAt, msg.status]
      );
      this.db.run("UPDATE conversations SET updated_at = ? WHERE id = ?", [msg.createdAt, msg.conversationId]);
      this.db.run("COMMIT");
    } catch (err) {
      try {
        this.db.run("ROLLBACK");
      } catch {
        /* ignore */
      }
      throw err;
    }
  }

  updateMessageStatus(id: string, status: ChatHistoryMessage["status"], content?: string): boolean {
    this.assertOpen();
    const now = Date.now();
    if (content !== undefined) {
      this.db.run("UPDATE messages SET status = ?, content = ?, updated_at = ? WHERE id = ?", [status, content, now, id]);
    } else {
      this.db.run("UPDATE messages SET status = ?, updated_at = ? WHERE id = ?", [status, now, id]);
    }
    return this.db.getRowsModified() > 0;
  }

  listMessages(conversationId: string): ChatHistoryMessage[] {
    this.assertOpen();
    const stmt = this.db.prepare(
      "SELECT id, conversation_id, role, content, created_at, updated_at, status FROM messages WHERE conversation_id = ? ORDER BY created_at ASC, id ASC"
    );
    try {
      stmt.bind([conversationId]);
      const out: ChatHistoryMessage[] = [];
      while (stmt.step()) {
        const r = stmt.get();
        out.push({
          id: String(r[0]),
          conversationId: String(r[1]),
          role: r[2] as ChatHistoryMessage["role"],
          content: String(r[3]),
          createdAt: Number(r[4]),
          updatedAt: Number(r[5] ?? r[4]),
          status: r[6] as ChatHistoryMessage["status"],
        });
      }
      return out;
    } finally {
      stmt.free();
    }
  }

  private assertOpen(): void {
    if (this.closed) throw new Error("store closed");
  }
}

let sqlPromise: Promise<{ Database: new (data?: Uint8Array) => ChatHistoryStore["db"] }> | null = null;

async function loadSql(): Promise<{ Database: new (data?: Uint8Array) => ChatHistoryStore["db"] }> {
  if (!sqlPromise) {
    sqlPromise = initSqlJs() as Promise<{ Database: new (data?: Uint8Array) => ChatHistoryStore["db"] }>;
  }
  return sqlPromise;
}

export { SCHEMA_VERSION };
