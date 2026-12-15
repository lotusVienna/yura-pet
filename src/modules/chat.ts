import { ChatService } from "./ai/chatService";
import { OllamaProvider, isEmbeddingModel } from "./ai/ollamaProvider";
import { loadOllamaConfig, saveOllamaConfig } from "./ai/ollamaConfig";
import type { ChatHistoryBridge } from "./chatHistory/bridge";

export type HistoryAttachState = "initializing" | "available" | "unavailable";

export class HistoryAttach {
  state: HistoryAttachState = "initializing";
  bridge: ChatHistoryBridge | null = null;
  error: unknown = null;
  private resolveReady!: () => void;
  readonly ready: Promise<void>;

  constructor() {
    this.ready = new Promise((resolve) => {
      this.resolveReady = resolve;
    });
  }

  attach(bridge: ChatHistoryBridge): void {
    if (this.state !== "initializing") return;
    this.bridge = bridge;
    this.state = bridge.isAvailable() ? "available" : "unavailable";
    this.error = bridge.isAvailable() ? null : bridge.getError();
    this.resolveReady();
  }

  fail(err: unknown): void {
    if (this.state !== "initializing") return;
    this.error = err;
    this.state = "unavailable";
    this.resolveReady();
  }
}

export interface ChatMessage {
  role: "user" | "assistant" | "system";
  content: string;
  timestamp: number;
}

export interface ChatPanelElements {
  panel?: HTMLElement;
  log?: HTMLElement;
  input?: HTMLInputElement;
  sendBtn?: HTMLElement | null;
  stopBtn?: HTMLElement | null;
  closeBtn?: HTMLElement | null;
  modelSelect?: HTMLSelectElement | null;
  statusEl?: HTMLElement | null;
}

export class ChatPanel {
  private panel: HTMLElement;
  private log: HTMLElement;
  private input: HTMLInputElement;
  private service: ChatService;
  private onClose?: () => void;
  private destroyed = false;
  private sendBtn: HTMLElement | null;
  private stopBtn: HTMLElement | null;
  private closeBtn: HTMLElement | null;
  private modelSelect: HTMLSelectElement | null;
  private statusEl: HTMLElement | null;
  private onSendClick: () => void;
  private onStopClick: () => void;
  private onInputKey: (e: KeyboardEvent) => void;
  private onCloseClick: () => void;
  private onModelChange: () => void;
  private currentBubble: HTMLElement | null = null;
  private flushTimer: number | null = null;
  private pendingText = "";
  private uiGeneration = 0;
  private historyBridge: ChatHistoryBridge | null = null;
  private historyAttach = new HistoryAttach();
  private activePersistRequestId: string | null = null;

  constructor(service?: ChatService, elements?: ChatPanelElements) {
    const cfg = loadOllamaConfig();
    const provider = new OllamaProvider(cfg.baseUrl);
    this.service = service ?? new ChatService(provider, cfg.model || "llama3.2");
    if (cfg.model) this.service.setModel(cfg.model);
    this.panel = elements?.panel ?? (document.getElementById("chat-panel") as HTMLElement);
    this.log = elements?.log ?? (document.getElementById("chat-log") as HTMLElement);
    this.input = elements?.input ?? (document.getElementById("chat-input") as HTMLInputElement);
    this.sendBtn = elements?.sendBtn ?? document.getElementById("chat-send");
    this.stopBtn = elements?.stopBtn ?? document.getElementById("chat-stop");
    this.closeBtn = elements?.closeBtn ?? document.getElementById("chat-close");
    this.modelSelect = elements?.modelSelect ?? (document.getElementById("chat-model") as HTMLSelectElement | null);
    this.statusEl = elements?.statusEl ?? document.getElementById("chat-status");

    this.onSendClick = () => this.handleSend();
    this.onStopClick = () => this.service.cancel("user");
    this.onInputKey = (e: KeyboardEvent) => {
      if (e.key === "Enter") this.handleSend();
    };
    this.onCloseClick = () => this.hide();
    this.onModelChange = () => {
      if (this.modelSelect) {
        this.service.setModel(this.modelSelect.value);
        if (isEmbeddingModel(this.modelSelect.value) && this.statusEl) {
          this.statusEl.textContent = "这是 embedding 模型，不能用于聊天";
        }
        const p = this.service.getProvider();
        if (p instanceof OllamaProvider) {
          saveOllamaConfig({ baseUrl: p.getBaseUrl(), model: this.modelSelect.value });
        }
      }
    };

    this.sendBtn?.addEventListener("click", this.onSendClick);
    this.stopBtn?.addEventListener("click", this.onStopClick);
    this.input?.addEventListener("keydown", this.onInputKey);
    this.closeBtn?.addEventListener("click", this.onCloseClick);
    this.modelSelect?.addEventListener("change", this.onModelChange);
  }

  setHistoryBridge(bridge: ChatHistoryBridge): void {
    this.historyAttach.attach(bridge);
    this.historyBridge = this.historyAttach.bridge;
    bridge.setWarningHandler((message) => {
      if (!this.destroyed) this.append("system", `持久化异常：${message}。最终状态仍会尝试保存，当前未确认保存成功。`);
    });
  }

  markHistoryUnavailable(err: unknown): void {
    this.historyAttach.fail(err);
  }

  getHistoryState(): HistoryAttachState {
    return this.historyAttach.state;
  }

  /** 供测试验证活动持久化请求关联，不暴露可变内部状态。 */
  getActivePersistRequestId(): string | null {
    return this.activePersistRequestId;
  }

  async show(): Promise<void> {
    if (this.destroyed) return;
    this.panel.classList.remove("hidden");
    this.input?.focus();
    await this.refreshStatus();
  }

  hide(): void {
    if (this.destroyed) return;
    // 使等待 Bridge 的 in-flight handleSend 失效，避免关闭面板后迟到发送
    this.uiGeneration++;
    if (this.activePersistRequestId && this.historyBridge?.isAvailable()) {
      void this.finishPersist(this.activePersistRequestId, "cancelled", this.pendingText);
    }
    this.service.cancel("close");
    this.panel.classList.add("hidden");
    this.onClose?.();
  }

  /** 仅刷新模型列表，不打开面板 */
  async refreshModels(): Promise<void> {
    if (this.destroyed) return;
    await this.refreshStatus();
  }

  getService(): ChatService {
    return this.service;
  }

  isVisible(): boolean {
    return !this.panel.classList.contains("hidden");
  }

  private refreshGen = 0;

  private async refreshStatus(): Promise<void> {
    if (this.destroyed || !this.statusEl) return;
    const gen = ++this.refreshGen;
    this.statusEl.textContent = "检测连接中...";
    const provider = this.service.getProvider();
    const ok = await provider.testConnection();
    if (this.destroyed || gen !== this.refreshGen) return;
    if (!ok) {
      this.statusEl.textContent = "Ollama 未启动或无法连接";
      if (this.modelSelect) this.modelSelect.innerHTML = "";
      return;
    }
    this.statusEl.textContent = "已连接";
    try {
      const models = await provider.listModels();
      if (this.destroyed || gen !== this.refreshGen) return;
      if (this.modelSelect) {
        this.modelSelect.innerHTML = "";
        if (!models.length) {
          const opt = document.createElement("option");
          opt.textContent = "无可用模型";
          opt.disabled = true;
          this.modelSelect.appendChild(opt);
          return;
        }
        const current = this.service.getModel();
        for (const m of models) {
          const opt = document.createElement("option");
          opt.value = m;
          opt.textContent = m;
          this.modelSelect.appendChild(opt);
        }
        if (models.includes(current)) {
          this.modelSelect.value = current;
        } else {
          this.modelSelect.value = models[0];
          this.service.setModel(models[0]);
        }
      }
    } catch (err) {
      if (!this.destroyed && gen === this.refreshGen) {
        this.statusEl.textContent = `模型列表失败：${String(err)}`;
      }
    }
  }

  private async handleSend(): Promise<void> {
    if (this.destroyed) return;
    const text = this.input.value.trim();
    if (!text) return;
    if (isEmbeddingModel(this.service.getModel())) {
      this.append("system", `模型 ${this.service.getModel()} 是 embedding 模型，不能用于聊天`);
      return;
    }
    const previousId = this.activePersistRequestId;
    const previousText = this.pendingText;
    this.append("user", text);
    this.input.value = "";

    const gen = ++this.uiGeneration;
    this.currentBubble = this.createBubble("assistant", "");
    this.pendingText = "";
    const requestId = `chat-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const isMine = () => !this.destroyed && this.uiGeneration === gen;
    let persistStarted = false;

    if (this.historyAttach.state === "initializing") {
      await this.historyAttach.ready;
      this.historyBridge = this.historyAttach.bridge;
    }

    // Bridge 等待结束后必须重新校验：关闭面板、销毁、连续发送、替换
    if (!isMine()) {
      return;
    }

    if (this.historyAttach.state !== "available" || !this.historyBridge?.isAvailable()) {
      this.append("system", "聊天历史不可用，本次不会保存");
    } else {
      if (previousId) {
        const cancelledOk = await this.finishPersist(previousId, "cancelled", previousText);
        if (!isMine()) return;
        if (!cancelledOk) {
          // 旧请求终态未成功落盘：不得启动新请求，不得覆盖活动关联
          this.append("system", "旧请求终态保存失败，本次未发送。请稍后重试或检查数据库。");
          return;
        }
      }
      const saved = await this.historyBridge.beginTurn({
        requestId,
        userText: text,
        provider: this.service.getProvider().id,
        model: this.service.getModel(),
      });
      if (!isMine()) {
        if (saved.ok) {
          // 已建立持久化轮次，必须落到终态，避免永久 pending
          try {
            await this.historyBridge.finishTurn(requestId, "cancelled", "");
          } catch {
            /* 尽力取消 */
          }
        }
        return;
      }
      if (!saved.ok) {
        this.append("system", `聊天历史保存失败，本次未发送：${saved.error ?? ""}`);
        return;
      }
      this.activePersistRequestId = requestId;
      persistStarted = true;
    }

    if (!isMine()) {
      if (persistStarted && this.historyBridge) {
        try {
          await this.historyBridge.finishTurn(requestId, "cancelled", "");
        } catch {
          /* 尽力取消 */
        }
        if (this.activePersistRequestId === requestId) this.activePersistRequestId = null;
      }
      return;
    }

    await this.service.send(text, {
      requestId,
      onChunk: (full) => {
        if (!isMine()) return;
        this.pendingText = full;
        this.scheduleFlush();
        if (this.activePersistRequestId === requestId) this.historyBridge?.noteChunk(requestId, full);
      },
      onDone: (full) => {
        if (!isMine()) return;
        this.flush();
        if (this.activePersistRequestId === requestId) void this.finishPersist(requestId, "complete", full);
      },
      onError: (err) => {
        if (!isMine()) return;
        this.flush();
        if (this.activePersistRequestId === requestId) void this.finishPersist(requestId, "error", this.pendingText);
        this.append("system", `错误：${err.message}`);
      },
      onCancel: () => {
        if (!isMine()) return;
        this.flush();
        if (this.activePersistRequestId === requestId) void this.finishPersist(requestId, "cancelled", this.pendingText);
        this.append("system", "已停止生成");
      },
    });
  }

  private async finishPersist(requestId: string, status: "complete" | "cancelled" | "error", content: string): Promise<boolean> {
    if (!this.historyBridge) return false;
    // 允许 hide/onCancel 与其他路径并发；以 bridge 幂等为准，不因 active 不一致而跳过已登记轮次
    try {
      const ok = await this.historyBridge.finishTurn(requestId, status, content);
      // 只有确认终态写入成功才清除关联；失败保留以便重试
      if (ok && this.activePersistRequestId === requestId) {
        this.activePersistRequestId = null;
      }
      if (!ok && !this.destroyed) this.append("system", "终态保存未确认成功");
      return ok;
    } catch (err) {
      if (!this.destroyed) this.append("system", `终态保存失败：${String(err)}`);
      return false;
    }
  }

  private scheduleFlush(): void {
    if (this.flushTimer !== null) return;
    this.flushTimer = window.setTimeout(() => {
      this.flushTimer = null;
      this.flush();
    }, 80);
  }

  private flush(): void {
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.currentBubble && !this.destroyed) {
      this.currentBubble.textContent = this.pendingText;
      this.log.scrollTop = this.log.scrollHeight;
    }
  }

  private createBubble(role: ChatMessage["role"], content: string): HTMLElement {
    const div = document.createElement("div");
    div.className = `chat-msg ${role}`;
    div.textContent = content;
    this.log.appendChild(div);
    this.log.scrollTop = this.log.scrollHeight;
    return div;
  }

  private append(role: ChatMessage["role"], content: string): void {
    if (this.destroyed) return;
    this.createBubble(role, content);
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.uiGeneration++;
    if (this.activePersistRequestId && this.historyBridge?.isAvailable()) {
      void this.finishPersist(this.activePersistRequestId, "cancelled", this.pendingText);
    }
    this.service.cancel("destroy");
    if (this.flushTimer !== null) clearTimeout(this.flushTimer);
    this.sendBtn?.removeEventListener("click", this.onSendClick);
    this.stopBtn?.removeEventListener("click", this.onStopClick);
    this.input?.removeEventListener("keydown", this.onInputKey);
    this.closeBtn?.removeEventListener("click", this.onCloseClick);
    this.modelSelect?.removeEventListener("change", this.onModelChange);
  }
}
