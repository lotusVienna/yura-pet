// Phase 2.2.6 内部 ID 唯一性测试
import { petState } from "../state";
import { applyAgentEvent, agentBus } from "../agent";
import { ChatService } from "./chatService";
import type { AIProvider, AIMessage, ChatOptions, StreamChunk } from "./types";

function assert(cond: boolean, msg: string): void {
  if (!cond) throw new Error("FAIL: " + msg);
  console.log("PASS:", msg);
}

let unsub: (() => void) | null = null;
function setupBus(): void {
  if (unsub) unsub();
  unsub = agentBus.on("*", (e) => applyAgentEvent(e));
}
function teardown(): void {
  if (unsub) {
    unsub();
    unsub = null;
  }
  petState.reset();
}

class ControllableProvider implements AIProvider {
  id = "ctrl";
  private resolveFn: (() => void) | null = null;
  private chunkFn: ((c: StreamChunk) => void) | null = null;
  started = false;

  async listModels(): Promise<string[]> {
    return ["m"];
  }
  async testConnection(): Promise<boolean> {
    return true;
  }
  async chatStream(
    _m: AIMessage[],
    _o: ChatOptions,
    onChunk: (c: StreamChunk) => void
  ): Promise<void> {
    this.chunkFn = onChunk;
    this.started = true;
    return new Promise((resolve) => {
      this.resolveFn = resolve;
    });
  }
  resolve(): void {
    this.resolveFn?.();
  }
  sendChunk(c: StreamChunk): void {
    this.chunkFn?.(c);
  }
}

async function testSequentialUniqueInternalId(): Promise<void> {
  setupBus();
  const svc = new ChatService(new ControllableProvider(), "m");
  let completed = 0;

  for (let i = 0; i < 10; i++) {
    const prov = new ControllableProvider();
    svc.setProvider(prov);
    const externalId = `ext-${i}`;
    let done = false;
    const p = svc.send(`msg-${i}`, {
      requestId: externalId,
      onChunk: () => {},
      onDone: () => {
        done = true;
      },
      onError: () => {},
      onCancel: () => {},
    });
    await new Promise((r) => setTimeout(r, 5));
    assert(petState.activeTasks.some((t) => t.taskId === externalId), `task ${i} active`);
    prov.sendChunk({ content: "ok", done: true });
    prov.resolve();
    await p;
    assert(done, `request ${i} completed`);
    completed++;
  }
  assert(completed === 10, "all 10 sequential requests completed");
  teardown();
  console.log("sequential unique internal id done");
}

async function testReplaceSameExternal(): Promise<void> {
  setupBus();
  const provA = new ControllableProvider();
  const svc = new ChatService(provA, "m");
  const externalId = "dup";

  const pA = svc.send("a", {
    requestId: externalId,
    onChunk: () => {},
    onDone: () => {},
    onError: () => {},
    onCancel: () => {},
  });

  await new Promise((r) => setTimeout(r, 10));
  assert(petState.activeTasks.some((t) => t.taskId === externalId), "A created");

  const provB = new ControllableProvider();
  svc.setProvider(provB);
  let bDone = false;
  const pB = svc.send("b", {
    requestId: externalId,
    onChunk: () => {},
    onDone: () => {
      bDone = true;
    },
    onError: () => {},
    onCancel: () => {},
  });

  await new Promise((r) => setTimeout(r, 10));
  provA.resolve(); // A 迟到
  await pA;

  assert(petState.activeTasks.some((t) => t.taskId === externalId), "B still active after A finally");
  provB.sendChunk({ content: "ok", done: true });
  provB.resolve();
  await pB;
  assert(bDone, "B completed");
  teardown();
  console.log("replace same external done");
}

async function main(): Promise<void> {
  await testSequentialUniqueInternalId();
  await testReplaceSameExternal();
  console.log("all tests passed");
}

main().catch((e) => {
  console.error(e);
  // @ts-ignore
  if (typeof process !== "undefined" && process.exit) process.exit(1);
});
