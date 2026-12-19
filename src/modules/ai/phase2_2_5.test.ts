// Phase 2.2.5 边界测试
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
  private rejectFn: ((e: Error) => void) | null = null;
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
    return new Promise((resolve, reject) => {
      this.resolveFn = resolve;
      this.rejectFn = reject;
    });
  }
  sendChunk(c: StreamChunk): void {
    this.chunkFn?.(c);
  }
  resolve(): void {
    this.resolveFn?.();
  }
  reject(e: Error): void {
    this.rejectFn?.(e);
  }
}

class SyncThrowProvider implements AIProvider {
  id = "sync";
  async listModels(): Promise<string[]> {
    return [];
  }
  async testConnection(): Promise<boolean> {
    return true;
  }
  chatStream(): Promise<void> {
    throw new Error("sync throw");
  }
}

class AsyncRejectProvider implements AIProvider {
  id = "async";
  async listModels(): Promise<string[]> {
    return [];
  }
  async testConnection(): Promise<boolean> {
    return true;
  }
  async chatStream(): Promise<void> {
    return Promise.reject(new Error("async reject"));
  }
}

async function testDuplicateRequestId(): Promise<void> {
  setupBus();
  const provA = new ControllableProvider();
  const svc = new ChatService(provA, "m");
  const reqId = "same-id";

  const pA = svc.send("a", {
    requestId: reqId,
    onChunk: () => {},
    onDone: () => {},
    onError: () => {},
    onCancel: () => {},
  });

  await new Promise((r) => setTimeout(r, 10));
  assert(petState.activeTasks.some((t) => t.taskId === reqId), "A task created");

  const provB = new ControllableProvider();
  svc.setProvider(provB);
  let bDone = false;
  const pB = svc.send("b", {
    requestId: reqId,
    onChunk: () => {},
    onDone: () => {
      bDone = true;
    },
    onError: () => {},
    onCancel: () => {},
  });

  await new Promise((r) => setTimeout(r, 10));
  // A 迟到返回
  provA.resolve();
  await pA;

  // B 仍应存在并完成
  assert(petState.activeTasks.some((t) => t.taskId === reqId), "B task still active");
  provB.sendChunk({ content: "ok", done: true });
  provB.resolve();
  await pB;
  assert(bDone, "B completed");
  teardown();
  console.log("duplicate requestId done");
}

async function testOnCancelThrows(): Promise<void> {
  setupBus();
  const prov = new ControllableProvider();
  const svc = new ChatService(prov, "m");
  const reqId = "cancel-throw";
  const p = svc.send("hi", {
    requestId: reqId,
    onChunk: () => {},
    onDone: () => {},
    onError: () => {},
    onCancel: () => {
      throw new Error("callback boom");
    },
  });
  await new Promise((r) => setTimeout(r, 10));
  svc.cancel("user");
  await p;
  assert(!petState.activeTasks.some((t) => t.taskId === reqId), "task cleaned after throw");
  teardown();
  console.log("onCancel throws done");
}

async function testSyncThrow(): Promise<void> {
  setupBus();
  const svc = new ChatService(new SyncThrowProvider(), "m");
  let errorCount = 0;
  const reqId = "sync";
  await svc.send("hi", {
    requestId: reqId,
    onChunk: () => {},
    onDone: () => {},
    onError: () => {
      errorCount++;
    },
    onCancel: () => {},
  });
  assert(errorCount === 1, "onError once on sync throw");
  assert(petState.errorTasks.some((t) => t.taskId === reqId), "error state set");
  teardown();
  console.log("sync throw done");
}

async function testAsyncReject(): Promise<void> {
  setupBus();
  const svc = new ChatService(new AsyncRejectProvider(), "m");
  let errorCount = 0;
  const reqId = "async";
  await svc.send("hi", {
    requestId: reqId,
    onChunk: () => {},
    onDone: () => {},
    onError: () => {
      errorCount++;
    },
    onCancel: () => {},
  });
  assert(errorCount === 1, "onError once on async reject");
  assert(petState.errorTasks.some((t) => t.taskId === reqId), "error state set");
  teardown();
  console.log("async reject done");
}

async function testAutoReplace(): Promise<void> {
  setupBus();
  const provA = new ControllableProvider();
  const svc = new ChatService(provA, "m");
  const reqA = "req-a";
  const reqB = "req-b";
  let aCancel = 0;

  const pA = svc.send("a", {
    requestId: reqA,
    onChunk: () => {},
    onDone: () => {},
    onError: () => {},
    onCancel: () => {
      aCancel++;
    },
  });

  await new Promise((r) => setTimeout(r, 10));
  assert(petState.activeTasks.some((t) => t.taskId === reqA), "A running");

  const provB = new ControllableProvider();
  svc.setProvider(provB);
  let bDone = false;
  const pB = svc.send("b", {
    requestId: reqB,
    onChunk: () => {},
    onDone: () => {
      bDone = true;
    },
    onError: () => {},
    onCancel: () => {},
  });

  await new Promise((r) => setTimeout(r, 10));
  // A 迟到
  provA.sendChunk({ content: "late", done: false });
  provA.reject(new Error("late"));
  await pA;

  assert(aCancel === 0, "replace does not call user onCancel");
  assert(petState.activeTasks.some((t) => t.taskId === reqB), "B still active");
  provB.sendChunk({ content: "ok", done: true });
  provB.resolve();
  await pB;
  assert(bDone, "B completed");
  teardown();
  console.log("auto replace done");
}

async function main(): Promise<void> {
  await testDuplicateRequestId();
  await testOnCancelThrows();
  await testSyncThrow();
  await testAsyncReject();
  await testAutoReplace();
  console.log("all tests passed");
}

main().catch((e) => {
  console.error(e);
  // @ts-ignore
  if (typeof process !== "undefined" && process.exit) process.exit(1);
});
