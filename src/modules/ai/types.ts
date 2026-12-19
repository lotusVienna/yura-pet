export interface AIMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface StreamChunk {
  content: string;
  done: boolean;
  error?: string;
}

export interface ChatOptions {
  model: string;
  signal?: AbortSignal;
  temperature?: number;
  maxTokens?: number;
  timeoutMs?: number;
}

export interface AIProvider {
  id: string;
  listModels(): Promise<string[]>;
  testConnection(): Promise<boolean>;
  chatStream(
    messages: AIMessage[],
    options: ChatOptions,
    onChunk: (chunk: StreamChunk) => void
  ): Promise<void>;
}
