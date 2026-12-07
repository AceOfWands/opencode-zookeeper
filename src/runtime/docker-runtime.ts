import Docker from "dockerode";
import fs from "node:fs/promises";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { randomUUID } from "node:crypto";
import * as tar from "tar-stream";
import { config } from "../config.js";
import { logger } from "../logger.js";
import type { BindMount, ContainerRuntime, ContainerStatusUpdate, CreateContainerSpec } from "./container-runtime.js";

const managedContainerLabel = "com.example.slack-agent-orchestrator";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasStatusCode(error: unknown, statusCode: number): boolean {
  return typeof error === "object" && error !== null && "statusCode" in error && error.statusCode === statusCode;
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
  private networkPreparations = new Map<string, Promise<void>>();
  private orchestratorContainerIdPromise?: Promise<string | undefined>;

  async putTemporaryFile(id: string, sessionId: string, filename: string, content: Buffer): Promise<string> {
    if (!/^[A-Za-z0-9_-]+$/.test(sessionId)) {
      throw new Error("Invalid OpenCode session ID");
    }
    const safeName = filename.replace(/[\\/\x00-\x1f\x7f]/g, "_").slice(0, 120);
    const name = !safeName || safeName === "." || safeName === ".." ? "attachment" : safeName;
    const directory = `telegram-${randomUUID()}`;
    const identity = await this.exec(id, "sh", ["-c", "id -u && id -g"], "/workspace");
    const ids = identity.output.trim().split(/\s+/);
    if (identity.exitCode !== 0 || ids.length !== 2 || !ids.every(value => /^\d+$/.test(value))) {
      throw new Error("Could not determine the agent user and group IDs");
    }
    const uid = Number(ids[0]);
    const gid = Number(ids[1]);
    const temporaryPath = `/tmp/${directory}`;
    const sessionDirectory = `/workspace/.sessions/${sessionId}`;
    const destination = `${sessionDirectory}/${directory}`;
    const archive = tar.pack();
    archive.entry({ name: directory, type: "directory", mode: 0o700, uid, gid });
    archive.entry({ name: `${directory}/${name}`, mode: 0o600, uid, gid }, content);
    archive.finalize();
    const stream = new PassThrough();
    archive.on("error", error => stream.destroy(error));
    archive.pipe(stream);
    try {
      await this.docker.getContainer(id).putArchive(stream, { path: "/tmp" });
      const move = await this.exec(id, "sh", [
        "-c",
        'set -e; test ! -L /workspace/.sessions; mkdir -p "$3"; test ! -L "$3"; test ! -e "$2"; test ! -L "$2"; mv -- "$1" "$2"',
        "telegram-upload", temporaryPath, destination, sessionDirectory
      ], "/workspace");
      if (move.exitCode !== 0) throw new Error(`Could not move Telegram attachment into workspace: ${move.output}`);
    } catch (error) {
      try {
        const cleanup = await this.exec(id, "rm", ["-rf", "--", temporaryPath], "/workspace");
        if (cleanup.exitCode !== 0) throw new Error(cleanup.output);
      } catch (cleanupError) {
        logger.warn({ err: cleanupError, containerId: id }, "Could not remove temporary Telegram upload");
      }
      throw error;
    }
    return `${destination}/${name}`;
  }

  async create(spec: CreateContainerSpec): Promise<string> {
    const network = spec.network ?? config.CONTAINER_NETWORK ?? "bridge";
    const orchestratorContainerId = await this.orchestratorContainerId();
    await this.ensureNetwork(network, orchestratorContainerId);
    await this.ensureImage(spec.image);
    const binds = spec.mounts.map((m: BindMount) => `${m.source}:${m.target}${m.readOnly ? ":ro" : ""}`);
    const port = `${config.OPENCODE_PORT}/tcp`;
    const hostPortBindings = orchestratorContainerId
      ? undefined
      : { [port]: [{ HostIp: "127.0.0.1", HostPort: "0" }] };
    const container = await this.docker.createContainer({
      Image: spec.image, User: "agent", name: spec.name, Env: Object.entries(spec.env).map(([k,v]) => `${k}=${v}`),
      Cmd: spec.command, WorkingDir: spec.workingDirectory ?? "/workspace",
      ExposedPorts: hostPortBindings ? { [port]: {} } : undefined,
      HostConfig: {
        Binds: binds, Memory: bytes(spec.memory ?? config.AGENT_MEMORY_LIMIT),
        NanoCpus: spec.nanoCpus ?? config.AGENT_NANO_CPUS, NetworkMode: network,
        PortBindings: hostPortBindings,
        SecurityOpt: ["no-new-privileges:true"], CapDrop: ["ALL"], PidsLimit: 256, Init: true
      },
      Labels: { [managedContainerLabel]: "true" }
    });
    return container.id;
  }

  async exec(
    id: string,
    command: string,
    args: string[],
    workingDirectory: string,
    env: Record<string, string> = {}
  ): Promise<{ output: string; exitCode: number }> {
    const execution = await this.docker.getContainer(id).exec({
      Cmd: [command, ...args],
      AttachStdout: true,
      AttachStderr: true,
      Tty: false,
      User: "agent",
      WorkingDir: workingDirectory,
      Env: Object.entries(env).map(([key, value]) => `${key}=${value}`)
    });
    const stream = await execution.start({ hijack: true, stdin: false });
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const maxOutputLength = 64 * 1024;
    let output = "";
    let truncated = false;
    const collect = (chunk: Buffer | string) => {
      const text = Buffer.isBuffer(chunk) ? chunk.toString() : chunk;
      const remaining = maxOutputLength - output.length;
      if (remaining > 0) output += text.slice(0, remaining);
      if (text.length > remaining) truncated = true;
    };
    stdout.on("data", collect);
    stderr.on("data", collect);
    const drained = new Promise<void>((resolve, reject) => {
      let endedStreams = 0;
      const finish = () => {
        endedStreams++;
        if (endedStreams === 2) resolve();
      };
      stdout.once("end", finish);
      stderr.once("end", finish);
      stdout.once("error", reject);
      stderr.once("error", reject);
      stream.once("error", reject);
    });
    const endOutputs = () => {
      stdout.end();
      stderr.end();
    };
    stream.once("end", endOutputs);
    stream.once("close", endOutputs);
    this.docker.modem.demuxStream(stream, stdout, stderr);
    await drained;
    const result = await execution.inspect();
    return {
      output: truncated ? `${output}\n[output truncated]` : output,
      exitCode: result.ExitCode ?? -1
    };
  }

  private orchestratorContainerId(): Promise<string | undefined> {
    if (!this.orchestratorContainerIdPromise) {
      this.orchestratorContainerIdPromise = this.findOrchestratorContainerId();
    }
    return this.orchestratorContainerIdPromise;
  }

  private async findOrchestratorContainerId(): Promise<string | undefined> {
    let candidate = process.env.HOSTNAME?.trim();
    if (!candidate) {
      try {
        candidate = (await fs.readFile("/etc/hostname", "utf8")).trim();
      } catch (error) {
        if (!isRecord(error) || error.code !== "ENOENT") throw error;
      }
    }
    if (!candidate) return undefined;
    try {
      return (await this.docker.getContainer(candidate).inspect()).Id;
    } catch (error) {
      if (hasStatusCode(error, 404)) return undefined;
      throw error;
    }
  }

  private async ensureNetwork(name: string, orchestratorContainerId?: string): Promise<void> {
    if (name === "bridge" || name === "host" || name === "none" || name.startsWith("container:")) return;
    let preparation = this.networkPreparations.get(name);
    if (!preparation) {
      preparation = this.createOrConnectNetwork(name, orchestratorContainerId);
      this.networkPreparations.set(name, preparation);
    }
    try {
      await preparation;
    } finally {
      if (this.networkPreparations.get(name) === preparation) this.networkPreparations.delete(name);
    }
  }

  private async createOrConnectNetwork(name: string, orchestratorContainerId?: string): Promise<void> {
    let network = this.docker.getNetwork(name);
    try {
      await network.inspect();
    } catch (error) {
      if (!hasStatusCode(error, 404)) throw error;
      logger.info({ network: name }, "Agent network is missing; creating a bridge network");
      try {
        network = await this.docker.createNetwork({ Name: name, Driver: "bridge", CheckDuplicate: true });
      } catch (createError) {
        if (!hasStatusCode(createError, 409)) throw createError;
        network = this.docker.getNetwork(name);
        await network.inspect();
      }
    }

    if (!orchestratorContainerId) {
      logger.info({ network: name }, "Orchestrator runs on the host; agent containers will use loopback-published ports");
      return;
    }
    if (Object.hasOwn((await this.docker.getContainer(orchestratorContainerId).inspect()).NetworkSettings?.Networks ?? {}, name)) return;
    await network.connect({ Container: orchestratorContainerId });
    logger.info({ network: name, containerId: orchestratorContainerId }, "Connected orchestrator to agent network");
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
      if (!hasStatusCode(error, 404)) throw error;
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
                logger.warn({ err: error }, "Could not parse Docker container event");
                continue;
              }
              if (!update) continue;
              try {
                onStatus(update);
              } catch (error) {
                logger.error({ err: error, containerId: update.containerId }, "Could not save Docker container status");
              }
            }
          } catch (error) {
            if (!stopped) logger.warn({ err: error }, "Docker container event stream failed");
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
          catch (error) { logger.warn({ err: error }, "Could not reconcile container states after connecting to Docker events"); }
        }
      } catch (error) {
        if (!stopped) {
          logger.warn({ err: error, retryDelay }, "Could not connect to Docker container event stream");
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
    if (!await this.orchestratorContainerId()) {
      const bindings = info.NetworkSettings.Ports?.[`${port}/tcp`];
      const hostPort = bindings?.find(binding => binding.HostPort)?.HostPort;
      if (!hostPort) throw new Error(`Container port ${port} is not published to the host`);
      return `http://127.0.0.1:${hostPort}`;
    }
    const networks = info.NetworkSettings.Networks ?? {};
    const ip = Object.values(networks).map(n => n.IPAddress).find(Boolean);
    if (!ip) throw new Error("Container has no reachable IP. Put orchestrator and agent containers on a shared user-defined network.");
    return `http://${ip}:${port}`;
  }
}
