export interface BindMount { source: string; target: string; readOnly?: boolean; }
export interface CreateContainerSpec {
  name: string; image: string; env: Record<string, string>; mounts: BindMount[];
  command?: string[]; workingDirectory?: string; memory?: string; nanoCpus?: number; network?: string;
}
export interface ContainerStatusUpdate {
  containerId: string;
  status: "running" | "stopped" | "error" | "paused";
}
export interface ContainerRuntime {
  create(spec: CreateContainerSpec): Promise<string>;
  exec(
    id: string,
    command: string,
    args: string[],
    workingDirectory: string,
    env?: Record<string, string>
  ): Promise<{ output: string; exitCode: number }>;
  putTemporaryFile(id: string, sessionId: string, filename: string, content: Buffer): Promise<string>;
  start(id: string): Promise<void>;
  stop(id: string): Promise<void>;
  remove(id: string): Promise<void>;
  status(id: string): Promise<string>;
  logs(id: string, tail?: number): Promise<string>;
  endpointFor(id: string, port: number): Promise<string>;
  watchEvents(onStatus: (update: ContainerStatusUpdate) => void, onConnected?: () => Promise<void>): () => void;
}
