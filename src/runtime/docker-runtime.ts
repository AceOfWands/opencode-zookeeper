import Docker from "dockerode";
import { createInterface } from "node:readline";
import { config } from "../config.js";
import { logger } from "../logger.js";
import type { BindMount, ContainerRuntime, ContainerStatusUpdate, CreateContainerSpec } from "./container-runtime.js";

const managedContainerLabel = "com.example.slack-agent-orchestrator";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function destroyEventStream(stream: NodeJS.ReadableStream): void {
  if ("destroy" in stream && typeof stream.destroy === "function") stream.destroy();
}

function containerStatusUpdate(line: string): ContainerStatusUpdate | undefined {
  const parsed: unknown = JSON.parse(line);
  if (!isRecord(parsed)) return undefined;
  const action = typeof parsed.Action === "string" ? parsed.Action : parsed.status;
  const actor = isRecord(parsed.Actor) ? parsed.Actor : undefined;
  const attributes = actor && isRecord(actor.Attributes) ? actor.Attributes : undefined;
  const containerId = typeof actor?.ID === "string" ? actor.ID : parsed.id;
  if (typeof action !== "string" || typeof containerId !== "string") return undefined;

  if (action === "start" || action === "unpause") return { containerId, status: "running" };
  if (action === "pause") return { containerId, status: "paused" };
  if (action === "oom") return { containerId, status: "error" };
  if (action === "die") {
    const exitCode = attributes?.exitCode;
    return { containerId, status: exitCode !== undefined && String(exitCode) !== "0" ? "error" : "stopped" };
  }
  if (action === "stop" || action === "kill" || action === "destroy") return { containerId, status: "stopped" };
  return undefined;
}

function bytes(value: string): number {
  const m = /^(\d+)([kmg])?$/i.exec(value);
  if (!m) throw new Error(`Invalid memory size: ${value}`);
  const n = Number(m[1]), u = (m[2] ?? "").toLowerCase();
  return n * (u === "k" ? 1024 : u === "m" ? 1024 ** 2 : u === "g" ? 1024 ** 3 : 1);
}

export class DockerRuntime implements ContainerRuntime {
  private docker = new Docker({ socketPath: config.DOCKER_SOCKET_PATH });
  private imagePreparations = new Map<string, Promise<void>>();

  async create(spec: CreateContainerSpec): Promise<string> {
    await this.ensureImage(spec.image);
    const binds = spec.mounts.map((m: BindMount) => `${m.source}:${m.target}${m.readOnly ? ":ro" : ""}`);
    const container = await this.docker.createContainer({
      Image: spec.image, name: spec.name, Env: Object.entries(spec.env).map(([k,v]) => `${k}=${v}`),
      Cmd: spec.command, WorkingDir: spec.workingDirectory ?? "/workspace",
      HostConfig: {
        Binds: binds, Memory: bytes(spec.memory ?? config.AGENT_MEMORY_LIMIT),
        NanoCpus: spec.nanoCpus ?? config.AGENT_NANO_CPUS, NetworkMode: spec.network ?? config.CONTAINER_NETWORK ?? "bridge",
        SecurityOpt: ["no-new-privileges:true"], CapDrop: ["ALL"], PidsLimit: 256, Init: true
      },
      Labels: { [managedContainerLabel]: "true" }
    });
    return container.id;
  }

  private async ensureImage(image: string): Promise<void> {
    let preparation = this.imagePreparations.get(image);
    if (!preparation) {
      preparation = this.pullImageIfMissing(image);
      this.imagePreparations.set(image, preparation);
    }
    try {
      await preparation;
    } finally {
      if (this.imagePreparations.get(image) === preparation) this.imagePreparations.delete(image);
    }
  }

  private async pullImageIfMissing(image: string): Promise<void> {
    try {
      await this.docker.getImage(image).inspect();
      return;
    } catch (error) {
      if (typeof error !== "object" || error === null || !("statusCode" in error) || error.statusCode !== 404) {
        throw error;
      }
    }

    logger.info({ image }, "Agent image is missing; pulling it before container creation");
    const stream = await this.docker.pull(image);
    await new Promise<void>((resolve, reject) => {
      this.docker.modem.followProgress(stream, (error: Error | null) => {
        if (error) reject(error);
        else resolve();
      });
    });
    logger.info({ image }, "Agent image pull completed");
  }

  async start(id: string): Promise<void> { await this.docker.getContainer(id).start(); }
  async stop(id: string): Promise<void> {
    try { await this.docker.getContainer(id).stop({ t: 10 }); }
    catch (e) { if ((e as { statusCode?: number }).statusCode !== 304) throw e; }
  }
  async remove(id: string): Promise<void> {
    try { await this.docker.getContainer(id).remove({ force: true }); }
    catch (e) { if ((e as { statusCode?: number }).statusCode !== 404) throw e; }
  }
  async status(id: string): Promise<string> { return (await this.docker.getContainer(id).inspect()).State.Status; }
  watchEvents(onStatus: (update: ContainerStatusUpdate) => void, onConnected?: () => Promise<void>): () => void {
    let stopped = false;
    let stream: Awaited<ReturnType<Docker["getEvents"]>> | undefined;
    let reconnectTimer: NodeJS.Timeout | undefined;
    let retryDelay = 1_000;

    const scheduleReconnect = () => {
      if (stopped || reconnectTimer) return;
      reconnectTimer = setTimeout(() => {
        reconnectTimer = undefined;
        void connect();
      }, retryDelay);
      reconnectTimer.unref();
      retryDelay = Math.min(retryDelay * 2, 30_000);
    };

    const connect = async (): Promise<void> => {
      try {
        const nextStream = await this.docker.getEvents({
          filters: JSON.stringify({
            type: ["container"],
            event: ["start", "unpause", "pause", "die", "stop", "kill", "destroy", "oom"],
            label: [`${managedContainerLabel}=true`]
          })
        });
        if (stopped) {
          destroyEventStream(nextStream);
          return;
        }
        stream = nextStream;
        retryDelay = 1_000;
        logger.info("Connected to Docker container event stream");
        const lines = createInterface({ input: nextStream });
        void (async () => {
          try {
            for await (const line of lines) {
              if (!line.trim()) continue;
              let update: ContainerStatusUpdate | undefined;
              try {
                update = containerStatusUpdate(line);
              } catch (error) {
                logger.warn({ error }, "Could not parse Docker container event");
                continue;
              }
              if (!update) continue;
              try {
                onStatus(update);
              } catch (error) {
                logger.error({ error, containerId: update.containerId }, "Could not save Docker container status");
              }
            }
          } catch (error) {
            if (!stopped) logger.warn({ error }, "Docker container event stream failed");
          } finally {
            lines.close();
            if (stream === nextStream) stream = undefined;
            if (!stopped) {
              logger.warn("Docker container event stream closed; reconnecting");
              scheduleReconnect();
            }
          }
        })();
        if (onConnected) {
          try { await onConnected(); }
          catch (error) { logger.warn({ error }, "Could not reconcile container states after connecting to Docker events"); }
        }
      } catch (error) {
        if (!stopped) {
          logger.warn({ error, retryDelay }, "Could not connect to Docker container event stream");
          scheduleReconnect();
        }
      }
    };

    void connect();
    return () => {
      stopped = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (stream) destroyEventStream(stream);
    };
  }
  async logs(id: string, tail = 200): Promise<string> {
    const data = await this.docker.getContainer(id).logs({ stdout: true, stderr: true, tail, timestamps: true });
    return Buffer.isBuffer(data) ? data.toString() : String(data);
  }
  async endpointFor(id: string, port: number): Promise<string> {
    const info = await this.docker.getContainer(id).inspect();
    const networks = info.NetworkSettings.Networks ?? {};
    const ip = Object.values(networks).map(n => n.IPAddress).find(Boolean);
    if (!ip) throw new Error("Container has no reachable IP. Put orchestrator and agent containers on a shared user-defined network.");
    return `http://${ip}:${port}`;
  }
}
