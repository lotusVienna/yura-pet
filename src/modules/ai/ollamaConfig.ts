/** Ollama 配置持久化（localStorage，无敏感信息） */

export const DEFAULT_OLLAMA_URL = "http://192.168.250.116:11434";
const KEY = "yura-ollama-config";

/** 与 tauri.conf.json connect-src 严格一致的完整 URL 白名单 */
export const CSP_ALLOWED_URLS = [
  "http://127.0.0.1:11434",
  "http://192.168.250.116:11434",
];

export interface OllamaConfig {
  baseUrl: string;
  model: string;
}

export function loadOllamaConfig(): OllamaConfig {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return { baseUrl: DEFAULT_OLLAMA_URL, model: "" };
    const parsed = JSON.parse(raw) as Partial<OllamaConfig>;
    const candidate = typeof parsed.baseUrl === "string" ? parsed.baseUrl : "";
    const v = validateOllamaUrl(candidate);
    const baseUrl = v.ok && isCspAllowed(v.normalized) ? v.normalized : DEFAULT_OLLAMA_URL;
    return {
      baseUrl,
      model: typeof parsed.model === "string" ? parsed.model : "",
    };
  } catch {
    return { baseUrl: DEFAULT_OLLAMA_URL, model: "" };
  }
}

export function saveOllamaConfig(cfg: OllamaConfig): boolean {
  const v = validateOllamaUrl(cfg.baseUrl);
  if (!v.ok || !isCspAllowed(v.normalized)) return false;
  try {
    localStorage.setItem(KEY, JSON.stringify({ baseUrl: v.normalized, model: cfg.model }));
    return true;
  } catch {
    return false;
  }
}

export function isCspAllowed(url: string): boolean {
  const v = validateOllamaUrl(url);
  if (!v.ok) return false;
  return CSP_ALLOWED_URLS.includes(v.normalized);
}

export function validateOllamaUrl(url: string): { ok: true; normalized: string } | { ok: false; error: string } {
  const trimmed = url.trim().replace(/\/+$/, "");
  if (!trimmed) return { ok: false, error: "地址不能为空" };
  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    return { ok: false, error: "无效 URL" };
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    return { ok: false, error: "仅允许 http/https" };
  }
  if (u.username || u.password) {
    return { ok: false, error: "URL 不得包含用户名或密码" };
  }
  if (u.search || u.hash) {
    return { ok: false, error: "URL 不得包含 query 或 fragment" };
  }
  if (u.pathname && u.pathname !== "/") {
    return { ok: false, error: "URL 不得包含路径（避免与 /api 重复拼接）" };
  }
  if (!u.hostname || u.hostname.includes(" ")) {
    return { ok: false, error: "无效 hostname" };
  }
  if (u.port) {
    const p = Number(u.port);
    if (!Number.isInteger(p) || p < 1 || p > 65535) {
      return { ok: false, error: "端口范围无效" };
    }
  }
  return { ok: true, normalized: trimmed };
}
