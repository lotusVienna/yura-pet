import { ChatService } from "./ai/chatService";
import { OllamaProvider, isEmbeddingModel } from "./ai/ollamaProvider";
import { loadOllamaConfig, saveOllamaConfig } from "./ai/ollamaConfig";
import type { ChatHistoryBridge } from "./chatHistory/bridge";
import type { ChatHistoryMessage } from "./chatHistory/store";
import { SessionSwitchCoordinator, type SwitchState } from "./chatHistory/sessionSwitch";

export type HistoryAttachState = "initializing" | "available" | "unavailable";
export type RestoreState = "not-started" | "restoring" | "restored" | "failed";

const LAST_CONVERSATION_KEY = "yura-last-conversation-id";

function readLastConversationId(): string | null {
  try {
    const raw = localStorage.getItem(LAST_CONVERSATION_KEY);
    return raw && raw.trim() ? raw.trim() : null;
  } catch {
    return null;
  }
}

function writeLastConversationId(id: string): void {
  try {
    localStorage.setItem(LAST_CONVERSATION_KEY, id);
  } catch {
    /* 写入失败不影响恢复 */
  }
}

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
  private restoreState: RestoreState = "not-started";
  private restorePromise: Promise<void> | null = null;
  private restoreGen = 0;
  /** hide/destroy 递增，用于阻止恢复过程中的迟到 DOM 更新。 */
  private uiEpoch = 0;
  /** 本次发送已创建气泡后，后续恢复重试不得清空或覆盖。 */
  private sendBubblesCreated = false;
  private switcher: SessionSwitchCoordinator;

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
    this.switcher = new SessionSwitchCoordinator({
      isDestroyed: () => this.destroyed,
      getActiveRequestId: () => this.activePersistRequestId,
      cancelActive: () => this.service.cancel("replace"),
      finishCancelled: (requestId, content) => this.finishPersist(requestId, "cancelled", content),
      getPendingText: () => this.pendingText,
      loadConversation: (id, generation) => this.loadConversation(id, generation),
      onSwitchStart: () => {
        this.uiGeneration++;
        this.uiEpoch++;
      },
    });
  }

  setHistoryBridge(bridge: ChatHistoryBridge): void {
    this.historyAttach.attach(bridge);
    this.historyBridge = this.historyAttach.bridge;
    bridge.setWarningHandler((message) => {
      if (!this.destroyed) this.append("system", `持久化异常：${message}。最终状态仍会尝试保存，当前未确认保存成功。`);
    });
    if (bridge.isAvailable()) {
      void this.restoreHistoryOnce();
    } else {
      this.restoreState = "failed";
    }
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

  getRestoreState(): RestoreState {
    return this.restoreState;
  }

  getSwitchState(): SwitchState {
    return this.switcher.getState();
  }

  getActiveConversationId(): string | null {
    return this.historyBridge?.getActiveConversationId() ?? null;
  }

  /**
   * 切换到已有会话。快速连续调用只应用最后一次。
   * 不制作列表 UI；供后续 UI 和测试调用。
   */
  switchConversation(conversationId: string): Promise<boolean> {
    if (this.destroyed || !this.historyBridge?.isAvailable()) return Promise.resolve(false);
    if (!this.historyBridge.getConversationById(conversationId)) return Promise.resolve(false);
    return this.switcher.requestSwitch(conversationId);
  }

  /**
   * 独立会话装载。只有 generation 仍是最新时才原子提交 UI 与 AI 上下文。
   * 失败不改活动会话。不调用 beginTurn / finishTurn / send。
   */
  async loadConversation(conversationId: string, generation: number): Promise<boolean> {
    const bridge = this.historyBridge;
    if (!bridge?.isAvailable() || this.destroyed) return false;
    if (generation !== this.switcher.getGeneration()) return false;
    if (!bridge.getConversationById(conversationId)) return false;
    let raw: ChatHistoryMessage[];
    let context: ReturnType<ChatHistoryBridge["getContextMessages"]>;
    try {
      raw = bridge.getRawHistory(conversationId);
      context = bridge.getContextMessages(conversationId);
    } catch {
      return false;
    }
    if (generation !== this.switcher.getGeneration() || this.destroyed) return false;
    const previousId = bridge.getActiveConversationId();
    this.clearHistoryDisplay();
    this.renderHistory(raw);
    let historyOk = true;
    if (typeof this.service.loadHistory === "function") {
      try {
        this.service.loadHistory(context);
      } catch {
        historyOk = false;
      }
    }
    if (!historyOk) {
      this.clearHistoryDisplay();
      if (previousId && bridge.getConversationById(previousId)) {
        try {
          this.renderHistory(bridge.getRawHistory(previousId));
          this.service.loadHistory?.(bridge.getContextMessages(previousId));
        } catch {
          /* 回滚失败则进入可观察失败，活动会话不变 */
        }
      } else if (typeof this.service.loadHistory === "function") {
        try {
          this.service.loadHistory([]);
        } catch {
          /* 空上下文回滚失败也不改活动会话 */
        }
      }
      return false;
    }
    if (!bridge.setActiveConversation(conversationId)) return false;
    writeLastConversationId(conversationId);
    this.currentBubble = null;
    this.sendBubblesCreated = false;
    this.pendingText = "";
    return true;
  }

  /**
   * 启动后只读恢复。同一时刻只有一个恢复 Promise。
   * restored 后不再执行；failed 允许重试并创建新 Promise。
   * 不调用 beginTurn / finishTurn / noteChunk / send。
   */
  restoreHistoryOnce(): Promise<void> {
    if (this.restoreState === "restored") return Promise.resolve();
    if (this.restoreState === "restoring" && this.restorePromise) return this.restorePromise;
    if (!this.historyBridge?.isAvailable()) {
      this.restoreState = "failed";
      this.restorePromise = null;
      return Promise.resolve();
    }
    const gen = ++this.restoreGen;
    this.restoreState = "restoring";
    const task = this.doRestore(gen).finally(() => {
      if (this.restoreGen === gen && this.restoreState === "failed") {
        this.restorePromise = null;
      }
    });
    this.restorePromise = task;
    return task;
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
    this.uiEpoch++;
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
    this.input.value = "";

    const gen = ++this.uiGeneration;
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

    // 恢复未完成时先等待，再创建气泡，避免 clearHistoryDisplay 清掉本次发送
    if (this.restorePromise) {
      await this.restorePromise;
      if (!isMine()) return;
    }

    if (this.switcher.isBusy()) {
      await this.switcher.waitIdle();
      if (!isMine()) return;
    }

    if (!isMine()) return;
    this.append("user", text);
    this.currentBubble = this.createBubble("assistant", "");
    this.pendingText = "";
    this.sendBubblesCreated = true;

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
        conversationId: this.historyBridge.getActiveConversationId() ?? undefined,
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

  private async doRestore(gen: number): Promise<void> {
    const applyEpoch = this.uiEpoch;
    const isCurrent = () => gen === this.restoreGen && !this.destroyed;
    try {
      if (!isCurrent() || !this.historyBridge?.isAvailable()) {
        if (gen === this.restoreGen) this.restoreState = "failed";
        return;
      }
      // 让出一次，使 hide/destroy/send 能在恢复应用前插入
      await Promise.resolve();
      if (!isCurrent() || !this.historyBridge?.isAvailable()) {
        if (gen === this.restoreGen) this.restoreState = "failed";
        return;
      }
      const bridge = this.historyBridge;
      let target = null as ReturnType<ChatHistoryBridge["getLatestConversation"]>;
      const lastId = readLastConversationId();
      if (lastId) {
        try {
          target = bridge.getConversationById(lastId);
        } catch {
          target = null;
        }
      }
      if (!target) {
        try {
          target = bridge.getLatestConversation();
        } catch (err) {
          if (isCurrent()) this.append("system", `历史读取失败：${String(err)}`);
          if (gen === this.restoreGen) this.restoreState = "failed";
          return;
        }
      }
      if (!isCurrent()) return;
      if (!target) {
        if (this.uiEpoch === applyEpoch && !this.sendBubblesCreated) this.clearHistoryDisplay();
        if (gen === this.restoreGen) this.restoreState = "restored";
        return;
      }
      let raw: ChatHistoryMessage[];
      try {
        raw = bridge.getRawHistory(target.id);
      } catch (err) {
        if (isCurrent()) this.append("system", `历史读取失败：${String(err)}`);
        if (gen === this.restoreGen) this.restoreState = "failed";
        return;
      }
      if (!isCurrent()) return;
      const context = bridge.getContextMessages(target.id);
      // 用户已创建发送气泡时，不清空，也不覆盖已有上下文
      const userStarted = this.sendBubblesCreated;
      if (this.uiEpoch === applyEpoch && !userStarted) {
        this.clearHistoryDisplay();
        this.renderHistory(raw);
      }
      const hasActive = typeof this.service.hasActiveRequest === "function" && this.service.hasActiveRequest();
      if (!hasActive && !userStarted && typeof this.service.loadHistory === "function") {
        try {
          this.service.loadHistory(context);
        } catch {
          /* 请求进行中或装载被拒，安全放弃 */
        }
      }
      if (!isCurrent()) return;
      writeLastConversationId(target.id);
      bridge.setActiveConversation(target.id);
      this.restoreState = "restored";
    } catch (err) {
      if (gen === this.restoreGen) this.restoreState = "failed";
      if (isCurrent()) {
        try {
          this.append("system", `历史恢复失败：${String(err)}`);
        } catch {
          /* ignore */
        }
      }
    }
  }

  private clearHistoryDisplay(): void {
    if (!this.log || this.destroyed) return;
    if (typeof this.log.innerHTML === "string") {
      this.log.innerHTML = "";
    }
    const log = this.log as HTMLElement & { replaceChildren?: () => void; firstChild?: ChildNode | null; removeChild?: (n: ChildNode) => void };
    if (typeof log.replaceChildren === "function") {
      log.replaceChildren();
    } else if (typeof log.removeChild === "function") {
      while (log.firstChild) log.removeChild(log.firstChild);
    }
  }

  /** 只渲染原始历史，不触发任何保存或请求。 */
  renderHistory(messages: ChatHistoryMessage[]): void {
    if (this.destroyed) return;
    for (const msg of messages) {
      let text = msg.content ?? "";
      if (msg.status === "cancelled") text = `${text} [已停止]`;
      else if (msg.status === "error") text = `${text} [失败]`;
      else if (msg.status === "pending") text = `${text} [中断]`;
      const role = msg.role === "system" || msg.role === "user" || msg.role === "assistant" ? msg.role : "system";
      this.createBubble(role, text);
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
    this.uiEpoch++;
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
