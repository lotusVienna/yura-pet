// Phase 2.2.8.3 CSP 与代码白名单一致性测试
import { isCspAllowed, loadOllamaConfig, saveOllamaConfig, DEFAULT_OLLAMA_URL, CSP_ALLOWED_URLS } from "./ollamaConfig";

function assert(cond: boolean, msg: string): void {
  if (!cond) throw new Error("FAIL: " + msg);
  console.log("PASS:", msg);
}

// 与 src-tauri/tauri.conf.json connect-src 中 Ollama 相关条目严格一致
// 若修改 CSP，必须同步更新此列表与 CSP_ALLOWED_URLS
const CSP_OLLAMA_ENTRIES = [
  "http://127.0.0.1:11434",
  "http://192.168.250.116:11434",
];

// 每个白名单 URL 必须在预期 CSP 条目中
for (const url of CSP_ALLOWED_URLS) {
  assert(CSP_OLLAMA_ENTRIES.includes(url), `whitelist ${url} is in CSP entries`);
  assert(isCspAllowed(url), `isCspAllowed(${url})`);
}

// 每个 CSP Ollama 条目必须在白名单
for (const u of CSP_OLLAMA_ENTRIES) {
  assert(CSP_ALLOWED_URLS.includes(u), `CSP entry ${u} is in whitelist`);
}

// 不允许额外协议/端口/IP/localhost
assert(!isCspAllowed("https://192.168.250.116:11434"), "reject https");
assert(!isCspAllowed("http://192.168.250.116:12345"), "reject wrong port");
assert(!isCspAllowed("http://10.0.0.5:11434"), "reject other IP");
assert(!isCspAllowed("http://localhost:11434"), "reject localhost (not in CSP)");

assert(CSP_ALLOWED_URLS.length === CSP_OLLAMA_ENTRIES.length, "sizes match");

// 配置测试
const mem: Record<string, string> = {};
const fakeStorage = {
  getItem: (k: string) => mem[k] ?? null,
  setItem: (k: string, v: string) => {
    mem[k] = v;
  },
  removeItem: (k: string) => {
    delete mem[k];
  },
};
// @ts-ignore
const orig = globalThis.localStorage;
// @ts-ignore
globalThis.localStorage = fakeStorage;

try {
  mem["yura-ollama-config"] = "{ broken";
  let cfg = loadOllamaConfig();
  assert(cfg.baseUrl === DEFAULT_OLLAMA_URL, "corrupt JSON falls back");

  mem["yura-ollama-config"] = JSON.stringify({ baseUrl: "http://10.0.0.5:11434", model: "qwen" });
  cfg = loadOllamaConfig();
  assert(cfg.baseUrl === DEFAULT_OLLAMA_URL, "non-whitelist falls back");
  assert(cfg.model === "qwen", "model preserved on fallback");

  saveOllamaConfig({ baseUrl: DEFAULT_OLLAMA_URL, model: "llama3.2" });
  cfg = loadOllamaConfig();
  assert(cfg.baseUrl === DEFAULT_OLLAMA_URL && cfg.model === "llama3.2", "save then load consistent");
} finally {
  // @ts-ignore
  globalThis.localStorage = orig;
}

console.log("all phase 2.2.8.3 tests passed");
