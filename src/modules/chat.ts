import { ChatService } from "./ai/chatService";
import { OllamaProvider, isEmbeddingModel } from "./ai/ollamaProvider";
import { loadOllamaConfig, saveOllamaConfig } from "./ai/ollamaConfig";

export interface ChatMessage {
  role: "user" | "assistant" | "system";
  content: string;
  timestamp: number;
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

  constructor(service?: ChatService) {
    const cfg = loadOllamaConfig();
    const provider = new OllamaProvider(cfg.baseUrl);
    this.service = service ?? new ChatService(provider, cfg.model || "llama3.2");
    if (cfg.model) this.service.setModel(cfg.model);
    this.panel = document.getElementById("chat-panel") as HTMLElement;
    this.log = document.getElementById("chat-log") as HTMLElement;
    this.input = document.getElementById("chat-input") as HTMLInputElement;
    this.sendBtn = document.getElementById("chat-send");
    this.stopBtn = document.getElementById("chat-stop");
    this.closeBtn = document.getElementById("chat-close");
    this.modelSelect = document.getElementById("chat-model") as HTMLSelectElement | null;
    this.statusEl = document.getElementById("chat-status");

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

  async show(): Promise<void> {
    if (this.destroyed) return;
    this.panel.classList.remove("hidden");
    this.input?.focus();
    await this.refreshStatus();
  }

  hide(): void {
    if (this.destroyed) return;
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
    this.append("user", text);
    this.input.value = "";

    const gen = ++this.uiGeneration;
    this.currentBubble = this.createBubble("assistant", "");
    this.pendingText = "";
    const requestId = `chat-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

    const isMine = () => !this.destroyed && this.uiGeneration === gen;

    await this.service.send(text, {
      requestId,
      onChunk: (full) => {
        if (!isMine()) return;
        this.pendingText = full;
        this.scheduleFlush();
      },
      onDone: () => {
        if (!isMine()) return;
        this.flush();
      },
      onError: (err) => {
        if (!isMine()) return;
        this.flush();
        this.append("system", `错误：${err.message}`);
      },
      onCancel: () => {
        if (!isMine()) return;
        this.flush();
        this.append("system", "已停止生成");
      },
    });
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
    this.service.cancel("destroy");
    if (this.flushTimer !== null) clearTimeout(this.flushTimer);
    this.sendBtn?.removeEventListener("click", this.onSendClick);
    this.stopBtn?.removeEventListener("click", this.onStopClick);
    this.input?.removeEventListener("keydown", this.onInputKey);
    this.closeBtn?.removeEventListener("click", this.onCloseClick);
    this.modelSelect?.removeEventListener("change", this.onModelChange);
  }
}
