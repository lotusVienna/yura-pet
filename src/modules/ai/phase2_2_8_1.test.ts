// Phase 2.2.8.1 配置与校验测试
import { validateOllamaUrl, DEFAULT_OLLAMA_URL, isCspAllowed } from "./ollamaConfig";
import { OllamaProvider } from "./ollamaProvider";

function assert(cond: boolean, msg: string): void {
  if (!cond) throw new Error("FAIL: " + msg);
  console.log("PASS:", msg);
}

// 默认
assert(DEFAULT_OLLAMA_URL === "http://192.168.250.116:11434", "default URL");

// 正常
let r = validateOllamaUrl("http://192.168.250.116:11434");
assert(r.ok && r.normalized === "http://192.168.250.116:11434", "normal URL");

// 尾斜杠
r = validateOllamaUrl("http://192.168.250.116:11434/");
assert(r.ok && r.normalized === "http://192.168.250.116:11434", "trailing slash");

// query / fragment
r = validateOllamaUrl("http://192.168.250.116:11434?x=1");
assert(!r.ok, "reject query");
r = validateOllamaUrl("http://192.168.250.116:11434#frag");
assert(!r.ok, "reject fragment");

// 路径
r = validateOllamaUrl("http://192.168.250.116:11434/api");
assert(!r.ok, "reject path");

// 协议
r = validateOllamaUrl("javascript:alert(1)");
assert(!r.ok, "reject javascript");

// userinfo
r = validateOllamaUrl("http://u:p@192.168.250.116:11434");
assert(!r.ok, "reject userinfo");

// 端口
r = validateOllamaUrl("http://192.168.250.116:99999");
assert(!r.ok, "reject bad port");

// CSP 白名单（完整 URL）
assert(isCspAllowed("http://192.168.250.116:11434"), "csp allows default");
assert(isCspAllowed("http://127.0.0.1:11434"), "csp allows localhost");
assert(!isCspAllowed("http://10.0.0.5:11434"), "csp rejects other host");
assert(!isCspAllowed("https://192.168.250.116:11434"), "csp rejects https");
assert(!isCspAllowed("http://192.168.250.116:12345"), "csp rejects wrong port");

// 临时 Provider 不改变正式实例
const official = new OllamaProvider(DEFAULT_OLLAMA_URL);
const temp = new OllamaProvider("http://127.0.0.1:11434");
assert(official.getBaseUrl() === DEFAULT_OLLAMA_URL, "official unchanged by temp");
assert(temp.getBaseUrl() === "http://127.0.0.1:11434", "temp has its own url");

console.log("all phase 2.2.8.1 tests passed");
