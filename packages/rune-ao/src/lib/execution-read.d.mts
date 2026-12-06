export interface ExecutionRead {
  slot: number; timestamp: number; reply: unknown; message: Record<string, unknown> | null;
}
export function readExecutionAt(options: {
  node: string; process: string; timestamp: number; fetchImpl?: typeof fetch; signal?: AbortSignal;
}): Promise<ExecutionRead | null>;
