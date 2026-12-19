/** 聊天历史桥接层（Phase 2.3.2-B.1 / B.3.2）
 * 负责读取、会话选择、完整轮次过滤，以及 B.3.2 的会话创建 / 重命名 / 删除。
 * 不修改冻结的 PersistentChatStore / ChatHistoryStore。
 *
 * B.3.2 回滚设计：
 * 1. 所有写库操作经 exclusive() 串行，保证“内存修改 → flush → 失败补偿”之间
 *    不会插入其他 flush（否则其他写入的 flush 会把未确认的删除/重命名一并落盘）。
 * 2. 失败时只做“针对该会话的精确逆操作”，不整库覆盖，因此不会回滚其他已成功的消息。
 * 3. 若逆操作本身失败，桥接层进入 inconsistent 状态：拒绝所有后续写入，
 *    并且 close() 不再 flush，使磁盘上保留的仍是原始会话数据。
 */

import type { AIMessage } from "../ai/types";
import { PersistentChatStore, type DbFileAdapter } from "./persistence";
import type { ChatHistoryMessage, Conversation } from "./store";

interface TurnState {
  requestId: string;
  conversationId: string;
  assistantId: string;
  state: "pending" | "finalizing" | "complete" | "cancelled" | "error";
  content: string;
  timer: ReturnType<typeof setTimeout> | null;
  lastWriteAt: number;
  streamError: string | null;
  finishPromise: Promise<boolean> | null;
}

const MAX_TITLE_LENGTH = 60;

interface RawDb {
  run(sql: string, params?: unknown[]): void;
}

export class HistoryUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HistoryUnavailableError";
  }
}

export class ChatHistoryBridge {
  private lastError: unknown = null;
  private streamError: string | null = null;
  private conversationId: string | null = null;
  /** 显式设置过活动会话后，空活动不得再偷偷回退到最新会话。 */
  private activeExplicit = false;
  private turns = new Map<string, TurnState>();
  private streamFlushMs = 1000;
  private warningHandler: ((message: string) => void) | null = null;
  /** 写库互斥链：所有 store 写操作（含 flush）依次执行。 */
  private mutationTail: Promise<void> = Promise.resolve();
  /** 回滚失败后内存与磁盘可能不一致：拒绝写入且不再 flush。 */
  private inconsistent: string | null = null;

  private constructor(private store: PersistentChatStore | null, error: unknown) {
    this.lastError = error;
  }

  static async open(adapter: DbFileAdapter, options?: { streamFlushMs?: number }): Promise<ChatHistoryBridge> {
    try {
      const store = await PersistentChatStore.open(adapter);
      const bridge = new ChatHistoryBridge(store, null);
      if (options?.streamFlushMs) bridge.streamFlushMs = options.streamFlushMs;
      return bridge;
    } catch (err) {
      return new ChatHistoryBridge(null, err);
    }
  }

  isAvailable(): boolean {
    return this.inconsistent === null && this.store !== null && !this.store.store.isClosed() && !this.store.isClosing() && !this.store.hasCloseFailed();
  }

  getError(): unknown {
    return this.lastError;
  }

  getStreamError(): string | null {
    return this.streamError;
  }

  setWarningHandler(handler: ((message: string) => void) | null): void {
    this.warningHandler = handler;
  }

  listConversations(): Conversation[] {
    return this.readStore().listConversations();
  }

  getConversationById(id: string): Conversation | null {
    return this.listConversations().find((item) => item.id === id) ?? null;
  }

  getLatestConversation(): Conversation | null {
    return this.listConversations()[0] ?? null;
  }

  getConversationMessages(conversationId: string): ChatHistoryMessage[] {
    return this.readStore().listMessages(conversationId);
  }

  /** 供后续 UI 使用的原始历史，不做上下文过滤。 */
  getRawHistory(conversationId: string): ChatHistoryMessage[] {
    return this.getConversationMessages(conversationId);
  }

  /** 只返回可进入 AI 上下文的完整完成轮次。 */
  getContextMessages(conversationId: string): AIMessage[] {
    return buildCompleteTurns(this.getConversationMessages(conversationId));
  }

  getActiveConversationId(): string | null {
    return this.conversationId;
  }

  /** 显式设置活动会话。不存在的 id 拒绝，不回退。null 表示空状态。 */
  setActiveConversation(id: string | null): boolean {
    if (id === null) {
      this.conversationId = null;
      this.activeExplicit = true;
      return true;
    }
    if (!this.getConversationById(id)) return false;
    this.conversationId = id;
    this.activeExplicit = true;
    return true;
  }

  getTurnConversationId(requestId: string): string | null {
    return this.turns.get(requestId)?.conversationId ?? null;
  }

  async createConversation(input: { id: string; title?: string; provider?: string; model?: string; now?: number }): Promise<{ ok: boolean; id?: string; error?: string }> {
    try {
      const id = input.id;
      if (!id) return { ok: false, error: "会话 id 无效或已存在" };
      return await this.exclusive(async () => {
        if (this.getConversationById(id)) return { ok: false, error: "会话 id 无效或已存在" };
        const ps = this.writeStore();
        try {
          await ps.createSession({
            id,
            title: input.title ?? "新会话",
            provider: input.provider ?? "ollama",
            model: input.model ?? "",
            now: input.now,
          });
          return { ok: true, id };
        } catch (err) {
          // flush 失败时内存里已有这个新会话，磁盘没有：撤销它，避免之后被意外提交
          const undone = this.undoCreate(ps, id);
          return {
            ok: false,
            error: undone ? `创建会话失败，已撤销: ${String(err)}` : `创建会话失败，且撤销失败: ${String(err)}`,
          };
        }
      });
    } catch (err) {
      return { ok: false, error: String(err) };
    }
  }

  /** 重命名会话。flush 失败时恢复名称与 updatedAt，且不会被后续 flush 意外提交。 */
  async renameConversation(id: string, title: string): Promise<{ ok: boolean; error?: string }> {
    const next = typeof title === "string" ? title.trim() : "";
    if (!next) return { ok: false, error: "会话名称不能为空" };
    if (next.length > MAX_TITLE_LENGTH) return { ok: false, error: `会话名称不能超过 ${MAX_TITLE_LENGTH} 个字符` };
    try {
      return await this.exclusive(async () => {
        const ps = this.writeStore();
        const before = this.getConversationById(id);
        if (!before) return { ok: false, error: "会话不存在" };
        if (before.title === next) return { ok: true };
        let changed = false;
        try {
          changed = ps.store.renameConversation(id, next);
          if (!changed) return { ok: false, error: "会话不存在" };
          await ps.flush();
          return { ok: true };
        } catch (err) {
          if (changed) {
            try {
              this.rawRun(ps, "UPDATE conversations SET title = ?, updated_at = ? WHERE id = ?", [before.title, before.updatedAt, id]);
            } catch (restoreErr) {
              this.markInconsistent(`重命名回滚失败: ${String(restoreErr)}`);
              return { ok: false, error: `重命名失败，且回滚失败，已停止写入以保护磁盘数据: ${String(err)}` };
            }
          }
          return { ok: false, error: `重命名失败，已恢复原名称: ${String(err)}` };
        }
      });
    } catch (err) {
      return { ok: false, error: String(err) };
    }
  }

  /** 删除会话及其全部消息。flush 失败时按快照原样恢复会话和消息。
   * 有 pending / finalizing 的 turn 时拒绝（调用方必须先取消并落盘终态）。
   * 成功删除当前活动会话后，活动会话置为 null（显式空状态）。
   */
  async deleteConversation(id: string): Promise<{ ok: boolean; error?: string }> {
    try {
      return await this.exclusive(async () => {
        const ps = this.writeStore();
        const conv = this.getConversationById(id);
        if (!conv) return { ok: false, error: "会话不存在" };
        for (const turn of this.turns.values()) {
          if (turn.conversationId === id && (turn.state === "pending" || turn.state === "finalizing")) {
            return { ok: false, error: "该会话有进行中的请求，请先停止生成" };
          }
        }
        const messages = ps.store.listMessages(id);
        let touched = false;
        try {
          // sql.js 的 export() 会重置 PRAGMA foreign_keys，首次落盘后 ON DELETE CASCADE 不再生效，
          // 所以必须显式删除消息，否则会留下孤儿消息。
          touched = true;
          this.rawRun(ps, "DELETE FROM messages WHERE conversation_id = ?", [id]);
          if (!ps.store.deleteConversation(id)) throw new Error("会话不存在");
          await ps.flush();
        } catch (err) {
          if (touched) {
            try {
              this.restoreConversation(ps, conv, messages);
            } catch (restoreErr) {
              this.markInconsistent(`删除回滚失败: ${String(restoreErr)}`);
              return { ok: false, error: `删除失败，且回滚失败，已停止写入以保护磁盘数据: ${String(err)}` };
            }
          }
          return { ok: false, error: `删除失败，会话与消息已保留: ${String(err)}` };
        }
        // 已确认落盘：清理该会话已结束的 turn，并处理活动会话
        for (const [requestId, turn] of this.turns) {
          if (turn.conversationId === id) {
            if (turn.timer) clearTimeout(turn.timer);
            this.turns.delete(requestId);
          }
        }
        if (this.conversationId === id) {
          this.conversationId = null;
          this.activeExplicit = true;
        }
        return { ok: true };
      });
    } catch (err) {
      return { ok: false, error: String(err) };
    }
  }

  /** 会话列表摘要：最后一条非空消息，截断。 */
  getConversationPreview(conversationId: string, maxLength = 40): string {
    const messages = this.readStore().listMessages(conversationId);
    for (let i = messages.length - 1; i >= 0; i--) {
      const text = (messages[i].content ?? "").replace(/\s+/g, " ").trim();
      if (text) return text.length > maxLength ? `${text.slice(0, maxLength)}…` : text;
    }
    return "";
  }

  /** user complete → assistant pending。两步都成功才返回 ok。
   * 显式 conversationId 不存在则拒绝，不回退。
   * turn 绑定创建时的 conversationId，后续切换不影响该 turn 的写入目标。
   */
  async beginTurn(input: { requestId: string; userText: string; provider?: string; model?: string; now?: number; conversationId?: string }): Promise<{ ok: boolean; error?: string }> {
    if (!input.requestId || input.requestId.includes(" ") || input.requestId.includes("/")) {
      return { ok: false, error: "requestId 无效" };
    }
    try {
      const resolved = await this.resolveConversation(input.conversationId, input.provider ?? "ollama", input.model ?? "");
      if ("error" in resolved) return { ok: false, error: resolved.error };
      const conversationId = resolved.id;
      const now = input.now ?? Date.now();
      const userId = `u-${input.requestId}`;
      const assistantId = `a-${input.requestId}`;
      await this.exclusive(() => this.writeStore().addMessage({
        id: userId,
        conversationId,
        role: "user",
        content: input.userText,
        createdAt: now,
        updatedAt: now,
        status: "complete",
      }));
      try {
        await this.exclusive(() => this.writeStore().addMessage({
          id: assistantId,
          conversationId,
          role: "assistant",
          content: "",
          createdAt: now + 1,
          updatedAt: now + 1,
          status: "pending",
        }));
      } catch (err) {
        const compensation = await this.compensateOrphanUser(userId);
        return {
          ok: false,
          error: compensation
            ? `assistant pending 保存失败，已将孤立 user 标为 error: ${String(err)}`
            : `assistant pending 保存失败，且孤立 user 补偿失败: ${String(err)}`,
        };
      }
      this.turns.set(input.requestId, {
        requestId: input.requestId,
        conversationId,
        assistantId,
        state: "pending",
        content: "",
        timer: null,
        lastWriteAt: Date.now(),
        streamError: null,
        finishPromise: null,
      });
      return { ok: true };
    } catch (err) {
      return { ok: false, error: `user 消息保存失败: ${String(err)}` };
    }
  }

  noteChunk(requestId: string, content: string): void {
    const turn = this.turns.get(requestId);
    if (!turn || turn.state !== "pending") return;
    turn.content = content;
    if (turn.timer) return;
    const elapsed = Date.now() - turn.lastWriteAt;
    const wait = Math.max(0, this.streamFlushMs - elapsed);
    turn.timer = setTimeout(() => {
      turn.timer = null;
      if (turn.state !== "pending") return;
      void this.writeContent(turn).catch((err) => {
        const message = `流式保存失败: ${String(err)}`;
        turn.streamError = message;
        this.streamError = message;
        this.lastError = err;
        this.warningHandler?.(message);
      });
    }, wait);
  }

  async finishTurn(requestId: string, status: "complete" | "cancelled" | "error", content?: string): Promise<boolean> {
    const turn = this.turns.get(requestId);
    if (!turn) return false;
    // 已成功落盘的终态：幂等成功，拒绝覆盖
    if (turn.state === "complete" || turn.state === "cancelled" || turn.state === "error") {
      return true;
    }
    // 并发终态：共享同一 Promise，不把 in-flight 当成失败
    if (turn.state === "finalizing" && turn.finishPromise) {
      return turn.finishPromise;
    }
    if (turn.state !== "pending") return false;
    if (turn.timer) {
      clearTimeout(turn.timer);
      turn.timer = null;
    }
    if (content !== undefined) turn.content = content;
    turn.state = "finalizing";
    const desiredStatus = status;
    turn.finishPromise = (async () => {
      try {
        await this.writeFinal(turn, desiredStatus);
        turn.state = desiredStatus;
        turn.lastWriteAt = Date.now();
        return true;
      } catch {
        try {
          await this.writeFinal(turn, desiredStatus);
          turn.state = desiredStatus;
          turn.lastWriteAt = Date.now();
          return true;
        } catch (retryErr) {
          turn.state = "pending";
          turn.finishPromise = null;
          this.lastError = retryErr;
          throw retryErr;
        }
      }
    })();
    return turn.finishPromise;
  }

  private async compensateOrphanUser(userId: string): Promise<boolean> {
    try {
      return await this.exclusive(() => this.writeStore().updateMessage(userId, "error", undefined));
    } catch (err) {
      this.lastError = err;
      return false;
    }
  }

  private async writeFinal(turn: TurnState, status: "complete" | "cancelled" | "error"): Promise<void> {
    const ok = await this.exclusive(() => this.writeStore().updateMessage(turn.assistantId, status, turn.content));
    if (!ok) throw new Error("终态更新未影响任何行");
  }

  async close(): Promise<void> {
    for (const turn of this.turns.values()) {
      if (turn.timer) clearTimeout(turn.timer);
    }
    if (!this.store) return;
    // 关闭也必须进入 Bridge 写操作队列：等待当前写入及其失败补偿完成后，
    // 再由 PersistentChatStore 执行最终 flush，避免把尚未确认的内存状态落盘。
    await this.exclusive(async () => {
      // 回滚失败后内存可能含未确认的删除/重命名：不 flush，磁盘保持原样
      if (this.inconsistent !== null) return;
      await this.store!.close();
    });
  }

  private async resolveConversation(explicit: string | undefined, provider: string, model: string): Promise<{ id: string } | { error: string }> {
    if (explicit !== undefined) {
      if (!explicit || !this.getConversationById(explicit)) return { error: "会话不存在" };
      return { id: explicit };
    }
    if (this.conversationId) {
      if (!this.getConversationById(this.conversationId)) return { error: "活动会话不存在" };
      return { id: this.conversationId };
    }
    if (this.activeExplicit) {
      const id = `conv-${Date.now()}`;
      await this.exclusive(() => this.writeStore().createSession({ id, title: "新会话", provider, model }));
      this.conversationId = id;
      return { id };
    }
    return { id: await this.ensureConversation(provider, model) };
  }

  private async ensureConversation(provider: string, model: string): Promise<string> {
    if (this.conversationId && this.getConversationById(this.conversationId)) return this.conversationId;
    const latest = this.getLatestConversation();
    if (latest) {
      this.conversationId = latest.id;
      return latest.id;
    }
    const id = `conv-${Date.now()}`;
    await this.exclusive(() => this.writeStore().createSession({ id, title: "新会话", provider, model }));
    this.conversationId = id;
    return id;
  }

  private async writeContent(turn: TurnState): Promise<void> {
    if (turn.state !== "pending") return;
    await this.exclusive(() => this.writeStore().updateMessage(turn.assistantId, "pending", turn.content));
    turn.lastWriteAt = Date.now();
  }

  /** 写库互斥：前一个写操作（含其失败补偿）结束后才执行下一个。不吞错误。 */
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.mutationTail.then(fn, fn);
    this.mutationTail = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  private markInconsistent(reason: string): void {
    this.inconsistent = reason;
    this.lastError = new Error(reason);
    this.warningHandler?.(reason);
  }

  /** ChatHistoryStore 的 db 是 private 且为冻结文件；逆操作需要精确还原 updated_at，只能走原始 SQL。 */
  private rawDb(ps: PersistentChatStore): RawDb {
    const db = (ps.store as unknown as { db?: RawDb }).db;
    if (!db || typeof db.run !== "function") throw new Error("无法访问数据库句柄，无法回滚");
    return db;
  }

  private rawRun(ps: PersistentChatStore, sql: string, params: unknown[]): void {
    this.rawDb(ps).run(sql, params);
  }

  private undoCreate(ps: PersistentChatStore, id: string): boolean {
    try {
      if (!ps.store.listConversations().some((c) => c.id === id)) return true;
      ps.store.deleteConversation(id);
      return true;
    } catch (err) {
      this.markInconsistent(`创建回滚失败: ${String(err)}`);
      return false;
    }
  }

  /** 按快照原样恢复会话行与全部消息行（含 created_at / updated_at / status）。 */
  private restoreConversation(ps: PersistentChatStore, conv: Conversation, messages: ChatHistoryMessage[]): void {
    const db = this.rawDb(ps);
    db.run("BEGIN");
    try {
      db.run(
        "INSERT OR REPLACE INTO conversations (id, title, provider, model, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
        [conv.id, conv.title, conv.provider, conv.model, conv.createdAt, conv.updatedAt]
      );
      for (const m of messages) {
        db.run(
          "INSERT OR REPLACE INTO messages (id, conversation_id, role, content, created_at, updated_at, status) VALUES (?, ?, ?, ?, ?, ?, ?)",
          [m.id, m.conversationId, m.role, m.content, m.createdAt, m.updatedAt, m.status]
        );
      }
      db.run("COMMIT");
    } catch (err) {
      try {
        db.run("ROLLBACK");
      } catch {
        /* ignore */
      }
      throw err;
    }
  }

  private writeStore(): PersistentChatStore {
    if (this.inconsistent !== null) throw new HistoryUnavailableError(`聊天历史状态不一致，拒绝写入: ${this.inconsistent}`);
    if (!this.store) throw new HistoryUnavailableError(`聊天历史不可用: ${String(this.lastError ?? "未打开")}`);
    if (this.store.store.isClosed() || this.store.isClosing() || this.store.hasCloseFailed()) {
      throw new HistoryUnavailableError("数据库已关闭，拒绝写入");
    }
    return this.store;
  }

  private readStore(): PersistentChatStore["store"] {
    if (!this.store) {
      throw new HistoryUnavailableError(`聊天历史不可用: ${String(this.lastError ?? "未打开")}`);
    }
    if (this.store.store.isClosed() || this.store.isClosing() || this.store.hasCloseFailed()) {
      throw new HistoryUnavailableError("数据库已关闭，拒绝读取");
    }
    return this.store.store;
  }
}

export function buildCompleteTurns(messages: ChatHistoryMessage[]): AIMessage[] {
  const idCounts = new Map<string, number>();
  for (const msg of messages) {
    idCounts.set(msg.id, (idCounts.get(msg.id) ?? 0) + 1);
  }

  const turns: Array<{ user: ChatHistoryMessage; assistant: ChatHistoryMessage }> = [];
  const usedAssistantIds = new Set<string>();

  for (const user of messages) {
    if (user.role !== "user" || !user.id.startsWith("u-")) continue;
    if ((idCounts.get(user.id) ?? 0) !== 1) continue;
    const requestId = user.id.slice(2);
    if (!requestId || requestId.includes("/") || requestId.includes(" ")) continue;
    const assistantId = `a-${requestId}`;
    if ((idCounts.get(assistantId) ?? 0) !== 1) continue;
    const assistant = messages.find((item) => item.id === assistantId);
    if (!assistant || assistant.role !== "assistant") continue;
    if (assistant.conversationId !== user.conversationId) continue;
    if (usedAssistantIds.has(assistant.id)) continue;
    if (user.status !== "complete" || assistant.status !== "complete") continue;
    usedAssistantIds.add(assistant.id);
    turns.push({ user, assistant });
  }

  turns.sort((a, b) => a.user.createdAt - b.user.createdAt || a.user.id.localeCompare(b.user.id));
  const out: AIMessage[] = [];
  for (const turn of turns) {
    out.push({ role: "user", content: turn.user.content });
    out.push({ role: "assistant", content: turn.assistant.content });
  }
  return out;
}
