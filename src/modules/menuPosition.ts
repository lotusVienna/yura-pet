export interface Bounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

/**
 * 计算右键菜单位置（纯函数，便于测试）。
 * - 右侧放不下 → 向左展开；底部放不下 → 向上展开
 * - 最终夹紧到可见区域内；菜单比可见区域大时贴齐左/上边界（由调用方限制 max-height 滚动）
 */
export function computeMenuPosition(
  x: number,
  y: number,
  menuW: number,
  menuH: number,
  bounds: Bounds,
  margin: number
): { left: number; top: number } {
  let left = x + menuW + margin > bounds.right ? x - menuW : x;
  let top = y + menuH + margin > bounds.bottom ? y - menuH : y;
  left = clamp(left, bounds.left + margin, Math.max(bounds.left + margin, bounds.right - menuW - margin));
  top = clamp(top, bounds.top + margin, Math.max(bounds.top + margin, bounds.bottom - menuH - margin));
  return { left, top };
}
