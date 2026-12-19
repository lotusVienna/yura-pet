// Phase 2.2.8 Ollama 配置测试
import { validateOllamaUrl, DEFAULT_OLLAMA_URL } from "./ollamaConfig";

function assert(cond: boolean, msg: string): void {
  if (!cond) throw new Error("FAIL: " + msg);
  console.log("PASS:", msg);
}

// 默认地址
assert(DEFAULT_OLLAMA_URL === "http://192.168.250.116:11434", "default URL");

// 正常 URL
let r = validateOllamaUrl("http://192.168.250.116:11434");
assert(r.ok && r.normalized === "http://192.168.250.116:11434", "normal URL");

// 末尾斜杠
r = validateOllamaUrl("http://192.168.250.116:11434/");
assert(r.ok && r.normalized === "http://192.168.250.116:11434", "trailing slash");

// 多斜杠
r = validateOllamaUrl("http://192.168.250.116:11434///");
assert(r.ok && r.normalized === "http://192.168.250.116:11434", "multi trailing slash");

// 非法协议
r = validateOllamaUrl("javascript:alert(1)");
assert(!r.ok, "reject javascript");

r = validateOllamaUrl("file:///etc/passwd");
assert(!r.ok, "reject file");

// 用户名密码
r = validateOllamaUrl("http://user:pass@192.168.250.116:11434");
assert(!r.ok, "reject userinfo");

// 空
r = validateOllamaUrl("   ");
assert(!r.ok, "reject empty");

// HTTPS
r = validateOllamaUrl("https://example.com:11434/");
assert(r.ok && r.normalized === "https://example.com:11434", "https ok");

console.log("all ollama config tests passed");
