/** 聊天历史磁盘持久化（Phase 2.3.2-A）
 * 应用内通过 Tauri 命令读写应用数据目录中的 yura-chat.sqlite。
 */

import { ChatHistoryStore, type ChatHistoryMessage, type Conversation } from "./store";

export const CHAT_DB_FILENAME = "yura-chat.sqlite";

export interface DbFileAdapter {
  path(): string;
  ensureDir(): Promise<void>;
  read(): Promise<Uint8Array | null>;
  write(bytes: Uint8Array): Promise<void>;
}

/** Tauri 适配器：路径来自 app.path().app_data_dir()，不依赖工作目录。 */
export class TauriFileAdapter implements DbFileAdapter {
  private resolvedPath = "";

  path(): string {
    return this.resolvedPath || CHAT_DB_FILENAME;
  }

  async ensureDir(): Promise<void> {
    const { invoke } = await import("@tauri-apps/api/core");
    this.resolvedPath = await invoke<string>("chat_db_path");
  }

  async read(): Promise<Uint8Array | null> {
    const { invoke } = await import("@tauri-apps/api/core");
    const bytes = await invoke<number[] | null>("chat_db_read");
    if (!bytes) return null;
    return new Uint8Array(bytes);
  }

  async write(bytes: Uint8Array): Promise<void> {
    const { invoke } = await import("@tauri-apps/api/core");
    await invoke("chat_db_write", { bytes: Array.from(bytes) });
  }
}

export class PersistentChatStore {
  readonly filePath: string;
  private queue: Array<{ resolve: () => void; reject: (err: unknown) => void }> = [];
  private draining = false;
  private closing = false;
  private closed = false;
  private closeFailed = false;
  private closeError: unknown = null;
  private closePromise: Promise<void> | null = null;
  private idleWaiters: Array<() => void> = [];

  private constructor(
    readonly store: ChatHistoryStore,
    private adapter: DbFileAdapter
  ) {
    this.filePath = adapter.path();
  }

  static async open(adapter: DbFileAdapter): Promise<PersistentChatStore> {
    await adapter.ensureDir();
    const existing = await adapter.read();
    const store = existing && existing.length ? await ChatHistoryStore.openFromBytes(existing) : await ChatHistoryStore.open();
    const persistent = new PersistentChatStore(store, adapter);
    await persistent.flush();
    return persistent;
  }

  isClosing(): boolean {
    return this.closing;
  }

  hasCloseFailed(): boolean {
    return this.closeFailed;
  }

  /** 串行写入。写入时才导出快照，避免旧快照覆盖新快照。 */
  async flush(): Promise<void> {
    return this.enqueueFlush(false);
  }

  private enqueueFlush(internal: boolean): Promise<void> {
    if (!internal && (this.closing || this.closed || this.closeFailed)) {
      throw new Error("数据库正在关闭或已关闭，拒绝写入");
    }
    if (this.closed || this.store.isClosed()) {
      throw new Error("数据库已关闭，拒绝写入");
    }
    return new Promise((resolve, reject) => {
      this.queue.push({ resolve, reject });
      void this.drain();
    });
  }

  private async drain(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.queue.length) {
        const batch = this.queue.splice(0);
        try {
          if (this.store.isClosed()) throw new Error("数据库已关闭");
          const bytes = this.store.export();
          await this.adapter.write(bytes);
          for (const item of batch) item.resolve();
        } catch (err) {
          if (this.closing) this.closeError = err;
          for (const item of batch) item.reject(err);
        }
      }
    } finally {
      this.draining = false;
      if (this.queue.length) {
        void this.drain();
      } else {
        const waiters = this.idleWaiters.splice(0);
        for (const waiter of waiters) waiter();
      }
    }
  }

  private waitIdle(): Promise<void> {
    if (!this.draining && this.queue.length === 0) return Promise.resolve();
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }

  private assertWritable(): void {
    if (this.closing || this.closed || this.closeFailed) {
      throw new Error("数据库正在关闭或已关闭，拒绝写入");
    }
  }

  async createSession(input: { id: string; title: string; provider?: string; model?: string; now?: number }): Promise<Conversation> {
    this.assertWritable();
    const created = this.store.createConversation({
      id: input.id,
      title: input.title,
      provider: input.provider ?? "ollama",
      model: input.model ?? "",
      now: input.now,
    });
    await this.flush();
    return created;
  }

  async addMessage(msg: ChatHistoryMessage): Promise<void> {
    this.assertWritable();
    this.store.addMessage(msg);
    await this.flush();
  }

  async updateMessage(id: string, status: ChatHistoryMessage["status"], content?: string): Promise<boolean> {
    this.assertWritable();
    const ok = this.store.updateMessageStatus(id, status, content);
    await this.flush();
    return ok;
  }

  listMessages(sessionId: string): ChatHistoryMessage[] {
    return this.store.listMessages(sessionId);
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closing = true;
    this.closePromise = (async () => {
      try {
        await this.enqueueFlush(true);
        await this.waitIdle();
      } catch (err) {
        this.closeError = err;
      }
      if (this.closeError) {
        this.closeFailed = true;
        throw this.closeError;
      }
      if (!this.store.isClosed()) this.store.close();
      this.closed = true;
    })();
    return this.closePromise;
  }
}

