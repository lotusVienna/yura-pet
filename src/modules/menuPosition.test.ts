// Phase 2.2.7 右键菜单定位测试
import { computeMenuPosition } from "./menuPosition";

function assert(cond: boolean, msg: string): void {
  if (!cond) throw new Error("FAIL: " + msg);
  console.log("PASS:", msg);
}

const B = { left: 0, top: 0, right: 320, bottom: 400 };
const W = 150;
const H = 220;
const M = 6;

function inside(p: { left: number; top: number }, w = W, h = H, b = B): boolean {
  return p.left >= b.left + M && p.top >= b.top + M && p.left + w <= b.right - M && p.top + h <= b.bottom - M;
}

// 左上区域：向右下展开，位置不变
let p = computeMenuPosition(20, 20, W, H, B, M);
assert(p.left === 20 && p.top === 20, "左上点击：菜单从点击点向右下展开");

// 右侧：向左展开
p = computeMenuPosition(300, 20, W, H, B, M);
assert(p.left === 300 - W && inside(p), "靠近右侧：菜单向左展开且完整可见");

// 底部：向上展开
p = computeMenuPosition(20, 390, W, H, B, M);
assert(p.top === 390 - H && inside(p), "靠近底部：菜单向上展开且完整可见");

// 右下角：同时向左向上
p = computeMenuPosition(315, 395, W, H, B, M);
assert(p.left + W <= 315 && p.top + H <= 395 && inside(p), "右下角：同时向左、向上展开且完整可见");

// 点击点在左边缘且向左展开会越界 → 夹紧
p = computeMenuPosition(100, 20, 300, H, B, M);
assert(p.left >= B.left + M, "菜单比空间宽：左边界被夹紧，不出现负坐标");

// 可见区域被屏幕裁剪（窗口右半部分在屏幕外）
const clipped = { left: 0, top: 0, right: 160, bottom: 400 };
p = computeMenuPosition(120, 50, W, H, clipped, M);
assert(p.left + W <= clipped.right - M || p.left === clipped.left + M, "屏幕裁剪后的可见区域内仍不越界");

// 菜单高度大于可见高度：贴上边界
p = computeMenuPosition(50, 200, W, 500, B, M);
assert(p.top === B.top + M, "菜单高于可见区域：贴齐顶部（由 max-height 滚动处理）");

console.log("ALL menuPosition TESTS PASSED");
