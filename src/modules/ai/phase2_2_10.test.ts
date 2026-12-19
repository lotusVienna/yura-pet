// @ts-nocheck
// Phase 2.2.10 Qwen3 think:false 请求构造测试
import { OllamaProvider, buildChatBody, isQwen3ChatModel, isEmbeddingModel, EmbeddingModelError } from "./ollamaProvider";

function assert(cond: boolean, msg: string): void {
  if (!cond) throw new Error("FAIL: " + msg);
  console.log("PASS:", msg);
}

function ndjsonStream(lines: string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const line of lines) controller.enqueue(enc.encode(line + "\n"));
      controller.close();
    },
  });
}

async function captureBody(model: string): Promise<Record<string, unknown>> {
  let body: Record<string, unknown> | null = null;
  const orig = globalThis.fetch;
  globalThis.fetch = async (_url: string, init?: RequestInit) => {
    body = JSON.parse(String(init?.body));
    return new Response(ndjsonStream(['{"message":{"content":"ok"},"done":true}']), { status: 200 });
  };
  try {
    const p = new OllamaProvider("http://127.0.0.1:11434");
    await p.chatStream([{ role: "user", content: "hi" }], { model }, () => {});
  } finally {
    globalThis.fetch = orig;
  }
  if (!body) throw new Error("no request body");
  return body;
}

async function main(): Promise<void> {
  const q06 = await captureBody("qwen3:0.6b");
  assert(q06.think === false, "qwen3:0.6b think false");

  const q8 = await captureBody("qwen3:8b");
  assert(q8.think === false, "qwen3:8b think false");

  const llama = await captureBody("llama3.2:3b");
  assert(!("think" in llama), "llama3.2:3b no think");

  const gemma = await captureBody("gemma3:4b");
  assert(!("think" in gemma), "gemma3:4b no think");

  assert(isQwen3ChatModel("qwen3:8b") && !isQwen3ChatModel("qwen3-embedding:0.6b"), "name match excludes embedding");
  assert(isEmbeddingModel("qwen3-embedding:0.6b"), "embedding detected");

  let rejected = false;
  try {
    buildChatBody("qwen3-embedding:0.6b", [{ role: "user", content: "x" }]);
  } catch (err) {
    rejected = err instanceof EmbeddingModelError;
  }
  assert(rejected, "embedding rejected by buildChatBody");

  const orig = globalThis.fetch;
  let fetched = false;
  globalThis.fetch = async () => {
    fetched = true;
    return new Response("no", { status: 500 });
  };
  try {
    const p = new OllamaProvider();
    await p.chatStream([{ role: "user", content: "x" }], { model: "qwen3-embedding:0.6b" }, () => {});
  } catch (err) {
    assert(err instanceof EmbeddingModelError, "provider rejects embedding");
  } finally {
    globalThis.fetch = orig;
  }
  assert(!fetched, "embedding does not send request");

  // listModels 保留完整列表（含 embedding）
  const five = ["qwen3:0.6b", "qwen3:8b", "llama3.2:3b", "gemma3:4b", "qwen3-embedding:0.6b"];
  globalThis.fetch = async (url: string) => {
    if (String(url).includes("/api/tags")) {
      return new Response(JSON.stringify({ models: five.map((name) => ({ name })) }), { status: 200 });
    }
    return new Response("no", { status: 404 });
  };
  const listed = await new OllamaProvider().listModels();
  globalThis.fetch = orig;
  assert(listed.length === 5, "listModels returns 5");
  assert(listed.includes("qwen3-embedding:0.6b"), "embedding still listed");

  console.log("all phase 2.2.10 tests passed");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
