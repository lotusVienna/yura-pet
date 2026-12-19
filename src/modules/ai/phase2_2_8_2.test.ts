// Phase 2.2.8.2 CSP 白名单严格匹配测试
import { isCspAllowed, loadOllamaConfig, DEFAULT_OLLAMA_URL, CSP_ALLOWED_URLS } from "./ollamaConfig";

function assert(cond: boolean, msg: string): void {
  if (!cond) throw new Error("FAIL: " + msg);
  console.log("PASS:", msg);
}

// 允许的完整 URL
assert(isCspAllowed("http://127.0.0.1:11434"), "allow 127.0.0.1:11434");
assert(isCspAllowed("http://192.168.250.116:11434"), "allow remote default");
assert(!isCspAllowed("http://localhost:11434"), "reject localhost (not in CSP)");

// 协议不匹配
assert(!isCspAllowed("https://192.168.250.116:11434"), "reject https");

// 端口不匹配
assert(!isCspAllowed("http://192.168.250.116:12345"), "reject wrong port");
assert(!isCspAllowed("http://127.0.0.1:8080"), "reject 8080");

// 其他 IP
assert(!isCspAllowed("http://10.0.0.5:11434"), "reject other IP");
assert(!isCspAllowed("http://192.168.100.160:11434"), "reject other LAN");

// 白名单与 CSP 常量一致
assert(CSP_ALLOWED_URLS.length === 2, "exactly 2 allowed URLs");
assert(CSP_ALLOWED_URLS.includes(DEFAULT_OLLAMA_URL), "default is in whitelist");

// 加载损坏 JSON 回退（模拟）
const original = globalThis.localStorage;
try {
  // 无 localStorage 时回退
  // @ts-ignore
  globalThis.localStorage = undefined;
  const cfg = loadOllamaConfig();
  assert(cfg.baseUrl === DEFAULT_OLLAMA_URL, "fallback when no storage");
} finally {
  globalThis.localStorage = original;
}

console.log("all phase 2.2.8.2 tests passed");
