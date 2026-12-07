// Phase 2.2.2 自动化测试
import { NdjsonParser } from "./ndjsonParser";
import { petState } from "../state";
import { applyAgentEvent } from "../agent";

function assert(cond: boolean, msg: string): void {
  if (!cond) throw new Error("FAIL: " + msg);
  console.log("PASS:", msg);
}

async function testParser(): Promise<void> {
  const enc = new TextEncoder();
  const p = new NdjsonParser();

  // 正常消息
  let r = p.push(enc.encode('{"message":{"content":"hi"},"done":false}\n'));
  assert(r.length === 1 && r[0].content === "hi" && !r[0].done, "normal message");

  // {} 非法
  const p2 = new NdjsonParser();
  const empty = p2.push(enc.encode("{}\n"));
  assert(empty[0].error !== undefined, "empty object rejected");

  // error 字段
  const p3 = new NdjsonParser();
  const err = p3.push(enc.encode('{"error":"not found"}\n'));
  assert(err[0].error === "not found", "error field");

  // EOF 无换行
  const p4 = new NdjsonParser();
  p4.push(enc.encode('{"message":{"content":"end"},"done":true}'));
  const fin = p4.finish();
  assert(fin.length === 1 && fin[0].done, "EOF no newline");

  // content 类型错误
  const p5 = new NdjsonParser();
  const bad = p5.push(enc.encode('{"message":{"content":123},"done":false}\n'));
  assert(bad[0].error !== undefined, "content type error");

  console.log("parser tests done");
}

function testTombstone(): void {
  petState.reset();
  const base = Date.now();
  applyAgentEvent({
    event_id: "e1",
    agent_id: "test",
    event_type: "agent_started",
    timestamp: base,
    metadata: { taskId: "taskA" },
  });
  assert(petState.activeTasks.length === 1, "task A created");

  applyAgentEvent({
    event_id: "e2",
    agent_id: "test",
    event_type: "agent_cancelled",
    timestamp: base + 1,
    metadata: { taskId: "taskA" },
  });
  assert(petState.activeTasks.length === 0, "task A cancelled");

  // 迟到 working
  const late = applyAgentEvent({
    event_id: "e3",
    agent_id: "test",
    event_type: "agent_working",
    timestamp: base,
    metadata: { taskId: "taskA" },
  });
  assert(!late && petState.activeTasks.length === 0, "late working rejected by tombstone");

  console.log("tombstone tests done");
}

async function main(): Promise<void> {
  await testParser();
  testTombstone();
  console.log("all tests passed");
}

main().catch((e) => {
  console.error(e);
});
