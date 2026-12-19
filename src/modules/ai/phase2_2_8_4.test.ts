// @ts-nocheck
// Phase 2.2.8.4 真实 CSP 配置验证
// 直接读取 src-tauri/tauri.conf.json，不使用硬编码 CSP 列表作为依据。
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isCspAllowed, loadOllamaConfig, saveOllamaConfig, DEFAULT_OLLAMA_URL, CSP_ALLOWED_URLS } from "./ollamaConfig";

function assert(cond: boolean, msg: string): void {
  if (!cond) throw new Error("FAIL: " + msg);
  console.log("PASS:", msg);
}

// 读取真实 tauri.conf.json
const confPath = join(process.cwd(), "src-tauri", "tauri.conf.json");
const conf = JSON.parse(readFileSync(confPath, "utf8"));
const csp = conf.app.security.csp as string;
assert(typeof csp === "string" && csp.length > 0, "read real CSP from tauri.conf.json");

const connectSrc = csp.split(";").map((s) => s.trim()).find((s) => s.startsWith("connect-src")) ?? "";
const urls = connectSrc.match(/https?:\/\/[^\s;]+/g) ?? [];
// Ollama 相关：端口 11434
const cspOllama = urls.filter((u) => u.includes(":11434"));

// 双向精确比较
assert(cspOllama.length === CSP_ALLOWED_URLS.length, "CSP Ollama count matches whitelist");
for (const u of cspOllama) {
  assert(CSP_ALLOWED_URLS.includes(u), `CSP URL ${u} is in whitelist`);
  assert(isCspAllowed(u), `isCspAllowed(${u})`);
}
for (const u of CSP_ALLOWED_URLS) {
  assert(cspOllama.includes(u), `whitelist ${u} is in real CSP`);
}

// 模拟差异检测：构造一个多一个 URL 的集合应不相等
const extra = [...CSP_ALLOWED_URLS, "http://10.0.0.5:11434"];
assert(extra.length !== cspOllama.length, "extra URL would fail length check");
const missing = CSP_ALLOWED_URLS.slice(0, -1);
assert(missing.length !== cspOllama.length, "missing URL would fail length check");

// 协议/端口不一致
assert(!isCspAllowed("https://192.168.250.116:11434"), "reject https");
assert(!isCspAllowed("http://192.168.250.116:12345"), "reject wrong port");
assert(!isCspAllowed("http://localhost:11434"), "reject localhost");

// 配置保存安全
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
const orig = globalThis.localStorage;
globalThis.localStorage = fakeStorage;

try {
  // 先保存合法配置
  assert(saveOllamaConfig({ baseUrl: DEFAULT_OLLAMA_URL, model: "qwen" }) === true, "save valid");
  let cfg = loadOllamaConfig();
  assert(cfg.baseUrl === DEFAULT_OLLAMA_URL && cfg.model === "qwen", "load after valid save");

  // 拒绝非法地址，不覆盖
  assert(saveOllamaConfig({ baseUrl: "javascript:alert(1)", model: "bad" }) === false, "reject invalid");
  cfg = loadOllamaConfig();
  assert(cfg.baseUrl === DEFAULT_OLLAMA_URL && cfg.model === "qwen", "invalid did not overwrite");

  // 拒绝非白名单
  assert(saveOllamaConfig({ baseUrl: "http://10.0.0.5:11434", model: "bad" }) === false, "reject non-whitelist");
  cfg = loadOllamaConfig();
  assert(cfg.baseUrl === DEFAULT_OLLAMA_URL && cfg.model === "qwen", "non-whitelist did not overwrite");

  // 损坏 JSON 回退
  mem["yura-ollama-config"] = "{ broken";
  cfg = loadOllamaConfig();
  assert(cfg.baseUrl === DEFAULT_OLLAMA_URL, "corrupt JSON falls back");
} finally {
  globalThis.localStorage = orig;
}

console.log("all phase 2.2.8.4 tests passed");
