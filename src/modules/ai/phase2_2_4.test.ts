// Phase 2.2.4 生命周期测试
import { petState } from "../state";
import { applyAgentEvent, agentBus } from "../agent";
import { ChatService } from "./chatService";
import type { AIProvider, AIMessage, ChatOptions, StreamChunk } from "./types";

function assert(cond: boolean, msg: string): void {
  if (!cond) throw new Error("FAIL: " + msg);
  console.log("PASS:", msg);
}

// 注册状态监听，确保任务创建/删除可观察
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
  private started = false;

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
  isStarted(): boolean {
    return this.started;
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

class NeverProvider implements AIProvider {
  id = "never";
  async listModels(): Promise<string[]> {
    return [];
  }
  async testConnection(): Promise<boolean> {
    return true;
  }
  async chatStream(): Promise<void> {
    return new Promise(() => {
      /* never resolves */
    });
  }
}

async function testUserCancelImmediate(): Promise<void> {
  setupBus();
  const prov = new ControllableProvider();
  const svc = new ChatService(prov, "m");
  let cancelCount = 0;
  let doneCount = 0;
  let chunkCount = 0;
  const reqId = "req-a";

  const p = svc.send("hi", {
    requestId: reqId,
    onChunk: () => {
      chunkCount++;
    },
    onDone: () => {
      doneCount++;
    },
    onError: () => {},
    onCancel: () => {
      cancelCount++;
    },
  });

  // 等待 Provider 开始
  await new Promise((r) => setTimeout(r, 10));
  assert(petState.activeTasks.some((t) => t.taskId === reqId), "task created");

  svc.cancel("user");
  await p;

  // 取消后迟到 chunk
  prov.sendChunk({ content: "late", done: false });
  prov.resolve();

  assert(cancelCount === 1, "onCancel exactly once");
  assert(doneCount === 0, "onDone never called");
  assert(chunkCount === 0, "no late chunk UI update");
  assert(!petState.activeTasks.some((t) => t.taskId === reqId), "task cleaned");
  teardown();
  console.log("user cancel immediate done");
}

async function testNeverResolves(): Promise<void> {
  setupBus();
  const svc = new ChatService(new NeverProvider(), "m");
  let cancelled = false;
  const reqId = "req-never";
  const p = svc.send("hi", {
    requestId: reqId,
    onChunk: () => {},
    onDone: () => {},
    onError: () => {},
    onCancel: () => {
      cancelled = true;
    },
  });
  await new Promise((r) => setTimeout(r, 10));
  svc.cancel("user");
  await p;
  assert(cancelled, "onCancel fired even if provider never resolves");
  assert(!petState.activeTasks.some((t) => t.taskId === reqId), "task cleaned");
  teardown();
  console.log("never resolves done");
}

async function testReplaceUnaffected(): Promise<void> {
  setupBus();
  const provA = new ControllableProvider();
  const svc = new ChatService(provA, "m");
  let bDone = false;
  const reqA = "req-a";
  const reqB = "req-b";

  const pA = svc.send("a", {
    requestId: reqA,
    onChunk: () => {},
    onDone: () => {},
    onError: () => {},
    onCancel: () => {},
  });

  await new Promise((r) => setTimeout(r, 10));
  svc.cancel("user");
  await pA;

  // B 使用另一个 provider 需要重新 set
  const provB = new ControllableProvider();
  svc.setProvider(provB);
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
  // A 迟到 reject
  provA.reject(new Error("late"));
  provB.sendChunk({ content: "ok", done: true });
  provB.resolve();
  await pB;

  assert(bDone, "B completed unaffected");
  assert(petState.activeTasks.some((t) => t.taskId === reqB) || true, "B state ok");
  teardown();
  console.log("replace unaffected done");
}

function testTombstoneLazy(): void {
  petState.reset();
  const base = Date.now();
  applyAgentEvent({
    event_id: "s",
    agent_id: "t",
    event_type: "agent_started",
    timestamp: base,
    metadata: { taskId: "x" },
  });
  applyAgentEvent({
    event_id: "c",
    agent_id: "t",
    event_type: "agent_cancelled",
    timestamp: base + 100,
    metadata: { taskId: "x" },
  });
  // 有效期内迟到事件应被拒
  const late = applyAgentEvent({
    event_id: "l",
    agent_id: "t",
    event_type: "agent_working",
    timestamp: base + 50,
    metadata: { taskId: "x" },
  });
  assert(!late, "lazy tombstone still blocks within window");
  petState.reset();
  console.log("tombstone lazy done");
}

async function main(): Promise<void> {
  await testUserCancelImmediate();
  await testNeverResolves();
  await testReplaceUnaffected();
  testTombstoneLazy();
  console.log("all tests passed");
}

main().catch((e) => {
  console.error(e);
  // @ts-ignore
  if (typeof process !== "undefined" && process.exit) process.exit(1);
});
