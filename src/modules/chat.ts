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

function removeLastConversationId(): void {
  try {
    localStorage.removeItem(LAST_CONVERSATION_KEY);
  } catch {
    /* 清除失败不影响功能 */
  }
}

const DEFAULT_CONVERSATION_TITLE = "新会话";

export interface SessionListItem {
  id: string;
  title: string;
  preview: string;
  updatedAt: number;
  active: boolean;
}

/** 今天显示 HH:MM，其他日期显示 MM-DD。 */
export function formatSessionTime(ts: number, now: number = Date.now()): string {
  if (!Number.isFinite(ts)) return "";
  const d = new Date(ts);
  const n = new Date(now);
  const two = (v: number) => String(v).padStart(2, "0");
  if (d.getFullYear() === n.getFullYear() && d.getMonth() === n.getMonth() && d.getDate() === n.getDate()) {
    return `${two(d.getHours())}:${two(d.getMinutes())}`;
  }
  return `${two(d.getMonth() + 1)}-${two(d.getDate())}`;
}

function newConversationId(): string {
  return `conv-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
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
  newBtn?: HTMLElement | null;
  sessionToggleBtn?: HTMLElement | null;
  sessionPanel?: HTMLElement | null;
  sessionList?: HTMLElement | null;
  sessionTitleEl?: HTMLElement | null;
  emptyEl?: HTMLElement | null;
  emptyNewBtn?: HTMLElement | null;
  sessionDialog?: HTMLElement | null;
  sessionDialogTitle?: HTMLElement | null;
  sessionDialogMessage?: HTMLElement | null;
  sessionDialogInput?: HTMLInputElement | null;
  sessionDialogCancel?: HTMLElement | null;
  sessionDialogConfirm?: HTMLElement | null;
}

export type ChatPanelShutdownFailure = "timeout" | "persistence" | "close";

export class ChatPanelShutdownError extends Error {
  constructor(
    readonly kind: ChatPanelShutdownFailure,
    message: string
  ) {
    super(message);
    this.name = "ChatPanelShutdownError";
  }
}

export class ChatPanel {
  private panel: HTMLElement;
  private log: HTMLElement;
  private input: HTMLInputElement;
  private service: ChatService;
  private onClose?: () => void;
  private destroyed = false;
  private shuttingDown = false;
  private shutdownPromise: Promise<void> | null = null;
  /** 可控等待上限；生产默认 15 秒，测试可缩短以覆盖超时与重试。 */
  private shutdownWaitTimeoutMs = 15000;
  private sendTasks = new Set<Promise<void>>();
  private persistTasks = new Set<Promise<boolean>>();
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
  private newBtn: HTMLElement | null;
  private sessionToggleBtn: HTMLElement | null;
  private sessionPanel: HTMLElement | null;
  private sessionList: HTMLElement | null;
  private sessionTitleEl: HTMLElement | null;
  private emptyEl: HTMLElement | null;
  private emptyNewBtn: HTMLElement | null;
  private sessionDialog: HTMLElement | null;
  private sessionDialogTitle: HTMLElement | null;
  private sessionDialogMessage: HTMLElement | null;
  private sessionDialogInput: HTMLInputElement | null;
  private sessionDialogCancel: HTMLElement | null;
  private sessionDialogConfirm: HTMLElement | null;
  private dialogResolver: ((value: string | null) => void) | null = null;
  private onNewClick: () => void;
  private onToggleSessions: () => void;
  /** 删除最后一个会话后进入空状态：不自动创建会话，发送被禁用。 */
  private emptyState = false;
  private sessionListModel: SessionListItem[] = [];
  /** 新建 / 重命名 / 删除 串行执行。 */
  private sessionOpTail: Promise<void> = Promise.resolve();
  private sessionOpCount = 0;
  private sessionOpWaiters: Array<() => void> = [];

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
    this.newBtn = elements?.newBtn ?? document.getElementById("chat-new");
    this.sessionToggleBtn = elements?.sessionToggleBtn ?? document.getElementById("chat-sessions-toggle");
    this.sessionPanel = elements?.sessionPanel ?? document.getElementById("chat-session-panel");
    this.sessionList = elements?.sessionList ?? document.getElementById("chat-session-list");
    this.sessionTitleEl = elements?.sessionTitleEl ?? document.getElementById("chat-session-title");
    this.emptyEl = elements?.emptyEl ?? document.getElementById("chat-empty");
    this.emptyNewBtn = elements?.emptyNewBtn ?? document.getElementById("chat-empty-new");
    this.sessionDialog = elements?.sessionDialog ?? document.getElementById("chat-session-dialog");
    this.sessionDialogTitle = elements?.sessionDialogTitle ?? document.getElementById("chat-session-dialog-title");
    this.sessionDialogMessage = elements?.sessionDialogMessage ?? document.getElementById("chat-session-dialog-message");
    this.sessionDialogInput = elements?.sessionDialogInput ?? (document.getElementById("chat-session-dialog-input") as HTMLInputElement | null);
    this.sessionDialogCancel = elements?.sessionDialogCancel ?? document.getElementById("chat-session-dialog-cancel");
    this.sessionDialogConfirm = elements?.sessionDialogConfirm ?? document.getElementById("chat-session-dialog-confirm");
    this.sessionDialogCancel?.addEventListener("click", () => this.resolveSessionDialog(null));
    this.sessionDialogConfirm?.addEventListener("click", () => this.resolveSessionDialog(this.sessionDialogInput ? this.sessionDialogInput.value : ""));
    this.sessionDialog?.addEventListener("click", (event) => {
      if (event.target === this.sessionDialog) this.resolveSessionDialog(null);
    });
    this.sessionDialogInput?.addEventListener("keydown", (event) => {
      if (event.key === "Enter") this.resolveSessionDialog(this.sessionDialogInput?.value ?? "");
      if (event.key === "Escape") this.resolveSessionDialog(null);
    });
    this.onNewClick = () => void this.createNewConversation();
    this.onToggleSessions = () => this.toggleSessionPanel();

    this.onSendClick = () => this.startSend();
    this.onStopClick = () => this.service.cancel("user");
    this.onInputKey = (e: KeyboardEvent) => {
      if (e.key === "Enter") this.startSend();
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
    this.newBtn?.addEventListener("click", this.onNewClick);
    this.emptyNewBtn?.addEventListener("click", this.onNewClick);
    this.sessionToggleBtn?.addEventListener("click", this.onToggleSessions);
    this.switcher = new SessionSwitchCoordinator({
      isDestroyed: () => this.destroyed || this.shuttingDown,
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
      this.refreshSessionList();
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
    if (this.destroyed || this.shuttingDown || !this.historyBridge?.isAvailable()) return Promise.resolve(false);
    if (!this.historyBridge.getConversationById(conversationId)) return Promise.resolve(false);
    return this.switcher.requestSwitch(conversationId);
  }

  /**
   * 独立会话装载。只有 generation 仍是最新时才原子提交 UI 与 AI 上下文。
   * 失败不改活动会话。不调用 beginTurn / finishTurn / send。
   */
  async loadConversation(conversationId: string, generation: number): Promise<boolean> {
    const bridge = this.historyBridge;
    if (!bridge?.isAvailable() || this.destroyed || this.shuttingDown) return false;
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
    this.setEmptyState(false);
    this.refreshSessionList();
    return true;
  }

  // ───────────── B.3.2 会话管理 ─────────────

  isEmptyState(): boolean {
    return this.emptyState;
  }

  /** 当前会话列表数据（updatedAt 倒序），供 UI 渲染与测试。 */
  getSessionList(): SessionListItem[] {
    return this.sessionListModel.map((item) => ({ ...item }));
  }

  /** 新建会话并切换过去。等待进行中的切换和其他会话操作结束；切换时取消并落盘活动请求。 */
  createNewConversation(): Promise<boolean> {
    if (this.destroyed || this.shuttingDown) return Promise.resolve(false);
    return this.runSessionOp(async () => {
      if (!(await this.prepareSessionOp())) return false;
      const bridge = this.historyBridge;
      if (!bridge?.isAvailable()) {
        this.append("system", "聊天历史不可用，无法新建会话");
        return false;
      }
      const created = await bridge.createConversation({
        id: newConversationId(),
        title: DEFAULT_CONVERSATION_TITLE,
        provider: this.service.getProvider().id,
        model: this.service.getModel(),
      });
      if (this.destroyed) return false;
      if (!created.ok || !created.id) {
        this.append("system", `新建会话失败：${created.error ?? ""}`);
        this.refreshSessionList();
        return false;
      }
      this.refreshSessionList();
      const switched = await this.switchConversation(created.id);
      if (this.destroyed) return false;
      if (!switched) {
        this.append("system", "新会话已创建，但切换失败，请在会话列表中手动切换");
        return false;
      }
      this.closeSessionPanel();
      this.input?.focus();
      return true;
    });
  }

  /** 重命名。失败时数据库与内存都保持旧名称（由 bridge 回滚保证）。 */
  renameConversation(id: string, title: string): Promise<boolean> {
    if (this.destroyed || this.shuttingDown) return Promise.resolve(false);
    return this.runSessionOp(async () => {
      if (!(await this.prepareSessionOp())) return false;
      const bridge = this.historyBridge;
      if (!bridge?.isAvailable()) return false;
      const res = await bridge.renameConversation(id, title);
      if (this.destroyed) return false;
      if (!res.ok) this.append("system", `重命名失败：${res.error ?? ""}`);
      this.refreshSessionList();
      return res.ok;
    });
  }

  /**
   * 删除会话（不含确认对话框，确认在点击处理里）。
   * 删除活动会话：先取消活动请求并确认终态落盘，失败则不删除；
   * 删除后切到最近的剩余会话，没有剩余则进入空状态，不自动创建会话。
   */
  deleteConversation(id: string): Promise<boolean> {
    if (this.destroyed || this.shuttingDown) return Promise.resolve(false);
    return this.runSessionOp(async () => {
      if (!(await this.prepareSessionOp())) return false;
      const bridge = this.historyBridge;
      if (!bridge?.isAvailable()) return false;
      if (!bridge.getConversationById(id)) {
        this.refreshSessionList();
        return false;
      }
      const wasActive = bridge.getActiveConversationId() === id;
      if (wasActive && !(await this.cancelActiveRequestAndPersist())) {
        this.append("system", "生成中的请求终态未能保存，会话未删除");
        return false;
      }
      if (this.destroyed) return false;
      const res = await bridge.deleteConversation(id);
      if (this.destroyed) return false;
      if (!res.ok) {
        this.append("system", `删除失败：${res.error ?? ""}`);
        this.refreshSessionList();
        return false;
      }
      if (wasActive) {
        let next: ReturnType<ChatHistoryBridge["getLatestConversation"]> = null;
        try {
          next = bridge.getLatestConversation();
        } catch {
          next = null;
        }
        const switched = next ? await this.switchConversation(next.id) : false;
        if (!switched && !this.destroyed) await this.enterEmptyState();
      }
      this.refreshSessionList();
      return true;
    });
  }

  /** 进入空状态：清空 UI 与 AI 上下文，活动会话置空，禁止发送。不创建会话。 */
  async enterEmptyState(): Promise<boolean> {
    if (this.destroyed || this.shuttingDown) return false;
    if (!(await this.cancelActiveRequestAndPersist())) {
      this.append("system", "生成中的请求终态未能保存，未进入空状态");
      return false;
    }
    if (this.destroyed) return false;
    this.uiGeneration++;
    this.uiEpoch++;
    this.clearHistoryDisplay();
    try {
      this.service.loadHistory?.([]);
    } catch {
      /* 请求已取消，装载空上下文失败时 UI 仍为空，下次装载会覆盖 */
    }
    try {
      this.historyBridge?.setActiveConversation(null);
    } catch {
      /* ignore */
    }
    removeLastConversationId();
    this.currentBubble = null;
    this.pendingText = "";
    this.sendBubblesCreated = false;
    this.setEmptyState(true);
    this.refreshSessionList();
    return true;
  }

  /** 重新读取并渲染会话列表。销毁后不更新 DOM。 */
  refreshSessionList(): void {
    if (this.destroyed) return;
    const bridge = this.historyBridge;
    let model: SessionListItem[] = [];
    let activeTitle = "";
    if (bridge?.isAvailable()) {
      try {
        const activeId = bridge.getActiveConversationId();
        model = bridge.listConversations().map((c) => {
          let preview = "";
          try {
            preview = bridge.getConversationPreview(c.id);
          } catch {
            preview = "";
          }
          if (c.id === activeId) activeTitle = c.title;
          return { id: c.id, title: c.title, preview, updatedAt: c.updatedAt, active: c.id === activeId };
        });
      } catch {
        model = [];
      }
    }
    this.sessionListModel = model;
    if (this.sessionTitleEl) this.sessionTitleEl.textContent = activeTitle || (this.emptyState ? "无会话" : "新会话");
    this.renderSessionList();
  }

  private renderSessionList(): void {
    const list = this.sessionList;
    if (!list || this.destroyed) return;
    list.innerHTML = "";
    if (typeof (list as HTMLElement & { replaceChildren?: () => void }).replaceChildren === "function") {
      (list as HTMLElement & { replaceChildren: () => void }).replaceChildren();
    }
    if (!this.sessionListModel.length) {
      const empty = document.createElement("div");
      empty.className = "chat-session-empty";
      empty.textContent = "暂无会话";
      list.appendChild(empty);
      return;
    }
    for (const item of this.sessionListModel) {
      const row = document.createElement("div");
      row.className = item.active ? "chat-session-item active" : "chat-session-item";
      const main = document.createElement("div");
      main.className = "chat-session-main";
      const title = document.createElement("div");
      title.className = "chat-session-name";
      title.textContent = item.title;
      const meta = document.createElement("div");
      meta.className = "chat-session-meta";
      meta.textContent = `${formatSessionTime(item.updatedAt)}${item.preview ? " · " + item.preview : ""}`;
      main.appendChild(title);
      main.appendChild(meta);
      const renameBtn = document.createElement("button");
      renameBtn.className = "chat-session-btn no-drag";
      renameBtn.textContent = "✎";
      renameBtn.title = "重命名";
      const delBtn = document.createElement("button");
      delBtn.className = "chat-session-btn no-drag danger";
      delBtn.textContent = "🗑";
      delBtn.title = "删除";
      if (typeof main.addEventListener === "function") {
        main.addEventListener("click", () => {
          void this.switchConversation(item.id);
          this.closeSessionPanel();
        });
        renameBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          void this.showSessionDialog({ mode: "rename", title: item.title }).then((next) => {
            if (next !== null) void this.renameConversation(item.id, next);
          });
        });
        delBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          void this.showSessionDialog({ mode: "delete", title: item.title }).then((confirmed) => {
            if (confirmed !== null) void this.deleteConversation(item.id);
          });
        });
      }
      row.appendChild(main);
      row.appendChild(renameBtn);
      row.appendChild(delBtn);
      list.appendChild(row);
    }
  }

  private showSessionDialog(options: { mode: "rename" | "delete"; title: string }): Promise<string | null> {
    if (this.destroyed || this.shuttingDown) return Promise.resolve(null);
    if (!this.sessionDialog || !this.sessionDialogTitle || !this.sessionDialogMessage || !this.sessionDialogConfirm) return Promise.resolve(null);
    if (this.dialogResolver) this.resolveSessionDialog(null);
    const renaming = options.mode === "rename";
    this.sessionDialogTitle.textContent = renaming ? "重命名会话" : "删除会话";
    this.sessionDialogMessage.textContent = renaming ? "请输入新的会话名称。" : `确定删除「${options.title}」及其全部消息吗？此操作不可恢复。`;
    if (this.sessionDialogInput) {
      this.sessionDialogInput.hidden = !renaming;
      this.sessionDialogInput.value = renaming ? options.title : "";
      this.sessionDialogInput.maxLength = 60;
      this.sessionDialogInput.setAttribute("aria-label", "会话名称");
    }
    this.sessionDialogConfirm.textContent = renaming ? "保存" : "删除";
    this.sessionDialogConfirm.classList.toggle("danger", !renaming);
    this.sessionDialog.classList.remove("hidden");
    this.sessionDialog.setAttribute("aria-hidden", "false");
    if (renaming) this.sessionDialogInput?.focus(); else this.sessionDialogCancel?.focus();
    return new Promise((resolve) => { this.dialogResolver = resolve; });
  }

  private resolveSessionDialog(value: string | null): void {
    const resolve = this.dialogResolver;
    if (!resolve) return;
    this.dialogResolver = null;
    this.sessionDialog?.classList.add("hidden");
    this.sessionDialog?.setAttribute("aria-hidden", "true");
    resolve(value);
  }

  private toggleSessionPanel(): void {
    if (this.destroyed || this.shuttingDown || !this.sessionPanel) return;
    if (this.sessionPanel.classList.contains("hidden")) {
      this.refreshSessionList();
      this.sessionPanel.classList.remove("hidden");
    } else {
      this.sessionPanel.classList.add("hidden");
    }
  }

  private closeSessionPanel(): void {
    this.sessionPanel?.classList.add("hidden");
  }

  private setEmptyState(flag: boolean): void {
    this.emptyState = flag;
    if (this.destroyed) return;
    if (flag) this.emptyEl?.classList.remove("hidden");
    else this.emptyEl?.classList.add("hidden");
    if (this.input) (this.input as HTMLInputElement).disabled = flag;
    if (this.sendBtn) (this.sendBtn as HTMLButtonElement).disabled = flag;
  }

  /** 新建 / 重命名 / 删除 串行，且与发送互斥（handleSend 会等待）。 */
  private runSessionOp<T>(fn: () => Promise<T>): Promise<T> {
    this.sessionOpCount++;
    const run = this.sessionOpTail.then(fn);
    this.sessionOpTail = run.then(
      () => undefined,
      () => undefined
    );
    return run.finally(() => {
      this.sessionOpCount--;
      if (this.sessionOpCount === 0) {
        const waiters = this.sessionOpWaiters.splice(0);
        for (const w of waiters) w();
      }
    });
  }

  private waitSessionOpsIdle(): Promise<void> {
    if (this.sessionOpCount === 0) return Promise.resolve();
    return new Promise((resolve) => this.sessionOpWaiters.push(resolve));
  }

  /** 操作前：等历史就绪、恢复完成、切换空闲。返回 false 表示不能继续。 */
  private async prepareSessionOp(): Promise<boolean> {
    if (this.destroyed || this.shuttingDown) return false;
    if (this.historyAttach.state === "initializing") {
      await this.historyAttach.ready;
      this.historyBridge = this.historyAttach.bridge;
    }
    if (this.destroyed || this.shuttingDown) return false;
    if (this.restorePromise) {
      try {
        await this.restorePromise;
      } catch {
        /* 恢复失败由恢复路径自己报告 */
      }
    }
    await this.switcher.waitIdle();
    return !this.destroyed && !this.shuttingDown;
  }

  /** 取消活动请求并确认终态落盘。无活动请求返回 true；落盘失败返回 false 且保留关联。 */
  private async cancelActiveRequestAndPersist(): Promise<boolean> {
    const requestId = this.activePersistRequestId;
    if (!requestId && !this.service.hasActiveRequest?.()) return true;
    // 使旧请求的迟到回调失效（与 SessionSwitchCoordinator.onSwitchStart 一致）
    this.uiGeneration++;
    this.uiEpoch++;
    const text = this.pendingText;
    this.service.cancel("replace");
    if (!requestId) return true;
    return this.finishPersist(requestId, "cancelled", text);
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
    if (this.destroyed || this.shuttingDown) return;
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

  private startSend(): void {
    if (this.destroyed || this.shuttingDown) return;
    const task = this.handleSend();
    this.sendTasks.add(task);
    void task.catch((err) => {
      if (!this.destroyed) this.append("system", `发送任务异常：${String(err)}`);
    }).finally(() => this.sendTasks.delete(task));
  }

  private async handleSend(): Promise<void> {
    if (this.destroyed || this.shuttingDown) return;
    const text = this.input.value.trim();
    if (!text) return;
    if (this.emptyState) {
      this.append("system", "当前没有会话，请先新建会话");
      return;
    }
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
    if (this.sessionOpCount > 0) {
      await this.waitSessionOpsIdle();
      if (!isMine()) return;
      if (this.switcher.isBusy()) {
        await this.switcher.waitIdle();
        if (!isMine()) return;
      }
    }
    if (this.emptyState) {
      // 等待期间会话被删光：不自动创建会话，保留用户输入
      this.input.value = text;
      this.append("system", "当前没有会话，请先新建会话");
      return;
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
      this.refreshSessionList();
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

  private finishPersist(requestId: string, status: "complete" | "cancelled" | "error", content: string): Promise<boolean> {
    const task = this.performFinishPersist(requestId, status, content);
    this.persistTasks.add(task);
    void task.finally(() => this.persistTasks.delete(task));
    return task;
  }

  private async performFinishPersist(requestId: string, status: "complete" | "cancelled" | "error", content: string): Promise<boolean> {
    if (!this.historyBridge) return false;
    // 允许 hide/onCancel 与其他路径并发；以 bridge 幂等为准，不因 active 不一致而跳过已登记轮次
    try {
      const ok = await this.historyBridge.finishTurn(requestId, status, content);
      // 只有确认终态写入成功才清除关联；失败保留以便重试
      if (ok && this.activePersistRequestId === requestId) {
        this.activePersistRequestId = null;
      }
      if (ok) this.refreshSessionList();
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
        this.refreshSessionList();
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
      this.refreshSessionList();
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

  private waitForShutdown<T>(task: Promise<T>, label: string, timeoutMs = this.shutdownWaitTimeoutMs): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = window.setTimeout(() => {
        reject(new ChatPanelShutdownError("timeout", `等待${label}超时，应用保持运行`));
      }, timeoutMs);
      task.then(
        (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        (error) => {
          clearTimeout(timer);
          reject(error);
        }
      );
    });
  }

  /**
   * 应用级受控关闭：拒绝新发送，取消当前请求，等待发送与终态持久化，
   * 最后关闭唯一 Bridge。任何一步失败都会拒绝完成，调用方不得退出进程。
   */
  shutdown(): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    if (this.destroyed) return Promise.resolve();
    this.shuttingDown = true;
    this.panel.classList.add("hidden");
    this.uiGeneration++;
    this.uiEpoch++;
    this.resolveSessionDialog(null);
    this.service.cancel("destroy");

    const task = (async () => {
      // 初始化失败或尚未附加唯一 Bridge 时，无法证明聊天历史已安全持久化；必须 fail closed。
      if (this.historyAttach.state === "initializing") {
        await this.waitForShutdown(this.historyAttach.ready, "聊天历史初始化");
      }
      if (
        this.historyAttach.state !== "available" ||
        !this.historyBridge ||
        !this.historyBridge.isAvailable()
      ) {
        throw new ChatPanelShutdownError(
          "persistence",
          "聊天历史初始化失败或 Bridge 不可用，无法确认数据安全，已阻止退出"
        );
      }

      // 先排空已接受的恢复与会话切换/管理操作，避免 Bridge 在操作中途关闭。
      if (this.restorePromise) await this.waitForShutdown(this.restorePromise, "历史恢复");
      if (this.switcher.isBusy()) await this.waitForShutdown(this.switcher.waitIdle(), "会话切换");
      if (this.sessionOpCount > 0) await this.waitForShutdown(this.waitSessionOpsIdle(), "会话管理操作");

      // handleSend 可能仍在等待恢复、会话操作或 beginTurn；必须等它自行完成补偿。
      while (this.sendTasks.size > 0) {
        await this.waitForShutdown(Promise.all(Array.from(this.sendTasks)), "聊天请求");
      }

      if (this.activePersistRequestId) {
        const ok = await this.finishPersist(
          this.activePersistRequestId,
          "cancelled",
          this.pendingText
        );
        if (!ok) throw new ChatPanelShutdownError("persistence", "当前聊天轮次的终态未能确认写入，已阻止退出");
      }

      // 等待 onDone/onError/onCancel 已经启动的终态保存任务。
      while (this.persistTasks.size > 0) {
        const results = await this.waitForShutdown(Promise.all(Array.from(this.persistTasks)), "终态持久化");
        if (results.some((ok) => !ok)) {
          throw new ChatPanelShutdownError("persistence", "存在未确认成功的聊天终态写入，已阻止退出");
        }
      }

      if (this.historyBridge) {
        if (!this.historyBridge.isAvailable()) {
          throw new ChatPanelShutdownError("persistence", "聊天历史 Bridge 不可用或状态不一致，已阻止退出");
        }
        try {
          await this.historyBridge.close();
        } catch (error) {
          throw new ChatPanelShutdownError("close", `关闭聊天历史 Bridge 失败：${String(error)}`);
        }
      }

      this.destroy();
    })();

    this.shutdownPromise = task.catch((err) => {
      this.shutdownPromise = null;
      throw err;
    });
    return this.shutdownPromise;
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.resolveSessionDialog(null);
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
    this.newBtn?.removeEventListener("click", this.onNewClick);
    this.emptyNewBtn?.removeEventListener("click", this.onNewClick);
    this.sessionToggleBtn?.removeEventListener("click", this.onToggleSessions);
    if (this.sessionList) this.sessionList.innerHTML = "";
  }
}
