import { getCurrentWindow, availableMonitors } from "@tauri-apps/api/window";
import { PhysicalPosition } from "@tauri-apps/api/dpi";
import { check } from "@tauri-apps/plugin-updater";
import { relaunch } from "@tauri-apps/plugin-process";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { petState } from "./modules/state";
import { AnimationController } from "./modules/animation";
import { ChatPanel } from "./modules/chat";
import { ChatHistoryBridge } from "./modules/chatHistory/bridge";
import { TauriFileAdapter } from "./modules/chatHistory/persistence";
import { characterManager } from "./modules/character";
import { agentBus, applyAgentEvent } from "./modules/agent";
import type { PetState } from "./types";
import { loadOllamaConfig, saveOllamaConfig, validateOllamaUrl, DEFAULT_OLLAMA_URL, isCspAllowed } from "./modules/ai/ollamaConfig";
import { OllamaProvider } from "./modules/ai/ollamaProvider";
import { computeMenuPosition, type Bounds } from "./modules/menuPosition";

const UPDATE_CONFIGURED = false;

const petEl = document.getElementById("pet") as HTMLElement;
const spriteEl = document.getElementById("sprite") as HTMLElement;
const bubbleEl = document.getElementById("bubble") as HTMLElement;
const menuEl = document.getElementById("context-menu") as HTMLElement;
const settingsEl = document.getElementById("settings-panel") as HTMLElement;

const anim = new AnimationController(spriteEl);
const chat = new ChatPanel();
const historyReady = ChatHistoryBridge.open(new TauriFileAdapter()).then((bridge) => {
  if (destroyed) {
    // shutdown 若已开始，会在 historyReady 后统一关闭；这里不再抢先关闭。
    chat.setHistoryBridge(bridge);
    return bridge;
  }
  chat.setHistoryBridge(bridge);
  if (!bridge.isAvailable()) console.error("聊天历史不可用:", bridge.getError());
  return bridge;
}).catch((err) => {
  console.error("聊天历史初始化失败:", err);
  if (!destroyed) chat.markHistoryUnavailable(err);
  return null;
});

let bubbleTimer: number | null = null;
let clickTimer: number | null = null;
let updating = false;
let savePosTimer: number | null = null;
let testAnimTimer: number | null = null;
let updateCheckTimer: number | null = null;
let unlistenMoved: (() => void) | null = null;
let unlistenQuit: (() => void) | null = null;
let quitting = false;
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

// ───────────────────────── 右键菜单（WebView 内智能定位）─────────────────────────
// 方案 A：菜单仍在桌宠 WebView 内，用 position:fixed + 可见区域计算避免被裁切。
// 窗口 320×400 足够容纳菜单；不引入独立菜单窗口，避免额外的窗口生命周期管理。
const MENU_MARGIN = 6;
const menuSleepEl = document.getElementById("menu-sleep") as HTMLElement;

/** 窗口视口中、同时位于屏幕可用区域内的部分（单位：CSS 逻辑像素，视口坐标）。
 * screenX/screenY、availLeft/availWidth 在 WebView2 中均为 CSS 逻辑像素，
 * 与 fixed 定位、clientX/clientY 一致；不混用 PhysicalPosition。
 * 不同缩放（100%/125%/150%/200%）下由浏览器自动处理 devicePixelRatio。
 */
function getVisibleBounds(): Bounds {
  const full: Bounds = { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight };
  try {
    const sc = window.screen as Screen & { availLeft?: number; availTop?: number };
    const aL = sc.availLeft ?? 0;
    const aT = sc.availTop ?? 0;
    const b: Bounds = {
      left: Math.max(full.left, aL - window.screenX),
      top: Math.max(full.top, aT - window.screenY),
      right: Math.min(full.right, aL + sc.availWidth - window.screenX),
      bottom: Math.min(full.bottom, aT + sc.availHeight - window.screenY),
    };
    // 窗口被拖到几乎完全离屏时，退化为整个视口，避免菜单尺寸被压到不可用
    if (b.right - b.left < 100 || b.bottom - b.top < 100) return full;
    return b;
  } catch {
    return full;
  }
}

function closeMenu(): void {
  menuEl.classList.add("hidden");
}

function isMenuOpen(): boolean {
  return !menuEl.classList.contains("hidden");
}

function openMenu(x: number, y: number): void {
  menuSleepEl.textContent = petState.state === "sleeping" ? "唤醒" : "休眠";
  menuEl.style.visibility = "hidden";
  menuEl.style.maxHeight = "";
  menuEl.classList.remove("hidden");

  const b = getVisibleBounds();
  menuEl.style.maxHeight = `${Math.max(80, b.bottom - b.top - MENU_MARGIN * 2)}px`;
  const w = menuEl.offsetWidth;
  const h = menuEl.offsetHeight;

  const pos = computeMenuPosition(x, y, w, h, b, MENU_MARGIN);
  const left = pos.left;
  const top = pos.top;

  menuEl.style.left = `${left}px`;
  menuEl.style.top = `${top}px`;
  menuEl.style.visibility = "visible";
}

function onContextMenu(e: MouseEvent): void {
  if (destroyed) return;
  e.preventDefault();
  e.stopPropagation();
  openMenu(e.clientX, e.clientY);
}
petEl.addEventListener("contextmenu", onContextMenu);

/** 其它区域禁用 WebView 原生右键菜单（输入框保留，便于复制粘贴）。 */
function onDocContextMenu(e: MouseEvent): void {
  const t = e.target as HTMLElement | null;
  if (t && t.closest("input, textarea, select")) return;
  e.preventDefault();
  closeMenu();
}
document.addEventListener("contextmenu", onDocContextMenu);

function onDocClick(): void {
  closeMenu();
}
document.addEventListener("click", onDocClick);

/** 在菜单外按下鼠标（含点击桌宠本体、聊天面板）即关闭菜单。 */
function onDocMouseDownCapture(e: MouseEvent): void {
  if (!isMenuOpen()) return;
  if (menuEl.contains(e.target as Node)) return;
  closeMenu();
}
document.addEventListener("mousedown", onDocMouseDownCapture, true);

function onDocKeyDown(e: KeyboardEvent): void {
  if (e.key === "Escape") closeMenu();
}
document.addEventListener("keydown", onDocKeyDown);

function onWindowBlur(): void {
  closeMenu();
}
window.addEventListener("blur", onWindowBlur);

// ───────────────────────── 菜单项 / 设置项 ─────────────────────────
async function hideToTray(): Promise<void> {
  try {
    await invoke("hide_to_tray");
  } catch (err) {
    console.error("hide_to_tray failed:", err);
    showMessage("无法隐藏到托盘，请使用 Alt+F4 或菜单退出", 3000);
  }
}

/** 用户请求退出：由 Rust 发起统一退出事件，前端完成持久化后再确认退出。 */
async function quitApp(): Promise<void> {
  try {
    await invoke("request_quit");
  } catch (err) {
    console.error("request_quit failed:", err);
    showMessage("无法启动退出流程，请检查应用状态", 3500);
  }
}

/** 只有 ChatPanel 与 Bridge 明确完成关闭后，才允许 Rust 结束进程。 */
async function completeShutdown(): Promise<void> {
  if (quitting || destroyed) return;
  quitting = true;
  try {
    await historyReady;
    await chat.shutdown();
    cleanup();
    await invoke("confirm_shutdown");
  } catch (err) {
    quitting = false;
    console.error("受控关闭失败，应用保持运行:", err);
    showMessage(`关闭未完成，数据未确认保存：${String(err)}。请检查后重试。`, 6000);
    try {
      await invoke("cancel_shutdown");
    } catch (cancelErr) {
      console.error("cancel_shutdown failed:", cancelErr);
    }
  }
}

function updateDiag(partial: { base?: string; result?: string; error?: string; time?: string; path?: string }): void {
  const origin = document.getElementById("diag-origin");
  const protocol = document.getElementById("diag-protocol");
  const base = document.getElementById("diag-base");
  const path = document.getElementById("diag-path");
  const time = document.getElementById("diag-time");
  const result = document.getElementById("diag-result");
  const error = document.getElementById("diag-error");
  if (origin) origin.textContent = location.origin;
  if (protocol) protocol.textContent = location.protocol;
  if (base && partial.base !== undefined) base.textContent = partial.base;
  if (path && partial.path !== undefined) path.textContent = partial.path;
  if (time && partial.time !== undefined) time.textContent = partial.time;
  if (result && partial.result !== undefined) result.textContent = partial.result;
  if (error && partial.error !== undefined) error.textContent = partial.error;
}

function buildDiagText(): string {
  const origin = document.getElementById("diag-origin")?.textContent ?? location.origin;
  const protocol = document.getElementById("diag-protocol")?.textContent ?? location.protocol;
  const base = document.getElementById("diag-base")?.textContent ?? "";
  const path = document.getElementById("diag-path")?.textContent ?? "/api/tags";
  const time = document.getElementById("diag-time")?.textContent ?? "";
  const result = document.getElementById("diag-result")?.textContent ?? "";
  const error = document.getElementById("diag-error")?.textContent ?? "";
  return [
    `origin: ${origin}`,
    `protocol: ${protocol}`,
    `base: ${base}`,
    `path: ${path}`,
    `time: ${time}`,
    `result: ${result}`,
    `error: ${error}`,
    `note: TypeError Failed to fetch 可能是 CSP、CORS 或网络问题，无法仅凭此区分原因。`,
  ].join("\n");
}

const menuBindings: Array<[string, () => void]> = [
  ["menu-chat", () => { chat.show(); closeMenu(); }],
  ["menu-settings", () => { settingsEl.classList.remove("hidden"); closeMenu(); }],
  ["menu-sleep", () => {
    petState.toggleSleep();
    showMessage(petState.state === "sleeping" ? "进入休眠" : "已唤醒", 1500);
    closeMenu();
  }],
  ["menu-character", () => { showMessage("角色切换：暂未实现", 2500); closeMenu(); }],
  ["menu-hide", () => { closeMenu(); void hideToTray(); }],
  ["menu-quit", () => { closeMenu(); void quitApp(); }],
  ["settings-close", () => { settingsEl.classList.add("hidden"); }],
  ["settings-test-anim", () => {
    if (testAnimTimer) clearTimeout(testAnimTimer);
    anim.play("working");
    testAnimTimer = window.setTimeout(() => {
      testAnimTimer = null;
      if (!destroyed) anim.play(petState.state);
    }, 1200);
    showMessage("动画测试已执行", 1500);
  }],
  ["settings-clear-pos", () => {
    localStorage.removeItem(POS_KEY);
    showMessage("窗口位置已清除，下次启动使用默认位置", 2000);
  }],
  ["settings-about", () => { showMessage("Yura Pet v3 Phase 2.2.9 — 远程 Ollama 诊断", 2500); }],
  ["settings-test-conn", async () => {
    const input = document.getElementById("settings-ollama-url") as HTMLInputElement;
    const status = document.getElementById("settings-conn-status");
    const rawUrl = input?.value ?? "";
    const v = validateOllamaUrl(rawUrl);
    updateDiag({ base: rawUrl, path: "/api/tags", result: "验证中...", error: "", time: "-" });
    if (!v.ok) {
      if (status) status.textContent = v.error;
      updateDiag({ result: "URL 格式错误", error: v.error });
      return;
    }
    if (!isCspAllowed(v.normalized)) {
      const msg = "该地址未在 CSP 白名单中，请求将被阻止。请使用默认地址或 127.0.0.1:11434";
      if (status) status.textContent = msg;
      updateDiag({ base: v.normalized, result: "CSP 拒绝", error: msg });
      return;
    }
    if (status) status.textContent = "连接中...";
    updateDiag({ base: v.normalized, result: "连接中...", error: "" });
    const t0 = Date.now();
    const temp = new OllamaProvider(v.normalized);
    const detail = await temp.testConnectionDetail();
    const elapsed = Date.now() - t0;
    if (status) status.textContent = detail.message;
    let raw = "";
    if (!detail.ok) {
      // 诊断性二次请求，记录完整错误名称与信息（不改变正式 Provider）
      const t1 = Date.now();
      try {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 5000);
        const res = await fetch(`${v.normalized}/api/tags`, { signal: ctrl.signal });
        clearTimeout(timer);
        if (!res.ok) raw = `HTTP ${res.status} ${res.statusText}`;
        else {
          try {
            const data = await res.json();
            if (!data || !Array.isArray(data.models)) raw = "Ollama 返回异常：缺少 models 数组";
          } catch (je) {
            raw = `JSON 解析失败：${String(je)}`;
          }
        }
      } catch (err) {
        const e = err as Error;
        if (e.name === "AbortError") raw = "请求超时";
        else raw = `${e.name}: ${e.message}`;
      }
      updateDiag({ base: v.normalized, result: detail.message, error: raw, time: `${Date.now() - t1}ms (diag)` });
    } else {
      updateDiag({ base: v.normalized, result: detail.message, error: "", time: `${elapsed}ms` });
    }
  }],
  ["settings-refresh-models", async () => {
    await chat.refreshModels();
  }],
  ["settings-save-ollama", () => {
    const input = document.getElementById("settings-ollama-url") as HTMLInputElement;
    const v = validateOllamaUrl(input?.value ?? "");
    if (!v.ok) {
      showMessage(v.error, 2000);
      return;
    }
    if (!isCspAllowed(v.normalized)) {
      showMessage("该地址不在 CSP 白名单中，无法保存。请使用默认地址或 127.0.0.1:11434", 3000);
      return;
    }
    const ok = saveOllamaConfig({ baseUrl: v.normalized, model: chat.getService().getModel() });
    if (!ok) {
      showMessage("保存失败，配置未改变", 2000);
      return;
    }
    const p = chat.getService().getProvider();
    if (p instanceof OllamaProvider) p.setBaseUrl(v.normalized);
    showMessage("Ollama 配置已保存", 1500);
  }],
  ["settings-reset-url", () => {
    const ok = saveOllamaConfig({ baseUrl: DEFAULT_OLLAMA_URL, model: chat.getService().getModel() });
    if (!ok) {
      showMessage("恢复失败，配置未改变", 2000);
      return;
    }
    const input = document.getElementById("settings-ollama-url") as HTMLInputElement;
    if (input) input.value = DEFAULT_OLLAMA_URL;
    const p = chat.getService().getProvider();
    if (p instanceof OllamaProvider) p.setBaseUrl(DEFAULT_OLLAMA_URL);
    showMessage("已恢复默认地址", 1500);
  }],
  ["settings-copy-diag", () => {
    const text = buildDiagText();
    navigator.clipboard.writeText(text).then(
      () => showMessage("诊断信息已复制", 1500),
      () => showMessage("复制失败", 2000)
    );
  }],
];
const boundMenuListeners: Array<[HTMLElement, () => void]> = [];
// 注意：构建目标为 safari13（vite.config.ts），esbuild 无法降级解构语法，这里用索引循环
for (let i = 0; i < menuBindings.length; i++) {
  const id = menuBindings[i][0];
  const fn = menuBindings[i][1];
  const el = document.getElementById(id);
  if (!el) {
    console.warn(`menu element #${id} not found`);
    continue;
  }
  el.addEventListener("click", fn);
  boundMenuListeners.push([el, fn]);
}

// ───────────────────────── 窗口拖动 ─────────────────────────
// 只在桌宠本体（#pet）按下左键后，移动超过阈值才调用 startDragging：
// 1) 纯点击/双击不会被拖动吞掉（Windows 上 startDragging 会吃掉 mouseup/click）；
// 2) .no-drag 元素（菜单、聊天、设置、按钮）永远不会触发拖动；
// 3) 透明区域不在 #pet 内，不会触发拖动。
const DRAG_THRESHOLD_PX = 4;
let dragOrigin: { x: number; y: number } | null = null;

function endDragTracking(): void {
  dragOrigin = null;
  document.removeEventListener("mousemove", onDragMove);
  document.removeEventListener("mouseup", endDragTracking);
}

async function onDragMove(e: MouseEvent): Promise<void> {
  if (!dragOrigin || destroyed) return;
  if (e.buttons === 0) {
    endDragTracking();
    return;
  }
  if (Math.hypot(e.screenX - dragOrigin.x, e.screenY - dragOrigin.y) < DRAG_THRESHOLD_PX) return;
  endDragTracking();
  closeMenu();
  try {
    await getCurrentWindow().startDragging();
  } catch (err) {
    console.error("startDragging failed:", err);
  }
}

function onMouseDown(e: MouseEvent): void {
  if (destroyed || e.button !== 0) return;
  const target = e.target as HTMLElement;
  if (target.closest(".no-drag")) return;
  endDragTracking(); // 防止重复绑定
  dragOrigin = { x: e.screenX, y: e.screenY };
  document.addEventListener("mousemove", onDragMove);
  document.addEventListener("mouseup", endDragTracking);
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
  if (destroyed) return; // 幂等：菜单退出 / 托盘退出 / beforeunload 可能重复触发
  destroyed = true;
  // 先取消进行中的 AI 请求（会向 agentBus 发 cancelled，此时 petState 仍可用）
  chat.destroy();
  if (bubbleTimer !== null) clearTimeout(bubbleTimer);
  if (clickTimer !== null) clearTimeout(clickTimer);
  if (savePosTimer !== null) clearTimeout(savePosTimer);
  if (testAnimTimer !== null) clearTimeout(testAnimTimer);
  if (updateCheckTimer !== null) clearTimeout(updateCheckTimer);
  petEl.removeEventListener("click", onPetClick);
  petEl.removeEventListener("contextmenu", onContextMenu);
  petEl.removeEventListener("mousedown", onMouseDown);
  endDragTracking();
  document.removeEventListener("click", onDocClick);
  document.removeEventListener("contextmenu", onDocContextMenu);
  document.removeEventListener("mousedown", onDocMouseDownCapture, true);
  document.removeEventListener("keydown", onDocKeyDown);
  window.removeEventListener("blur", onWindowBlur);
  for (let i = 0; i < boundMenuListeners.length; i++) {
    boundMenuListeners[i][0].removeEventListener("click", boundMenuListeners[i][1]);
  }
  boundMenuListeners.length = 0;
  unsubState();
  unsubAgent();
  if (unlistenMoved) {
    unlistenMoved();
    unlistenMoved = null;
  }
  if (unlistenQuit) {
    unlistenQuit();
    unlistenQuit = null;
  }
  if (mouseupFallbackRegistered) {
    document.removeEventListener("mouseup", scheduleSavePosition);
    mouseupFallbackRegistered = false;
  }
  anim.destroy();
  petState.destroy();
}

async function setupQuitListener(): Promise<void> {
  if (destroyed) return;
  try {
    const un = await listen("yura:quit", () => {
      void completeShutdown();
    });
    if (destroyed) {
      un();
      return;
    }
    unlistenQuit = un;
  } catch (err) {
    console.error("listen yura:quit failed:", err);
  }
}

window.addEventListener("DOMContentLoaded", async () => {
  const cfg = loadOllamaConfig();
  const urlInput = document.getElementById("settings-ollama-url") as HTMLInputElement | null;
  if (urlInput) urlInput.value = cfg.baseUrl;
  updateDiag({ base: cfg.baseUrl, result: "未测试", error: "" });
  await restoreWindowPosition();
  await setupPositionTracking();
  await setupQuitListener();
  setPetState("idle", "Yura Pet 已启动");
  if (UPDATE_CONFIGURED) {
    updateCheckTimer = window.setTimeout(() => {
      updateCheckTimer = null;
      checkUpdate();
    }, 5000);
  }
});

window.addEventListener("beforeunload", cleanup);
