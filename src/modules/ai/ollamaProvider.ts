import type { AIMessage, AIProvider, ChatOptions, StreamChunk } from "./types";
import { NdjsonParser } from "./ndjsonParser";

export class TimeoutError extends Error {
  constructor(message = "请求超时") {
    super(message);
    this.name = "TimeoutError";
  }
}

export class StreamEndedError extends Error {
  constructor(message = "流意外结束") {
    super(message);
    this.name = "StreamEndedError";
  }
}

export class EmbeddingModelError extends Error {
  constructor(model: string) {
    super(`模型 ${model} 是 embedding 模型，不能作为聊天模型使用`);
    this.name = "EmbeddingModelError";
  }
}

/** Qwen3 聊天模型（排除 embedding）。仅匹配 qwen3 或 qwen3:tag，避免误判 qwen3-embedding。 */
export function isQwen3ChatModel(model: string): boolean {
  const n = model.trim().toLowerCase();
  if (!n || n.includes("embedding")) return false;
  return n === "qwen3" || n.startsWith("qwen3:");
}

export function isEmbeddingModel(model: string): boolean {
  return model.trim().toLowerCase().includes("embedding");
}

export function buildChatBody(model: string, messages: AIMessage[]): Record<string, unknown> {
  if (isEmbeddingModel(model)) throw new EmbeddingModelError(model);
  const body: Record<string, unknown> = { model, messages, stream: true };
  if (isQwen3ChatModel(model)) body.think = false;
  return body;
}
export class OllamaProvider implements AIProvider {
  id = "ollama";
  private baseUrl: string;

  constructor(baseUrl = "http://192.168.250.116:11434") {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
  }

  setBaseUrl(url: string): void {
    this.baseUrl = url.trim().replace(/\/+$/, "");
  }

  getBaseUrl(): string {
    return this.baseUrl;
  }

  async testConnection(): Promise<boolean> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 5000);
    try {
      const res = await fetch(`${this.baseUrl}/api/tags`, { method: "GET", signal: ctrl.signal });
      return res.ok;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  /** 带详细错误的连接测试 */
  async testConnectionDetail(): Promise<{ ok: boolean; message: string; modelCount?: number }> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    try {
      const res = await fetch(`${this.baseUrl}/api/tags`, { method: "GET", signal: ctrl.signal });
      if (!res.ok) return { ok: false, message: `HTTP ${res.status}` };
      const data = await res.json();
      const models = Array.isArray(data.models) ? data.models : null;
      if (!models) return { ok: false, message: "返回数据格式错误" };
      return { ok: true, message: `已连接，${models.length} 个模型`, modelCount: models.length };
    } catch (err) {
      const name = (err as Error).name;
      if (name === "AbortError") return { ok: false, message: "连接超时" };
      return { ok: false, message: `服务器无法访问：${String(err)}` };
    } finally {
      clearTimeout(timer);
    }
  }

  async listModels(): Promise<string[]> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    try {
      const res = await fetch(`${this.baseUrl}/api/tags`, { signal: ctrl.signal });
      if (!res.ok) throw new Error(`Ollama tags failed: ${res.status}`);
      const data = await res.json();
      return (data.models ?? []).map((m: { name: string }) => m.name);
    } finally {
      clearTimeout(timer);
    }
  }

  async chatStream(
    messages: AIMessage[],
    options: ChatOptions,
    onChunk: (chunk: StreamChunk) => void
  ): Promise<void> {
    const combined = new AbortController();
    const timeout = options.timeoutMs ?? 120_000;
    let timedOut = false;

    const onUserAbort = () => combined.abort();
    const onTimeout = () => {
      timedOut = true;
      combined.abort();
    };

    if (options.signal) {
      if (options.signal.aborted) combined.abort();
      else options.signal.addEventListener("abort", onUserAbort, { once: true });
    }
    const timer = setTimeout(onTimeout, timeout);

    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    let gotDone = false;

    try {
      const res = await fetch(`${this.baseUrl}/api/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(buildChatBody(options.model, messages)),
        signal: combined.signal,
      });

      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(`Ollama HTTP ${res.status}: ${text.slice(0, 200)}`);
      }
      if (!res.body) throw new Error("Ollama response has no body");

      const parser = new NdjsonParser();
      reader = res.body.getReader();
      while (true) {
        const result = await reader.read();
        if (result.done) {
          const finals = parser.finish();
          for (const r of finals) {
            if (r.error) throw new Error(r.error);
            if (r.done) gotDone = true;
            onChunk({ content: r.content, done: r.done });
          }
          break;
        }
        const results = parser.push(result.value);
        for (const r of results) {
          if (r.error) throw new Error(r.error);
          if (r.done) gotDone = true;
          onChunk({ content: r.content, done: r.done });
        }
      }

      if (!gotDone) throw new StreamEndedError();
    } catch (err) {
      if (timedOut && !(options.signal?.aborted)) throw new TimeoutError();
      throw err;
    } finally {
      clearTimeout(timer);
      if (options.signal) options.signal.removeEventListener("abort", onUserAbort);
      if (reader) {
        try {
          await reader.cancel();
        } catch {
          /* ignore */
        }
        try {
          reader.releaseLock();
        } catch {
          /* ignore */
        }
      }
    }
  }
}
