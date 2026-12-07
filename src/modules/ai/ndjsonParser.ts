/** Ollama NDJSON 流式解析器 */

export interface NdjsonResult {
  content: string;
  done: boolean;
  error?: string;
}

export class NdjsonParser {
  private decoder = new TextDecoder("utf-8", { fatal: false });
  private buffer = "";

  push(chunk: Uint8Array): NdjsonResult[] {
    this.buffer += this.decoder.decode(chunk, { stream: true });
    return this.drain();
  }

  finish(): NdjsonResult[] {
    this.buffer += this.decoder.decode();
    const results = this.drain();
    const rest = this.buffer.trim();
    this.buffer = "";
    if (rest) {
      const parsed = this.parseLine(rest);
      if (parsed) results.push(parsed);
      else results.push({ content: "", done: false, error: "incomplete or invalid JSON at EOF" });
    }
    return results;
  }

  private drain(): NdjsonResult[] {
    const results: NdjsonResult[] = [];
    const lines = this.buffer.split(/\r?\n/);
    this.buffer = lines.pop() ?? "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const parsed = this.parseLine(trimmed);
      if (parsed) results.push(parsed);
      else results.push({ content: "", done: false, error: "invalid JSON or schema in stream" });
    }
    return results;
  }

  private parseLine(line: string): NdjsonResult | null {
    try {
      const obj = JSON.parse(line);
      if (typeof obj !== "object" || obj === null || Array.isArray(obj)) return null;
      if (typeof obj.error === "string") {
        return { content: "", done: true, error: obj.error };
      }
      // 正常消息必须有 message 对象
      if (!obj.message || typeof obj.message !== "object") return null;
      if (typeof obj.message.content !== "string") return null;
      if (typeof obj.done !== "boolean") return null;
      return { content: obj.message.content, done: obj.done };
    } catch {
      return null;
    }
  }
}
