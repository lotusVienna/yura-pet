// Phase 2.2.3 自动化测试
import { NdjsonParser } from "./ndjsonParser";
import { petState } from "../state";
import { applyAgentEvent } from "../agent";
import { ChatService } from "./chatService";
import type { AIProvider, AIMessage, ChatOptions, StreamChunk } from "./types";

function assert(cond: boolean, msg: string): void {
  if (!cond) throw new Error("FAIL: " + msg);
  console.log("PASS:", msg);
}

async function testParser(): Promise<void> {
  const enc = new TextEncoder();
  const p = new NdjsonParser();
  let r = p.push(enc.encode('{"message":{"content":"hi"},"done":false}\n'));
  assert(r.length === 1 && r[0].content === "hi", "normal message");
  const p2 = new NdjsonParser();
  assert(p2.push(enc.encode("{}\n"))[0].error !== undefined, "empty object rejected");
  console.log("parser tests done");
}

function testTombstoneTimestamp(): void {
  petState.reset();
  const base = Date.now() - 1000;
  applyAgentEvent({
    event_id: "s",
    agent_id: "test",
    event_type: "agent_started",
    timestamp: base + 100,
    metadata: { taskId: "taskA" },
  });
  applyAgentEvent({
    event_id: "w",
    agent_id: "test",
    event_type: "agent_working",
    timestamp: base + 200,
    metadata: { taskId: "taskA" },
  });
  applyAgentEvent({
    event_id: "c",
    agent_id: "test",
    event_type: "agent_cancelled",
    timestamp: base + 300,
    metadata: { taskId: "taskA" },
  });
  assert(petState.activeTasks.length === 0, "cancelled");

  const late250 = applyAgentEvent({
    event_id: "l1",
    agent_id: "test",
    event_type: "agent_working",
    timestamp: base + 250,
    metadata: { taskId: "taskA" },
  });
  const late300 = applyAgentEvent({
    event_id: "l2",
    agent_id: "test",
    event_type: "agent_working",
    timestamp: base + 300,
    metadata: { taskId: "taskA" },
  });
  assert(!late250 && !late300 && petState.activeTasks.length === 0, "late events rejected by cancelledAt");
  console.log("tombstone timestamp tests done");
}

function testReset(): void {
  petState.reset();
  applyAgentEvent({
    event_id: "r1",
    agent_id: "test",
    event_type: "agent_started",
    timestamp: Date.now(),
    metadata: { taskId: "t" },
  });
  petState.reset();
  const ok = applyAgentEvent({
    event_id: "r2",
    agent_id: "test",
    event_type: "agent_started",
    timestamp: Date.now() + 1,
    metadata: { taskId: "t" },
  });
  assert(ok && petState.activeTasks.length === 1, "reset allows recreate");
  console.log("reset tests done");
}

class IgnoringProvider implements AIProvider {
  id = "mock";
  async listModels(): Promise<string[]> {
    return ["m"];
  }
  async testConnection(): Promise<boolean> {
    return true;
  }
  async chatStream(
    _messages: AIMessage[],
    _options: ChatOptions,
    onChunk: (c: StreamChunk) => void
  ): Promise<void> {
    // 故意忽略 signal
    onChunk({ content: "late", done: false });
    onChunk({ content: " more", done: true });
  }
}

async function testCancelIgnoresProvider(): Promise<void> {
  const svc = new ChatService(new IgnoringProvider(), "m");
  let cancelled = false;
  let done = false;
  const reqId = "req-cancel";
  const p = svc.send("hi", {
    requestId: reqId,
    onChunk: () => {},
    onDone: () => {
      done = true;
    },
    onError: () => {},
    onCancel: () => {
      cancelled = true;
    },
  });
  // 立即取消
  svc.cancel("user");
  await p;
  assert(cancelled, "user cancel callback fired");
  assert(!done, "no onDone after cancel");
  assert(petState.activeTasks.filter((t) => t.taskId === reqId).length === 0, "task cleaned");
  console.log("cancel ignore provider tests done");
}

async function main(): Promise<void> {
  await testParser();
  testTombstoneTimestamp();
  testReset();
  await testCancelIgnoresProvider();
  console.log("all tests passed");
}

main().catch((e) => {
  console.error(e);
  // @ts-ignore
  if (typeof process !== "undefined" && process.exit) process.exit(1);
});
