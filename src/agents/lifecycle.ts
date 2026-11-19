import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { config } from "../config.js";
import { logger } from "../logger.js";
import type { AgentInstance, ResolvedIdentity } from "../types.js";
import type { IdentityCatalog } from "../identity/catalog.js";
import type { IdentityProvisioner } from "../identity/provisioner.js";
import type { AgentRegistry } from "./registry.js";
import type { SlackGateway } from "../slack/gateway.js";
import type { ContainerRuntime, BindMount } from "../runtime/container-runtime.js";
import type { IdentityEnvironmentSecrets } from "../identity/environment-secrets.js";
import { AGENT_HOME, createContainerEnvironment } from "./container-environment.js";
import { OpenCodeClient } from "../opencode/client.js";
import { updateInstanceState, type InstanceState } from "../instance-state.js";
import { AgentActivityCoordinator } from "./activity.js";
import type { AgentInteractionService } from "./interactions.js";

function isNotFound(error: unknown): boolean {
  return typeof error === "object" && error !== null && "statusCode" in error &&
    (error as { statusCode: number }).statusCode === 404;
}

function toHostPath(containerPath: string, containerRoot: string, hostRoot: string): string {
  const relative = path.relative(containerRoot, containerPath);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error("Mount path is outside its configured root");
  }
  return path.join(hostRoot, relative);
}

export class AgentLifecycleService {
  constructor(
    private readonly catalog: IdentityCatalog,
    private readonly provisioner: IdentityProvisioner,
    private readonly runtime: ContainerRuntime,
    private readonly registry: AgentRegistry,
    private readonly slack: SlackGateway,
    private readonly environmentSecrets: IdentityEnvironmentSecrets,
    private readonly activity: AgentActivityCoordinator,
    private readonly interactions: AgentInteractionService
  ) {}

  private stateFile(id: string): string {
    return path.join(config.instanceRoot, id, "instance-state.json");
  }

  async create(identityId: string, displayName: string): Promise<AgentInstance> {
    const identity = await this.catalog.resolve(identityId);
    this.environmentSecrets.resolve(identity.manifest.environment ?? {});
    this.registry.registerIdentity({
      id: identity.manifest.id,
      version: identity.manifest.version,
      name: identity.manifest.name,
      description: identity.manifest.description,
      root: identity.root,
      fingerprint: identity.fingerprint
    });
    const id = crypto.randomUUID();
    const safeName = `${config.SLACK_CHANNEL_PREFIX}-${displayName.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-|-$/g, "").slice(0, 40)}-${id.slice(0, 6)}`;
    const sshPassphrase = identity.manifest.ssh?.passphrase_secret
      ? this.environmentSecrets.resolveSecret(identity.manifest.ssh.passphrase_secret)
      : undefined;
    let prepared: { root: string; workspace: string; state: string; sshKeyPath?: string } | undefined;
    let channelId: string | undefined;
    let containerId: string | undefined;
    let registered = false;
    try {
      prepared = await this.provisioner.prepare(identity, id, sshPassphrase);
      channelId = await this.slack.createPrivateChannel(safeName);
      const containerName = `agent-${id.slice(0, 12)}`;
      this.registry.create({
        id,
        identityId,
        identityVersion: identity.manifest.version,
        displayName,
        containerName,
        workspacePath: prepared.workspace,
        statePath: prepared.state,
        channelId
      });
      registered = true;
      await this.startPrepared(id, identity, prepared, containerName, value => { containerId = value; });
      const instance = this.registry.get(id)!;
      if (channelId) {
        await this.slack.postMessage(channelId,
          `Hello, I'm *${displayName}*. My identity is \`${identityId}@${identity.manifest.version}\`. How can I help?`);
      }
      return instance;
    } catch (error) {
      if (registered) {
        try { this.registry.update(id, { status: "error" }); }
        catch (updateError) {
          logger.warn({ err: updateError, instanceId: id }, "Could not mark failed agent creation as error");
        }
      }
      await this.rollbackCreate(id, channelId, containerId);
      throw error;
    }
  }

  private async rollbackCreate(id: string, channelId?: string, containerId?: string): Promise<void> {
    this.interactions.stopOpenCodeEventWatcher(id);
    if (containerId) {
      try { await this.runtime.remove(containerId); }
      catch (error) {
        logger.warn({ err: error, instanceId: id, containerId }, "Could not remove container after failed agent creation");
      }
    }
    if (channelId) {
      try { await this.slack.archiveChannel(channelId); }
      catch (error) {
        logger.warn({ err: error, instanceId: id, channelId }, "Could not archive Slack channel after failed agent creation");
      }
    }
    try { await fs.rm(path.join(config.instanceRoot, id), { recursive: true, force: true }); }
    catch (error) {
      logger.warn({ err: error, instanceId: id }, "Could not remove workspace after failed agent creation");
    }
    try { this.registry.remove(id); }
    catch (error) {
      logger.warn({ err: error, instanceId: id }, "Could not remove registry record after failed agent creation");
    }
  }

  private async startPrepared(
    id: string,
    identity: ResolvedIdentity,
    prepared: { root: string; workspace: string; state: string; sshKeyPath?: string },
    containerName: string,
    onContainerCreated?: (containerId: string) => void
  ): Promise<void> {
    const mounts: BindMount[] = [
      { source: toHostPath(prepared.workspace, config.instanceRoot, config.hostInstanceRoot), target: "/workspace" },
      { source: toHostPath(prepared.state, config.instanceRoot, config.hostInstanceRoot),
        target: `${AGENT_HOME}/.local/share/opencode` }
    ];
    if (prepared.sshKeyPath && identity.manifest.ssh) {
      const hostKeyPath = toHostPath(prepared.sshKeyPath, config.sshSecretsDir, config.hostSshSecretsDir);
      mounts.push({
        source: hostKeyPath,
        target: identity.manifest.ssh.mount_path ?? `${AGENT_HOME}/.ssh/id_ed25519`,
        readOnly: true
      });
    }
    const env = createContainerEnvironment(
      this.registry.getOpenCodePassword(id),
      this.environmentSecrets.resolve(identity.manifest.environment ?? {})
    );
    if (identity.manifest.user_data?.trim()) {
      const userDataDirectory = path.join(prepared.workspace, ".opencode-zookeeper");
      await fs.mkdir(userDataDirectory, { recursive: true });
      await fs.writeFile(path.join(userDataDirectory, "user-data.sh"), identity.manifest.user_data, { mode: 0o644 });
      if (process.platform !== "win32") await fs.chmod(userDataDirectory, 0o770);
    }
    const userDataSetup = identity.manifest.user_data?.trim()
      ? "set -e; if [ ! -f /workspace/.opencode-zookeeper/user-data-complete ]; then sh /workspace/.opencode-zookeeper/user-data.sh; touch /workspace/.opencode-zookeeper/user-data-complete; fi; "
      : "";

    const containerId = await this.runtime.create({
      name: containerName,
      image: config.AGENT_IMAGE,
      env,
      mounts,
      workingDirectory: identity.manifest.runtime?.working_directory ?? "/workspace",
      command: ["sh", "-lc", `${userDataSetup}exec opencode serve --hostname 0.0.0.0 --port ${config.OPENCODE_PORT}`]
    });
    onContainerCreated?.(containerId);
    this.registry.update(id, { containerId, status: "starting" });
    await this.runtime.start(containerId);
    const endpoint = await this.resolveContainerEndpoint(containerId);
    const client = new OpenCodeClient(endpoint, this.registry.getOpenCodePassword(id));
    await client.waitForHealth(config.AGENT_STARTUP_TIMEOUT_MS);
    const state = await updateInstanceState<InstanceState>(
      this.stateFile(id),
      async current => {
        if (!current.sessionId) {
          const session = await client.createSession(`${identity.manifest.name} - ${id.slice(0, 8)}`);
          current.sessionId = session.id;
        }
        current.identityFingerprint = identity.fingerprint;
        current.lastInteractionAt = Date.now();
      },
      { identityFingerprint: identity.fingerprint }
    );
    if (!state.sessionId) throw new Error("OpenCode session state is missing");
    this.registry.update(id, { opencodeUrl: endpoint, status: "running" });
    this.interactions.startOpenCodeEventWatcher(id, client, state.sessionId);
  }

  private async resolveContainerEndpoint(containerId: string): Promise<string> {
    const runtime = this.runtime as ContainerRuntime & { endpointFor?: (id: string, port: number) => Promise<string> };
    if (runtime.endpointFor) return runtime.endpointFor(containerId, config.OPENCODE_PORT);
    throw new Error("ContainerRuntime.endpointFor is not implemented. Configure a user-defined network and implement endpoint discovery.");
  }

  isProcessingInteraction(id: string): boolean {
    return this.activity.isProcessing(id);
  }

  async stopForIdle(id: string): Promise<void> {
    const pending = this.activity.getIdleStop(id);
    if (pending) return pending;
    if (this.isProcessingInteraction(id)) return;
    const instance = this.registry.get(id);
    if (!instance || instance.status !== "running") return;
    const operation = (async () => {
      if (this.isProcessingInteraction(id)) return;
      const current = this.registry.get(id);
      if (!current || current.status !== "running") return;
      this.interactions.stopOpenCodeEventWatcher(id);
      if (current.containerId) await this.runtime.stop(current.containerId);
      this.registry.update(id, { status: "idle", opencodeUrl: undefined });
      logger.info({ instanceId: id, containerId: current.containerId }, "Stopped idle agent container");
    })();
    this.activity.setIdleStop(id, operation);
    try { await operation; }
    finally { this.activity.clearIdleStop(id, operation); }
  }

  async ensureRunning(id: string): Promise<void> {
    const pending = this.activity.getResumeOperation(id);
    if (pending) return pending;
    const idleStop = this.activity.getIdleStop(id);
    if (idleStop) await idleStop;
    const instance = this.registry.get(id);
    if (!instance) throw new Error("Agent not found");
    if (instance.status === "running" && instance.containerId && instance.opencodeUrl) return;
    if (instance.status !== "idle" && instance.status !== "stopped") {
      throw new Error(`Agent cannot be resumed from status '${instance.status}'`);
    }
    const operation = this.restart(id);
    this.activity.setResumeOperation(id, operation);
    try { await operation; }
    finally { this.activity.clearResumeOperation(id, operation); }
  }

  async start(id: string): Promise<void> {
    let instance = this.registry.get(id);
    if (!instance) throw new Error("Agent not found");
    if (instance.containerId) {
      let runtimeStatus: string | undefined;
      try { runtimeStatus = await this.runtime.status(instance.containerId); }
      catch (error) { if (!isNotFound(error)) throw error; }
      if (runtimeStatus === "running" && instance.opencodeUrl) {
        this.registry.update(id, { status: "running" });
        return;
      }
      try { await this.runtime.remove(instance.containerId); }
      catch (error) { if (!isNotFound(error)) throw error; }
      this.registry.update(id, { status: "stopped", containerId: undefined, opencodeUrl: undefined });
      instance = this.registry.get(id)!;
    }
    const root = path.join(config.instanceRoot, id);
    const snapshot = JSON.parse(await fs.readFile(path.join(root, "identity-snapshot.json"), "utf8")) as {
      manifest: ResolvedIdentity["manifest"];
      fingerprint: string;
    };
    const workspace = path.join(root, "workspace");
    const opencodeConfig = JSON.parse(await fs.readFile(path.join(workspace, "opencode.json"), "utf8")) as Record<string, unknown>;
    const identity: ResolvedIdentity = {
      manifest: snapshot.manifest,
      root,
      instructions: await fs.readFile(path.join(workspace, "AGENTS.md"), "utf8"),
      opencodeConfig,
      repositories: [],
      skills: [],
      fingerprint: snapshot.fingerprint
    };
    const prepared = {
      root,
      workspace,
      state: path.join(root, "opencode-state"),
      sshKeyPath: identity.manifest.ssh?.mount_runtime
        ? path.join(config.sshSecretsDir, identity.manifest.ssh.key_ref)
        : undefined
    };
    await this.startPrepared(id, identity, prepared, instance.containerName);
  }

  async stop(id: string): Promise<void> {
    const instance = this.registry.get(id);
    if (!instance) throw new Error("Agent not found");
    this.interactions.stopOpenCodeEventWatcher(id);
    if (instance.containerId) await this.runtime.stop(instance.containerId);
    this.registry.update(id, { status: "stopped", opencodeUrl: undefined });
  }

  async stopByChannel(channelId: string): Promise<void> {
    const instance = this.registry.getByChannel(channelId);
    if (!instance || instance.status === "stopped") return;
    await this.stop(instance.id);
    logger.info({ instanceId: instance.id, channelId }, "Stopped agent for archived Slack channel");
  }

  async restart(id: string): Promise<void> {
    const instance = this.registry.get(id);
    if (!instance) throw new Error("Agent not found");
    this.interactions.stopOpenCodeEventWatcher(id);
    if (instance.containerId) {
      try { await this.runtime.stop(instance.containerId); }
      catch (error) { if (!isNotFound(error)) throw error; }
    }
    await this.start(id);
  }

  async destroy(id: string, archiveChannel = true): Promise<void> {
    const instance = this.registry.get(id);
    if (!instance) throw new Error("Agent not found");
    this.interactions.stopOpenCodeEventWatcher(id);
    if (instance.containerId) await this.runtime.remove(instance.containerId);
    if (archiveChannel && instance.slackChannelId) await this.slack.archiveChannel(instance.slackChannelId);
    await fs.rm(path.join(config.instanceRoot, id), { recursive: true, force: true });
    this.registry.remove(id);
  }

  async destroyByChannel(channelId: string): Promise<void> {
    const instance = this.registry.getByChannel(channelId);
    if (!instance) return;
    await this.destroy(instance.id, false);
    logger.info({ instanceId: instance.id, channelId }, "Destroyed agent for deleted Slack channel");
  }

  async recover(): Promise<void> {
    for (const instance of this.registry.list()) {
      if (instance.status === "running" || instance.status === "starting" || instance.status === "provisioning") {
        try { await this.restart(instance.id); }
        catch (error) {
          logger.error({ err: error, instanceId: instance.id }, "Agent recovery failed");
          this.registry.update(instance.id, { status: "error" });
        }
      }
    }
  }

  async reconcileContainerStatuses(): Promise<void> {
    for (const instance of this.registry.list()) {
      if (!instance.containerId) continue;
      try {
        const runtimeStatus = await this.runtime.status(instance.containerId);
        const status = runtimeStatus === "running" ? "running"
          : runtimeStatus === "paused" ? "paused"
          : runtimeStatus === "created" || runtimeStatus === "restarting" ? "starting"
          : runtimeStatus === "exited" || runtimeStatus === "dead" || runtimeStatus === "removing" ? "stopped"
          : undefined;
        if (status && this.registry.updateContainerStatus(instance.containerId, status)) {
          logger.info({ instanceId: instance.id, containerId: instance.containerId, status },
            "Reconciled agent container status");
        }
      } catch (error) {
        if ((error as { statusCode?: number }).statusCode === 404) {
          if (this.registry.updateContainerStatus(instance.containerId, "stopped")) {
            logger.info({ instanceId: instance.id, containerId: instance.containerId },
              "Marked missing agent container as stopped");
          }
        } else {
          logger.warn({ err: error, instanceId: instance.id, containerId: instance.containerId },
            "Could not inspect agent container status");
        }
      }
    }
  }
}
