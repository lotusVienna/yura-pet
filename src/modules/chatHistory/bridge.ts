/** 聊天历史桥接层（Phase 2.3.2-B.1）
 * 只负责读取、会话选择和完整轮次过滤。不保存新消息，不修改冻结的 PersistentChatStore。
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
    return this.store !== null && !this.store.store.isClosed() && !this.store.isClosing() && !this.store.hasCloseFailed();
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
      if (!id || this.getConversationById(id)) return { ok: false, error: "会话 id 无效或已存在" };
      await this.writeStore().createSession({
        id,
        title: input.title ?? "新会话",
        provider: input.provider ?? "ollama",
        model: input.model ?? "",
        now: input.now,
      });
      return { ok: true, id };
    } catch (err) {
      return { ok: false, error: String(err) };
    }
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
      await this.writeStore().addMessage({
        id: userId,
        conversationId,
        role: "user",
        content: input.userText,
        createdAt: now,
        updatedAt: now,
        status: "complete",
      });
      try {
        await this.writeStore().addMessage({
          id: assistantId,
          conversationId,
          role: "assistant",
          content: "",
          createdAt: now + 1,
          updatedAt: now + 1,
          status: "pending",
        });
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
      return await this.writeStore().updateMessage(userId, "error", undefined);
    } catch (err) {
      this.lastError = err;
      return false;
    }
  }

  private async writeFinal(turn: TurnState, status: "complete" | "cancelled" | "error"): Promise<void> {
    const ok = await this.writeStore().updateMessage(turn.assistantId, status, turn.content);
    if (!ok) throw new Error("终态更新未影响任何行");
  }

  async close(): Promise<void> {
    for (const turn of this.turns.values()) {
      if (turn.timer) clearTimeout(turn.timer);
    }
    if (!this.store) return;
    await this.store.close();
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
      await this.writeStore().createSession({ id, title: "新会话", provider, model });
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
    await this.writeStore().createSession({ id, title: "新会话", provider, model });
    this.conversationId = id;
    return id;
  }

  private async writeContent(turn: TurnState): Promise<void> {
    if (turn.state !== "pending") return;
    await this.writeStore().updateMessage(turn.assistantId, "pending", turn.content);
    turn.lastWriteAt = Date.now();
  }

  private writeStore(): PersistentChatStore {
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
