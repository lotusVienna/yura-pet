import type { AIMessage, AIProvider } from "./types";
import { agentBus } from "../agent";
import { TimeoutError } from "./ollamaProvider";

export interface ChatRequestCallbacks {
  requestId: string;
  onChunk: (text: string) => void;
  onDone: (full: string) => void;
  onError: (err: Error) => void;
  onCancel: () => void;
}

type CancelReason = "user" | "replace" | "close" | "destroy";

interface RequestState {
  abort: AbortController;
  externalId: string;
  reason?: CancelReason;
  cancelNotified: boolean;
  resolveCancel: () => void;
  onCancel?: () => void;
}

export class ChatService {
  private provider: AIProvider;
  private model: string;
  private history: AIMessage[] = [];
  private systemPrompt = "你是 Yura，一个友好的桌面宠物助手。";
  private currentInternalId: string | null = null;
  private requests = new Map<string, RequestState>();
  private requestCounter = 0;
  private eventTs = 0;
  private maxContextChars = 8000;
  private gotFirstChunk = false;

  constructor(provider: AIProvider, model = "llama3.2") {
    this.provider = provider;
    this.model = model;
  }

  setModel(model: string): void {
    this.model = model;
  }

  getModel(): string {
    return this.model;
  }

  setProvider(provider: AIProvider): void {
    this.provider = provider;
  }

  getProvider(): AIProvider {
    return this.provider;
  }

  hasActiveRequest(): boolean {
    return this.currentInternalId !== null;
  }

  /** 替换内存历史。只接受已校验的 user/assistant。请求进行中时拒绝。 */
  loadHistory(messages: AIMessage[]): void {
    if (this.currentInternalId) {
      throw new Error("请求进行中，拒绝装载历史");
    }
    this.history = messages
      .filter((msg) => msg.role === "user" || msg.role === "assistant")
      .map((msg) => ({ role: msg.role, content: msg.content }));
  }

  getHistory(): AIMessage[] {
    return this.history.map((msg) => ({ role: msg.role, content: msg.content }));
  }

  cancel(reason: CancelReason = "user"): void {
    if (!this.currentInternalId) return;
    const id = this.currentInternalId;
    const state = this.requests.get(id);
    if (!state) return;
    state.reason = reason;
    state.abort.abort();
    this.emit("agent_cancelled", state.externalId, `取消：${reason}`);
    if (reason === "user" && !state.cancelNotified && state.onCancel) {
      state.cancelNotified = true;
      try {
        state.onCancel();
      } catch (err) {
        console.error("onCancel callback error:", err);
      }
    }
    try {
      state.resolveCancel();
    } catch {
      /* ignore */
    }
  }

  async send(userText: string, callbacks: ChatRequestCallbacks): Promise<void> {
    if (this.currentInternalId) {
      this.cancel("replace");
    }

    const externalId = callbacks.requestId;
    const internalId = `request-${++this.requestCounter}`;
    const abort = new AbortController();
    let resolveCancel!: () => void;
    const cancelPromise = new Promise<void>((resolve) => {
      resolveCancel = resolve;
    });

    const state: RequestState = {
      abort,
      externalId,
      cancelNotified: false,
      resolveCancel,
      onCancel: callbacks.onCancel,
    };
    this.requests.set(internalId, state);
    this.currentInternalId = internalId;
    this.gotFirstChunk = false;
    this.eventTs = Date.now();

    this.emit("agent_started", externalId, "开始聊天请求");

    const messages: AIMessage[] = [
      { role: "system", content: this.systemPrompt },
      ...this.trimHistory(),
      { role: "user", content: userText },
    ];

    let accumulated = "";
    const isCurrent = () => this.currentInternalId === internalId && !state.abort.signal.aborted;

    const providerPromise = Promise.resolve()
      .then(() =>
        this.provider.chatStream(
          messages,
          { model: this.model, signal: abort.signal },
          (chunk) => {
            if (!isCurrent()) return;
            if (chunk.content && !this.gotFirstChunk) {
              this.gotFirstChunk = true;
              this.emit("agent_working", externalId, "正在生成");
            }
            if (chunk.content) {
              accumulated += chunk.content;
              callbacks.onChunk(accumulated);
            }
          }
        )
      )
      .catch((err) => {
        if (state.abort.signal.aborted) return;
        throw err;
      });

    try {
      this.emit("agent_waiting", externalId, "等待模型响应");
      await Promise.race([providerPromise, cancelPromise]);

      if (state.abort.signal.aborted) {
        if (state.reason === "user" && !state.cancelNotified) {
          state.cancelNotified = true;
          try {
            callbacks.onCancel();
          } catch (err) {
            console.error("onCancel callback error:", err);
          }
        }
        return;
      }

      this.history.push({ role: "user", content: userText });
      this.history.push({ role: "assistant", content: accumulated });
      this.emit("agent_completed", externalId, "聊天完成");
      callbacks.onDone(accumulated);
    } catch (err) {
      if (state.abort.signal.aborted) {
        if (state.reason === "user" && !state.cancelNotified) {
          state.cancelNotified = true;
          try {
            callbacks.onCancel();
          } catch (e) {
            console.error("onCancel callback error:", e);
          }
        }
        return;
      }
      if (err instanceof TimeoutError) {
        if (isCurrent()) {
          this.emit("agent_error", externalId, "请求超时");
          callbacks.onError(err);
        }
        return;
      }
      if (!isCurrent()) return;
      this.emit("agent_error", externalId, String(err));
      callbacks.onError(err as Error);
    } finally {
      this.requests.delete(internalId);
      if (this.currentInternalId === internalId) {
        this.currentInternalId = null;
      }
      providerPromise.catch(() => {});
    }
  }

  private trimHistory(): AIMessage[] {
    const turns: AIMessage[][] = [];
    let current: AIMessage[] = [];
    for (const msg of this.history) {
      if (msg.role === "user" && current.length) {
        turns.push(current);
        current = [];
      }
      current.push(msg);
    }
    if (current.length) turns.push(current);

    let total = 0;
    const result: AIMessage[] = [];
    for (let i = turns.length - 1; i >= 0; i--) {
      const turnLen = turns[i].reduce((s, m) => s + m.content.length, 0);
      if (total + turnLen > this.maxContextChars && result.length) break;
      total += turnLen;
      result.unshift(...turns[i]);
    }
    return result;
  }

  private nextTs(): number {
    this.eventTs = Math.max(this.eventTs + 1, Date.now());
    return this.eventTs;
  }

  private emit(type: string, taskId: string, message: string): void {
    agentBus.emit({
      event_id: `${taskId}-${type}-${this.nextTs()}`,
      agent_id: "yura-chat",
      event_type: type as any,
      timestamp: this.nextTs(),
      message,
      metadata: { taskId },
    });
  }

  clearHistory(): void {
    this.history = [];
  }
}
