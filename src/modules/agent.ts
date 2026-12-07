import type { AgentEvent, PetState } from "../types";
import { petState } from "./state";

type EventHandler = (event: AgentEvent) => void;

const MAX_ID_LEN = 128;
const ALLOWED_TYPES = new Set([
  "agent_started",
  "agent_working",
  "agent_waiting",
  "agent_completed",
  "agent_error",
  "agent_cancelled",
]);
const MAX_EVENT_AGE_MS = 30 * 60 * 1000;
const MAX_FUTURE_MS = 60_000;

function isValidId(s: unknown): s is string {
  if (typeof s !== "string") return false;
  const t = s.trim();
  if (t.length === 0 || t.length > MAX_ID_LEN) return false;
  return !/[\u0000-\u001F\u007F-\u009F]/.test(t);
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isValidEvent(event: unknown): event is AgentEvent {
  if (!event || typeof event !== "object") return false;
  const e = event as Partial<AgentEvent>;
  if (!e.event_type || !ALLOWED_TYPES.has(e.event_type)) return false;
  if (!isValidId(e.event_id)) return false;
  if (!isValidId(e.agent_id)) return false;
  if (!Number.isFinite(e.timestamp) || (e.timestamp as number) <= 0) return false;
  if (!isPlainObject(e.metadata)) return false;
  if (!isValidId(e.metadata.taskId)) return false;
  if (e.message !== undefined && typeof e.message !== "string") return false;
  const ts = e.timestamp as number;
  const now = Date.now();
  if (ts - now > MAX_FUTURE_MS) return false;
  if (now - ts > MAX_EVENT_AGE_MS) return false;
  return true;
}

export class AgentEventBus {
  private handlers: Map<string, Set<EventHandler>> = new Map();

  on(type: AgentEvent["event_type"] | "*", handler: EventHandler): () => void {
    const set = this.handlers.get(type) ?? new Set();
    set.add(handler);
    this.handlers.set(type, set);
    return () => set.delete(handler);
  }

  emit(event: AgentEvent): void {
    if (!isValidEvent(event)) {
      console.error("AgentEventBus.emit rejected: invalid or expired event", event);
      return;
    }
    const specific = this.handlers.get(event.event_type);
    const all = this.handlers.get("*");
    specific?.forEach((h) => {
      try {
        h(event);
      } catch (err) {
        console.error("Agent event handler error:", err);
      }
    });
    all?.forEach((h) => {
      try {
        h(event);
      } catch (err) {
        console.error("Agent event handler error:", err);
      }
    });
  }
}

export function applyAgentEvent(event: AgentEvent): boolean {
  if (!isValidEvent(event)) {
    console.error("applyAgentEvent rejected: invalid or expired event");
    return false;
  }

  const taskId = (event.metadata!.taskId as string).trim();

  if (event.event_type === "agent_cancelled") {
    petState.removeTask(event.agent_id.trim(), taskId, event.timestamp);
    return true;
  }

  let status: "running" | "waiting" | "completed" | "error" = "running";
  switch (event.event_type) {
    case "agent_started":
    case "agent_working":
      status = "running";
      break;
    case "agent_waiting":
      status = "waiting";
      break;
    case "agent_completed":
      status = "completed";
      break;
    case "agent_error":
      status = "error";
      break;
  }

  const accepted = petState.upsertTask({
    taskId,
    agentId: event.agent_id.trim(),
    status,
    message: event.message,
    startedAt: event.timestamp,
    updatedAt: event.timestamp,
  });

  if (!accepted) {
    console.warn(
      `applyAgentEvent rejected by state manager: ${event.agent_id}/${taskId} ${event.event_type}`
    );
  }
  return accepted;
}

/** @deprecated 保留兼容，建议使用 applyAgentEvent */
export function mapAgentEventToState(event: AgentEvent): PetState | null {
  switch (event.event_type) {
    case "agent_started":
    case "agent_working":
      return "working";
    case "agent_waiting":
      return "waiting";
    case "agent_completed":
      return "done";
    case "agent_error":
      return "error";
    default:
      return null;
  }
}

export const agentBus = new AgentEventBus();
