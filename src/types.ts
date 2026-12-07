export type PetState = "idle" | "working" | "waiting" | "done" | "error" | "sleeping";

export type TaskStatus = "running" | "waiting" | "completed" | "error";

export interface AgentTask {
  taskId: string;
  agentId: string;
  status: TaskStatus;
  message?: string;
  startedAt: number;
  updatedAt: number;
}

export interface AgentEvent {
  event_id: string;
  agent_id: string;
  event_type:
    | "agent_started"
    | "agent_working"
    | "agent_waiting"
    | "agent_completed"
    | "agent_error"
    | "agent_cancelled";
  timestamp: number;
  message?: string;
  metadata?: Record<string, unknown>;
}

export interface CharacterPack {
  id: string;
  name: string;
  version: string;
  author: string;
  resourceDir: string;
  animations: Partial<Record<PetState, AnimationConfig>>;
  defaultMessages: Partial<Record<PetState, string>>;
}

export interface AnimationConfig {
  type: "css" | "sprite" | "gif";
  src?: string;
  frames?: number;
  frameWidth?: number;
  frameHeight?: number;
  fps?: number;
  direction?: "horizontal" | "vertical";
  loop?: boolean;
}

export interface PluginManifest {
  id: string;
  name: string;
  version: string;
  permissions: string[];
  enabled: boolean;
}
