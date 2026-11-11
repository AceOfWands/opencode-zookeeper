import Docker from "dockerode";
import { config } from "../config.js";
import type { BindMount, ContainerRuntime, CreateContainerSpec } from "./container-runtime.js";

function bytes(value: string): number {
  const m = /^(\d+)([kmg])?$/i.exec(value);
  if (!m) throw new Error(`Invalid memory size: ${value}`);
  const n = Number(m[1]), u = (m[2] ?? "").toLowerCase();
  return n * (u === "k" ? 1024 : u === "m" ? 1024 ** 2 : u === "g" ? 1024 ** 3 : 1);
}

export class DockerRuntime implements ContainerRuntime {
  private docker = new Docker({ socketPath: config.DOCKER_SOCKET_PATH });
  async create(spec: CreateContainerSpec): Promise<string> {
    const binds = spec.mounts.map((m: BindMount) => `${m.source}:${m.target}${m.readOnly ? ":ro" : ""}`);
    const container = await this.docker.createContainer({
      Image: spec.image, name: spec.name, Env: Object.entries(spec.env).map(([k,v]) => `${k}=${v}`),
      Cmd: spec.command, WorkingDir: spec.workingDirectory ?? "/workspace",
      HostConfig: {
        Binds: binds, Memory: bytes(spec.memory ?? config.AGENT_MEMORY_LIMIT),
        NanoCpus: spec.nanoCpus ?? config.AGENT_NANO_CPUS, NetworkMode: spec.network ?? config.CONTAINER_NETWORK ?? "bridge",
        SecurityOpt: ["no-new-privileges:true"], CapDrop: ["ALL"], PidsLimit: 256, Init: true
      },
      Labels: { "com.example.slack-agent-orchestrator": "true" }
    });
    return container.id;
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
