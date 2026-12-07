import type { AgentTask, PetState } from "../types";

type StateListener = (state: PetState, prev: PetState) => void;
type TaskListener = (tasks: AgentTask[]) => void;

const DONE_DISPLAY_MS = 2500;
const ERROR_DISPLAY_MS = 4000;

function taskKey(agentId: string, taskId: string): string {
  return JSON.stringify([agentId, taskId]);
}

const ALLOWED_STATUS = new Set(["running", "waiting", "completed", "error"]);

function isSafeId(s: unknown): s is string {
  if (typeof s !== "string") return false;
  const t = s.trim();
  if (t.length === 0 || t.length > 128) return false;
  return !/[\u0000-\u001F\u007F-\u009F]/.test(t);
}

export class PetStateManager {
  private current: PetState = "idle";
  private tasks: Map<string, AgentTask> = new Map();
  private lastAcceptedTs: Map<string, number> = new Map();
  private tombstones: Map<string, number> = new Map(); // key -> cancelled timestamp barrier
  private listeners: Set<StateListener> = new Set();
  private taskListeners: Set<TaskListener> = new Set();
  private doneTimer: number | null = null;
  private errorTimer: number | null = null;
  private errorUntil = 0;
  private doneUntil = 0;
  private manualSleep = false;
  private destroyed = false;

  get state(): PetState {
    return this.current;
  }

  get activeTasks(): AgentTask[] {
    return Array.from(this.tasks.values()).filter(
      (t) => t.status === "running" || t.status === "waiting"
    );
  }

  get errorTasks(): AgentTask[] {
    return Array.from(this.tasks.values()).filter((t) => t.status === "error");
  }

  upsertTask(task: Omit<AgentTask, "updatedAt"> & { updatedAt?: number }): boolean {
    if (this.destroyed) return false;
    this.cleanupTombstones(); // 惰性清理
    if (!isSafeId(task.agentId) || !isSafeId(task.taskId)) {
      console.error("upsertTask rejected: invalid agentId or taskId");
      return false;
    }
    if (!ALLOWED_STATUS.has(task.status)) {
      console.error("upsertTask rejected: invalid status", task.status);
      return false;
    }
    const startedAt = task.startedAt;
    const ts = task.updatedAt ?? startedAt;
    if (!Number.isFinite(startedAt) || startedAt <= 0 || !Number.isFinite(ts) || ts <= 0) {
      console.error("upsertTask rejected: invalid timestamp", { startedAt, ts });
      return false;
    }
    const key = taskKey(task.agentId, task.taskId);
    const tombTs = this.tombstones.get(key);
    if (tombTs !== undefined && ts <= tombTs) {
      console.warn(`upsertTask rejected: tombstone barrier ${ts} <= ${tombTs} for ${key}`);
      return false;
    }
    const existing = this.tasks.get(key);

    if (existing && (existing.status === "completed" || existing.status === "error")) {
      console.warn(`upsertTask rejected: terminal state ${existing.status} for ${key}`);
      return false;
    }

    const lastTs = this.lastAcceptedTs.get(key) ?? 0;
    if (ts <= lastTs) {
      console.warn(`upsertTask rejected: non-increasing timestamp ${ts} <= ${lastTs} for ${key}`);
      return false;
    }

    const next: AgentTask = {
      ...task,
      startedAt: existing?.startedAt ?? startedAt,
      updatedAt: ts,
    };
    this.tasks.set(key, next);
    this.lastAcceptedTs.set(key, ts);

    // 使用事件时间戳计算展示截止，而不是接收时间
    if (next.status === "error") {
      this.errorUntil = Math.max(this.errorUntil, ts + ERROR_DISPLAY_MS);
    }
    if (next.status === "completed") {
      this.doneUntil = Math.max(this.doneUntil, ts + DONE_DISPLAY_MS);
    }

    this.recompute();
    this.notifyTasks();
    return true;
  }

  removeTask(agentId: string, taskId: string, cancelledAt?: number): void {
    if (this.destroyed) return;
    const key = taskKey(agentId, taskId);
    const barrier = cancelledAt ?? this.lastAcceptedTs.get(key) ?? Date.now();
    this.tombstones.set(key, barrier);
    this.tasks.delete(key);
    this.cleanupTombstones();
    this.recompute();
    this.notifyTasks();
  }

  private cleanupTombstones(): void {
    const now = Date.now();
    // 大于 AgentEvent 30 分钟有效期，留 5 分钟余量
    const expire = 35 * 60 * 1000;
    const keys = Array.from(this.tombstones.keys());
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      const ts = this.tombstones.get(k);
      if (ts !== undefined && now - ts > expire) {
        this.tombstones.delete(k);
        this.lastAcceptedTs.delete(k);
      }
    }
  }

  clearCompleted(): void {
    if (this.destroyed) return;
    const keys = Array.from(this.tasks.keys());
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      const t = this.tasks.get(k);
      if (t && (t.status === "completed" || t.status === "error")) {
        this.tasks.delete(k);
        this.lastAcceptedTs.delete(k);
      }
    }
    this.errorUntil = 0;
    this.doneUntil = 0;
    this.clearTimers();
    this.recompute();
    this.notifyTasks();
  }

  private recompute(): void {
    if (this.destroyed) return;
    this.clearTimers();

    // 用户手动休眠优先，不被 Agent 状态覆盖
    if (this.manualSleep) {
      this.setState("sleeping");
      return;
    }

    const active = this.activeTasks;
    const now = Date.now();
    const showError = now < this.errorUntil && this.errorTasks.length > 0;
    const showDone = now < this.doneUntil;
    let next: PetState = "idle";

    if (showError) {
      next = "error";
      const remain = this.errorUntil - now;
      this.errorTimer = (globalThis.setTimeout || setTimeout)(() => {
        this.errorTimer = null;
        this.recompute();
      }, Math.max(100, remain));
    } else if (active.some((t) => t.status === "waiting")) {
      next = "waiting";
    } else if (active.some((t) => t.status === "running")) {
      next = "working";
    } else if (showDone) {
      next = "done";
      const remain = this.doneUntil - now;
      this.doneTimer = (globalThis.setTimeout || setTimeout)(() => {
        this.doneTimer = null;
        this.recompute();
      }, Math.max(100, remain));
    } else {
      next = "idle";
    }

    this.setState(next);
  }

  private clearTimers(): void {
    if (this.doneTimer !== null) {
      clearTimeout(this.doneTimer);
      this.doneTimer = null;
    }
    if (this.errorTimer !== null) {
      clearTimeout(this.errorTimer);
      this.errorTimer = null;
    }
  }

  setState(next: PetState): void {
    if (this.destroyed) return;
    // 手动休眠最高优先级：普通状态更新不能覆盖
    if (this.manualSleep && next !== "sleeping") {
      return;
    }
    if (next === this.current) return;
    const prev = this.current;
    this.current = next;
    this.listeners.forEach((fn) => {
      try {
        fn(next, prev);
      } catch (err) {
        console.error("State listener error:", err);
      }
    });
  }

  toggleSleep(): void {
    if (this.destroyed) return;
    this.manualSleep = !this.manualSleep;
    if (this.manualSleep) {
      this.setState("sleeping");
    } else {
      this.recompute();
    }
  }

  onChange(fn: StateListener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  onTasksChange(fn: TaskListener): () => void {
    this.taskListeners.add(fn);
    return () => this.taskListeners.delete(fn);
  }

  private notifyTasks(): void {
    const list = Array.from(this.tasks.values()).map((t) => ({ ...t }));
    this.taskListeners.forEach((fn) => {
      try {
        fn(list);
      } catch (err) {
        console.error("Task listener error:", err);
      }
    });
  }

  destroy(): void {
    this.destroyed = true;
    this.clearTimers();
    this.listeners.clear();
    this.taskListeners.clear();
  }

  reset(): void {
    if (this.destroyed) return;
    this.tasks.clear();
    this.lastAcceptedTs.clear();
    this.tombstones.clear();
    this.errorUntil = 0;
    this.doneUntil = 0;
    this.manualSleep = false;
    this.clearTimers();
    this.setState("idle");
    this.notifyTasks();
  }
}

export const petState = new PetStateManager();
