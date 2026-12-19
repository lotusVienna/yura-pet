// 简易自动化测试（可在 Node 或浏览器控制台运行）
import { NdjsonParser } from "./ndjsonParser";

function assert(cond: boolean, msg: string): void {
  if (!cond) throw new Error("FAIL: " + msg);
  console.log("PASS:", msg);
}

async function testParser(): Promise<void> {
  const p = new NdjsonParser();
  const enc = new TextEncoder();

  // 单条完整
  let r = p.push(enc.encode('{"message":{"content":"hi"},"done":false}\n'));
  assert(r.length === 1 && r[0].content === "hi" && !r[0].done, "single complete");

  // 最后一条无换行
  const p2 = new NdjsonParser();
  p2.push(enc.encode('{"message":{"content":"end"},"done":true}'));
  const fin = p2.finish();
  assert(fin.length === 1 && fin[0].done && fin[0].content === "end", "EOF no newline");

  // 非法 JSON
  const p3 = new NdjsonParser();
  const bad = p3.push(enc.encode("{bad}\n"));
  assert(bad[0].error !== undefined, "invalid JSON");

  // error 字段
  const p4 = new NdjsonParser();
  const err = p4.push(enc.encode('{"error":"model not found"}\n'));
  assert(err[0].error === "model not found", "error field");

  // 无 done 就 EOF
  const p5 = new NdjsonParser();
  p5.push(enc.encode('{"message":{"content":"x"},"done":false}\n'));
  const fin5 = p5.finish();
  assert(fin5.every((x) => !x.done), "no done at EOF");

  console.log("parser tests done");
}

testParser().catch(console.error);
