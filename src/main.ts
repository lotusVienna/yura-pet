import { getCurrentWindow, availableMonitors } from "@tauri-apps/api/window";
import { PhysicalPosition } from "@tauri-apps/api/dpi";
import { check } from "@tauri-apps/plugin-updater";
import { relaunch } from "@tauri-apps/plugin-process";
import { petState } from "./modules/state";
import { AnimationController } from "./modules/animation";
import { ChatPanel } from "./modules/chat";
import { characterManager } from "./modules/character";
import { agentBus, applyAgentEvent } from "./modules/agent";
import type { PetState } from "./types";

const UPDATE_CONFIGURED = false;

const petEl = document.getElementById("pet") as HTMLElement;
const spriteEl = document.getElementById("sprite") as HTMLElement;
const bubbleEl = document.getElementById("bubble") as HTMLElement;
const menuEl = document.getElementById("context-menu") as HTMLElement;
const settingsEl = document.getElementById("settings-panel") as HTMLElement;

const anim = new AnimationController(spriteEl);
const chat = new ChatPanel();

let bubbleTimer: number | null = null;
let clickTimer: number | null = null;
let updating = false;
let savePosTimer: number | null = null;
let testAnimTimer: number | null = null;
let updateCheckTimer: number | null = null;
let unlistenMoved: (() => void) | null = null;
let mouseupFallbackRegistered = false;
let destroyed = false;

const POS_KEY = "yura-pet-window-pos";

function showMessage(message: string, duration = 3000): void {
  if (destroyed) return;
  if (bubbleTimer !== null) {
    clearTimeout(bubbleTimer);
    bubbleTimer = null;
  }
  bubbleEl.textContent = message;
  bubbleEl.classList.remove("hidden");
  bubbleTimer = window.setTimeout(() => {
    bubbleEl.classList.add("hidden");
    bubbleTimer = null;
  }, duration);
}

function setPetState(state: PetState, message?: string, duration = 3000): void {
  if (destroyed) return;
  petState.setState(state);
  const msg = message ?? characterManager.getDefaultMessage(state);
  if (msg) showMessage(msg, duration);
}

const unsubState = petState.onChange((state) => {
  if (!destroyed) anim.play(state);
});

const unsubAgent = agentBus.on("*", (event) => {
  applyAgentEvent(event);
});

function onPetClick(e: MouseEvent): void {
  if (destroyed) return;
  e.stopPropagation();
  if (clickTimer) {
    clearTimeout(clickTimer);
    clickTimer = null;
    chat.show();
    showMessage("聊天面板已打开", 1500);
    return;
  }
  clickTimer = window.setTimeout(() => {
    clickTimer = null;
    showMessage("双击可打开聊天", 1500);
  }, 220);
}
petEl.addEventListener("click", onPetClick);

function onContextMenu(e: MouseEvent): void {
  if (destroyed) return;
  e.preventDefault();
  e.stopPropagation();
  menuEl.style.left = `${e.clientX}px`;
  menuEl.style.top = `${e.clientY}px`;
  menuEl.classList.remove("hidden");
}
petEl.addEventListener("contextmenu", onContextMenu);

function onDocClick(): void {
  menuEl.classList.add("hidden");
}
document.addEventListener("click", onDocClick);

const menuEls = [
  document.getElementById("menu-chat"),
  document.getElementById("menu-settings"),
  document.getElementById("menu-sleep"),
  document.getElementById("menu-character"),
  document.getElementById("settings-close"),
  document.getElementById("settings-test-anim"),
  document.getElementById("settings-clear-pos"),
  document.getElementById("settings-about"),
];
const menuFns = [
  () => { chat.show(); menuEl.classList.add("hidden"); },
  () => { settingsEl.classList.remove("hidden"); menuEl.classList.add("hidden"); },
  () => {
    petState.toggleSleep();
    showMessage(petState.state === "sleeping" ? "进入休眠" : "已唤醒", 1500);
    menuEl.classList.add("hidden");
  },
  () => { showMessage("角色切换：暂未实现（第一阶段）", 2500); menuEl.classList.add("hidden"); },
  () => { settingsEl.classList.add("hidden"); },
  () => {
    if (testAnimTimer) clearTimeout(testAnimTimer);
    anim.play("working");
    testAnimTimer = window.setTimeout(() => {
      testAnimTimer = null;
      if (!destroyed) anim.play(petState.state);
    }, 1200);
    showMessage("动画测试已执行", 1500);
  },
  () => {
    localStorage.removeItem(POS_KEY);
    showMessage("窗口位置已清除，下次启动使用默认位置", 2000);
  },
  () => { showMessage("Yura Pet v3 Phase 1.2 — 个人家庭桌宠", 2500); },
];
for (let i = 0; i < menuEls.length; i++) {
  const el = menuEls[i];
  if (el) el.addEventListener("click", menuFns[i]);
}

async function onMouseDown(e: MouseEvent): Promise<void> {
  if (destroyed || e.button !== 0) return;
  const target = e.target as HTMLElement;
  if (target.closest(".no-drag")) return;
  try {
    const win = getCurrentWindow();
    await win.startDragging();
  } catch (err) {
    console.error("startDragging failed:", err);
  }
}
petEl.addEventListener("mousedown", onMouseDown);

async function restoreWindowPosition(): Promise<void> {
  if (destroyed) return;
  try {
    const raw = localStorage.getItem(POS_KEY);
    if (!raw) return;
    const pos = JSON.parse(raw) as { x: number; y: number };
    const win = getCurrentWindow();

    let safeX = pos.x;
    let safeY = pos.y;

    try {
      const monitors = await availableMonitors();
      if (destroyed) return;
      if (!monitors || monitors.length === 0) {
        console.warn("availableMonitors returned empty, skipping saved position");
        return;
      }
      const size = await win.outerSize();
      if (destroyed) return;
      const winW = size.width;
      const winH = size.height;
      let found = false;
      for (const m of monitors) {
        const left = m.position.x;
        const top = m.position.y;
        const right = left + m.size.width;
        const bottom = top + m.size.height;
        const intersectW = Math.min(pos.x + winW, right) - Math.max(pos.x, left);
        const intersectH = Math.min(pos.y + winH, bottom) - Math.max(pos.y, top);
        if (intersectW > 80 && intersectH > 40) {
          safeX = pos.x;
          safeY = pos.y;
          found = true;
          break;
        }
      }
      if (!found) {
        const m = monitors[0];
        safeX = m.position.x + 40;
        safeY = m.position.y + 40;
      }
    } catch (err) {
      console.warn("monitor detection failed, skipping saved position to avoid off-screen window:", err);
      // 不应用未经验证的旧坐标，保持窗口默认位置
      return;
    }

    if (destroyed) return;
    await win.setPosition(new PhysicalPosition(safeX, safeY));
  } catch (err) {
    console.error("restore position failed:", err);
  }
}

function scheduleSavePosition(): void {
  if (destroyed) return;
  if (savePosTimer !== null) clearTimeout(savePosTimer);
  savePosTimer = window.setTimeout(async () => {
    savePosTimer = null;
    if (destroyed) return;
    try {
      const win = getCurrentWindow();
      const pos = await win.outerPosition();
      if (destroyed) return; // await 后再次检查
      localStorage.setItem(POS_KEY, JSON.stringify({ x: pos.x, y: pos.y }));
    } catch (err) {
      console.error("save position failed:", err);
    }
  }, 400);
}

async function setupPositionTracking(): Promise<void> {
  if (destroyed) return;
  try {
    const win = getCurrentWindow();
    const unlisten = await win.onMoved(() => scheduleSavePosition());
    if (destroyed) {
      unlisten();
      return;
    }
    unlistenMoved = unlisten;
  } catch {
    if (destroyed || mouseupFallbackRegistered) return;
    document.addEventListener("mouseup", scheduleSavePosition);
    mouseupFallbackRegistered = true;
  }
}

async function checkUpdate(): Promise<void> {
  if (!UPDATE_CONFIGURED || updating || destroyed) return;
  updating = true;
  try {
    showMessage("正在检查更新...", 2000);
    const update = await check();
    if (destroyed) return;
    if (!update) {
      showMessage("已是最新版本", 2000);
      return;
    }
    setPetState("waiting", "发现新版本，开始下载...");
    await update.downloadAndInstall((event) => {
      if (destroyed) return;
      if (event.event === "Started") showMessage("开始下载更新...");
      else if (event.event === "Progress")
        showMessage(`下载中... (${event.data.chunkLength} bytes)`, 800);
      else if (event.event === "Finished") showMessage("下载完成，正在安装...", 2000);
    });
    if (destroyed) return;
    showMessage("更新成功，即将重启", 1500);
    await relaunch();
  } catch (err) {
    console.error("Update failed:", err);
    if (!destroyed) setPetState("error", "更新失败，可稍后重试", 4000);
  } finally {
    updating = false;
  }
}

function cleanup(): void {
  destroyed = true;
  if (bubbleTimer !== null) clearTimeout(bubbleTimer);
  if (clickTimer !== null) clearTimeout(clickTimer);
  if (savePosTimer !== null) clearTimeout(savePosTimer);
  if (testAnimTimer !== null) clearTimeout(testAnimTimer);
  if (updateCheckTimer !== null) clearTimeout(updateCheckTimer);
  petEl.removeEventListener("click", onPetClick);
  petEl.removeEventListener("contextmenu", onContextMenu);
  petEl.removeEventListener("mousedown", onMouseDown);
  document.removeEventListener("click", onDocClick);
  for (let i = 0; i < menuEls.length; i++) {
    const el = menuEls[i];
    if (el) el.removeEventListener("click", menuFns[i]);
  }
  unsubState();
  unsubAgent();
  if (unlistenMoved) {
    unlistenMoved();
    unlistenMoved = null;
  }
  if (mouseupFallbackRegistered) {
    document.removeEventListener("mouseup", scheduleSavePosition);
    mouseupFallbackRegistered = false;
  }
  anim.destroy();
  petState.destroy();
  chat.destroy();
}

window.addEventListener("DOMContentLoaded", async () => {
  await restoreWindowPosition();
  await setupPositionTracking();
  setPetState("idle", "Yura Pet 已启动");
  if (UPDATE_CONFIGURED) {
    updateCheckTimer = window.setTimeout(() => {
      updateCheckTimer = null;
      checkUpdate();
    }, 5000);
  }
});

window.addEventListener("beforeunload", cleanup);
