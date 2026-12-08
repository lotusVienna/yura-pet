// Phase 2.2.8.5 配置保存原子性测试
import { saveOllamaConfig, loadOllamaConfig, DEFAULT_OLLAMA_URL } from "./ollamaConfig";
import { OllamaProvider } from "./ollamaProvider";

function assert(cond: boolean, msg: string): void {
  if (!cond) throw new Error("FAIL: " + msg);
  console.log("PASS:", msg);
}

// 模拟 setItem 抛异常
const mem: Record<string, string> = {};
const throwingStorage = {
  getItem: (k: string) => mem[k] ?? null,
  setItem: (_k: string, _v: string) => {
    throw new Error("quota exceeded");
  },
  removeItem: (k: string) => {
    delete mem[k];
  },
};
// @ts-ignore
const orig = globalThis.localStorage;
// @ts-ignore
globalThis.localStorage = throwingStorage;

try {
  // 预先写入合法配置（直接写 mem，绕过 setItem）
  mem["yura-ollama-config"] = JSON.stringify({ baseUrl: "http://127.0.0.1:11434", model: "qwen" });

  const provider = new OllamaProvider("http://127.0.0.1:11434");
  const before = provider.getBaseUrl();

  // 保存失败
  const ok = saveOllamaConfig({ baseUrl: DEFAULT_OLLAMA_URL, model: "other" });
  assert(ok === false, "save returns false on storage error");

  // 原配置未被覆盖（setItem 抛出，mem 不变）
  const cfg = loadOllamaConfig();
  assert(cfg.baseUrl === "http://127.0.0.1:11434", "original config preserved");
  assert(cfg.model === "qwen", "original model preserved");

  // 按正确顺序：失败则不改 Provider
  if (ok) provider.setBaseUrl(DEFAULT_OLLAMA_URL);
  assert(provider.getBaseUrl() === before, "provider unchanged after failed save");

  // 恢复默认同样：失败不改 Provider
  const resetOk = saveOllamaConfig({ baseUrl: DEFAULT_OLLAMA_URL, model: provider.getBaseUrl() });
  assert(resetOk === false, "reset save also fails");
  if (resetOk) provider.setBaseUrl(DEFAULT_OLLAMA_URL);
  assert(provider.getBaseUrl() === before, "provider unchanged after failed reset");
} finally {
  // @ts-ignore
  globalThis.localStorage = orig;
}

console.log("all phase 2.2.8.5 tests passed");
