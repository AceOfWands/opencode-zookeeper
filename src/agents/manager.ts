import fs from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import os from "node:os";
import { config } from "../config.js";
import { logger } from "../logger.js";
import type { AgentInstance, RepositorySpec, ResolvedIdentity } from "../types.js";
import { IdentityCatalog } from "../identity/catalog.js";
import { formatGitSshCommand, IdentityProvisioner } from "../identity/provisioner.js";
import { AgentRegistry } from "./registry.js";
import { AgentQuestionRegistry, type PendingAgentQuestion } from "./questions.js";
import { AgentPermissionRegistry, type PendingAgentPermission } from "./permissions.js";
import { parseQuestionAnswers } from "./question-answers.js";
import type { ContainerRuntime, BindMount } from "../runtime/container-runtime.js";
import {
  isOpenCodePermissionRequest,
  isOpenCodeQuestionRequest,
  OpenCodeClient,
  type OpenCodePermissionReply,
  type OpenCodeOAuthAuthorization,
  type OpenCodeProvider
} from "../opencode/client.js";
import { AGENT_HOME, createContainerEnvironment } from "./container-environment.js";
import { IdentityEnvironmentSecrets } from "../identity/environment-secrets.js";
import type { SlackGateway } from "../slack/gateway.js";
import { updateInstanceState, type InstanceState } from "../instance-state.js";

const MAX_SLACK_FILE_SIZE = 50 * 1024 * 1024;
export type GitRepositoryAction = "update" | "push" | "checkout";

export interface AgentToolCapabilities {
  files: boolean;
  git: Record<GitRepositoryAction, boolean>;
}

function isNotFound(error: unknown): boolean {
  return typeof error === "object" && error !== null && "statusCode" in error && error.statusCode === 404;
}

function isMissingFile(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

function toHostPath(containerPath: string, containerRoot: string, hostRoot: string): string {
  const relative = path.relative(containerRoot, containerPath);
  if (relative.startsWith("..") || path.isAbsolute(relative)) throw new Error("Mount path is outside its configured root");
  return path.join(hostRoot, relative);
}

export class AgentManager {
  private activeInteractions = new Map<string, number>();
  private idleStops = new Map<string, Promise<void>>();
  private resumeOperations = new Map<string, Promise<void>>();
  private eventWatchers = new Map<string, AbortController>();
  private readonly questions = new AgentQuestionRegistry();
  private readonly permissions = new AgentPermissionRegistry();

  constructor(
    private readonly catalog: IdentityCatalog,
    private readonly provisioner: IdentityProvisioner,
    private readonly runtime: ContainerRuntime,
    private readonly registry: AgentRegistry,
    private readonly slack: SlackGateway,
    private readonly environmentSecrets: IdentityEnvironmentSecrets
  ) {}

  private stateFile(id: string): string { return path.join(config.instanceRoot, id, "instance-state.json"); }

  async create(identityId: string, displayName: string): Promise<AgentInstance> {
    const identity = await this.catalog.resolve(identityId);
    this.environmentSecrets.resolve(identity.manifest.environment ?? {});
    this.registry.registerIdentity({
      id: identity.manifest.id, version: identity.manifest.version, name: identity.manifest.name,
      description: identity.manifest.description, root: identity.root, fingerprint: identity.fingerprint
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
        id, identityId, identityVersion: identity.manifest.version, displayName, containerName,
        workspacePath: prepared.workspace, statePath: prepared.state, channelId
      });
      registered = true;
      await this.startPrepared(id, identity, prepared, containerName, value => { containerId = value; });
      const instance = this.registry.get(id)!;
      if (channelId) await this.slack.postMessage(channelId,
        `Hello, I'm *${displayName}*. My identity is \`${identityId}@${identity.manifest.version}\`. How can I help?`);
      return instance;
    } catch (error) {
      if (registered) {
        try { this.registry.update(id, { status: "error" }); }
        catch (updateError) { logger.warn({ err: updateError, instanceId: id }, "Could not mark failed agent creation as error"); }
      }
      await this.rollbackCreate(id, channelId, containerId);
      throw error;
    }
  }

  private async rollbackCreate(id: string, channelId?: string, containerId?: string): Promise<void> {
    this.stopOpenCodeEventWatcher(id);
    if (containerId) {
      try { await this.runtime.remove(containerId); }
      catch (error) { logger.warn({ err: error, instanceId: id, containerId }, "Could not remove container after failed agent creation"); }
    }
    if (channelId) {
      try { await this.slack.archiveChannel(channelId); }
      catch (error) { logger.warn({ err: error, instanceId: id, channelId }, "Could not archive Slack channel after failed agent creation"); }
    }
    try { await fs.rm(path.join(config.instanceRoot, id), { recursive: true, force: true }); }
    catch (error) { logger.warn({ err: error, instanceId: id }, "Could not remove workspace after failed agent creation"); }
    try { this.registry.remove(id); }
    catch (error) { logger.warn({ err: error, instanceId: id }, "Could not remove registry record after failed agent creation"); }
  }

  private async startPrepared(id: string, identity: ResolvedIdentity,
    prepared: { root: string; workspace: string; state: string; sshKeyPath?: string },
    containerName: string,
    onContainerCreated?: (containerId: string) => void): Promise<void> {
    const mounts: BindMount[] = [
      { source: toHostPath(prepared.workspace, config.instanceRoot, config.hostInstanceRoot), target: "/workspace" },
      { source: toHostPath(prepared.state, config.instanceRoot, config.hostInstanceRoot), target: `${AGENT_HOME}/.local/share/opencode` }
    ];
    if (prepared.sshKeyPath && identity.manifest.ssh) {
      const hostKeyPath = toHostPath(prepared.sshKeyPath, config.sshSecretsDir, config.hostSshSecretsDir);
      mounts.push({ source: hostKeyPath, target: identity.manifest.ssh.mount_path ?? `${AGENT_HOME}/.ssh/id_ed25519`, readOnly: true });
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
    // Container IP is resolved on the host-side Docker network by inspection below.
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
    this.startOpenCodeEventWatcher(id, client, state.sessionId);
  }

  private startOpenCodeEventWatcher(id: string, client: OpenCodeClient, sessionId: string): void {
    this.stopOpenCodeEventWatcher(id);
    const controller = new AbortController();
    this.eventWatchers.set(id, controller);
    void this.watchOpenCodeEvents(id, sessionId, client, controller.signal).catch(error => {
      if (!controller.signal.aborted) {
        logger.error({ err: error, instanceId: id }, "OpenCode event watcher stopped unexpectedly");
      }
      if (this.eventWatchers.get(id) === controller) this.eventWatchers.delete(id);
    });
  }

  private stopOpenCodeEventWatcher(id: string): void {
    this.eventWatchers.get(id)?.abort();
    this.eventWatchers.delete(id);
  }

  private async watchOpenCodeEvents(
    id: string,
    sessionId: string,
    client: OpenCodeClient,
    signal: AbortSignal
  ): Promise<void> {
    while (!signal.aborted) {
      try {
        await this.deliverUndeliveredQuestions(id);
        await this.deliverUndeliveredPermissions(id);
        for await (const event of client.events(signal)) {
          if (signal.aborted) return;
          if (event.type === "question.asked") await this.handleQuestionEvent(id, sessionId, event.properties);
          if (event.type === "permission.asked") await this.handlePermissionEvent(id, sessionId, event.properties);
        }
        if (!signal.aborted) logger.warn({ instanceId: id }, "OpenCode event stream ended; reconnecting");
      } catch (error) {
        if (signal.aborted) return;
        logger.warn({ err: error, instanceId: id }, "OpenCode event stream failed; reconnecting");
      }
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
  }

  private async handleQuestionEvent(
    id: string,
    sessionId: string,
    properties: Record<string, unknown>
  ): Promise<void> {
    if (!isOpenCodeQuestionRequest(properties)) {
      logger.warn({ instanceId: id }, "Ignoring malformed OpenCode question event");
      return;
    }
    if (properties.sessionID !== sessionId) return;
    const instance = this.registry.get(id);
    if (!instance?.slackChannelId) throw new Error("Cannot deliver an agent question without a Slack channel");
    const created = this.questions.create({
      agentId: id,
      questionId: properties.id,
      sessionId: properties.sessionID,
      channelId: instance.slackChannelId,
      questions: properties.questions,
      status: "pending"
    });
    if (created) logger.info({ instanceId: id, questionId: properties.id }, "Received an OpenCode question");
    await this.deliverUndeliveredQuestions(id);
  }

  private async handlePermissionEvent(
    id: string,
    sessionId: string,
    properties: Record<string, unknown>
  ): Promise<void> {
    if (!isOpenCodePermissionRequest(properties)) {
      logger.warn({ instanceId: id }, "Ignoring malformed OpenCode permission event");
      return;
    }
    if (properties.sessionID !== sessionId) return;
    const instance = this.registry.get(id);
    if (!instance?.slackChannelId) throw new Error("Cannot deliver an agent permission without a Slack channel");
    const created = this.permissions.create(id, instance.slackChannelId, properties);
    if (created) {
      logger.info({ instanceId: id, permissionId: properties.id, permission: properties.permission },
        "Received an OpenCode permission request");
    }
    await this.deliverUndeliveredPermissions(id);
  }

  private async deliverUndeliveredQuestions(id: string): Promise<void> {
    const instance = this.registry.get(id);
    if (!instance?.slackChannelId) {
      if (this.questions.listUndelivered(id).length > 0) {
        throw new Error("Cannot deliver pending agent questions without a Slack channel");
      }
      return;
    }
    for (const question of this.questions.listUndelivered(id)) {
      const threadTs = await this.slack.postQuestion(instance.slackChannelId, instance.displayName, {
        id: question.questionId,
        sessionID: question.sessionId,
        questions: question.questions
      });
      this.questions.setThreadTs(id, question.questionId, threadTs);
      logger.info({ instanceId: id, questionId: question.questionId, threadTs }, "Posted agent question to Slack");
    }
  }

  private async deliverUndeliveredPermissions(id: string): Promise<void> {
    const instance = this.registry.get(id);
    if (!instance?.slackChannelId) {
      if (this.permissions.listUndelivered(id).length > 0) {
        throw new Error("Cannot deliver pending agent permissions without a Slack channel");
      }
      return;
    }
    for (const permission of this.permissions.listUndelivered(id)) {
      const threadTs = await this.slack.postPermission(instance.slackChannelId, instance.displayName, {
        id: permission.permissionId,
        sessionID: permission.sessionId,
        permission: permission.permission,
        patterns: permission.patterns,
        always: permission.always,
        metadata: permission.metadata,
        ...(permission.message ? { message: permission.message } : {})
      });
      this.permissions.setThreadTs(id, permission.permissionId, threadTs);
      logger.info({
        instanceId: id,
        permissionId: permission.permissionId,
        permission: permission.permission,
        threadTs
      }, "Posted agent permission request to Slack");
    }
  }
  private async resolveContainerEndpoint(containerId: string): Promise<string> {
    // Runtime abstraction intentionally exposes no engine-specific inspect method.
    // Container DNS works when orchestrator and agents share a user-defined network.
    // On the default bridge, use the runtime's inspect extension when available.
    const runtime = this.runtime as ContainerRuntime & { endpointFor?: (id: string, port: number) => Promise<string> };
    if (runtime.endpointFor) return runtime.endpointFor(containerId, config.OPENCODE_PORT);
    throw new Error("ContainerRuntime.endpointFor is not implemented. Configure a user-defined network and implement endpoint discovery.");
  }

  private async withOpenCodeClient<T>(id: string, action: (client: OpenCodeClient) => Promise<T>): Promise<T> {
    this.activeInteractions.set(id, (this.activeInteractions.get(id) ?? 0) + 1);
    try {
      const idleStop = this.idleStops.get(id);
      if (idleStop) await idleStop;
      await this.ensureRunning(id);
      const instance = this.registry.get(id);
      if (!instance?.containerId || !instance.opencodeUrl || instance.status !== "running") {
        throw new Error("Agent is not running");
      }
      const statePath = this.stateFile(id);
      await updateInstanceState<InstanceState>(
        statePath,
        state => { state.lastInteractionAt = Date.now(); },
        { identityFingerprint: "" }
      );
      return await action(new OpenCodeClient(instance.opencodeUrl, this.registry.getOpenCodePassword(id)));
    } finally {
      const remaining = (this.activeInteractions.get(id) ?? 1) - 1;
      if (remaining > 0) this.activeInteractions.set(id, remaining);
      else this.activeInteractions.delete(id);
    }
  }

  async listProviderAuth(instanceId: string): Promise<{
    providers: OpenCodeProvider[];
    connected: string[];
    oauthProviders: string[];
  }> {
    return this.withOpenCodeClient(instanceId, async client => {
      const [providers, methods] = await Promise.all([
        client.providers(),
        client.providerAuthMethods()
      ]);
      return {
        providers: providers.all,
        connected: providers.connected,
        oauthProviders: Object.entries(methods)
          .filter(([, authMethods]) => authMethods.some(method => method.type === "oauth"))
          .map(([providerId]) => providerId)
      };
    });
  }

  async authorizeProviderOAuth(instanceId: string, providerId: string): Promise<OpenCodeOAuthAuthorization> {
    return this.withOpenCodeClient(instanceId, async client => {
      const methods = await client.providerAuthMethods();
      const methodIndex = methods[providerId]?.findIndex(method => method.type === "oauth") ?? -1;
      if (methodIndex < 0) throw new Error(`Provider '${providerId}' does not offer OAuth authentication`);
      const authorization = await client.authorizeProviderOAuth(providerId, methodIndex);
      if (!authorization) throw new Error(`Provider '${providerId}' returned no OAuth authorization details`);
      return authorization;
    });
  }

  async completeProviderOAuth(instanceId: string, providerId: string, code?: string): Promise<void> {
    await this.withOpenCodeClient(instanceId, async client => {
      const methods = await client.providerAuthMethods();
      const methodIndex = methods[providerId]?.findIndex(method => method.type === "oauth") ?? -1;
      if (methodIndex < 0) throw new Error(`Provider '${providerId}' does not offer OAuth authentication`);
      const accepted = await client.providerOAuthCallback(providerId, methodIndex, code);
      if (!accepted) throw new Error(`Provider '${providerId}' did not accept the OAuth callback`);
    });
  }

  async sendMessage(id: string, text: string): Promise<string> {
    const count = this.activeInteractions.get(id) ?? 0;
    this.activeInteractions.set(id, count + 1);
    try {
      const idleStop = this.idleStops.get(id);
      if (idleStop) await idleStop;
      let instance = this.registry.get(id);
      if (!instance) throw new Error("Agent not found");
      if (instance.status === "idle" || instance.status === "stopped") {
        await this.ensureRunning(id);
        instance = this.registry.get(id);
      }
      if (!instance?.containerId || !instance.opencodeUrl || instance.status !== "running") {
        throw new Error("Agent is not running");
      }
      const statePath = this.stateFile(id);
      const state = JSON.parse(await fs.readFile(statePath, "utf8")) as InstanceState;
      if (!state.sessionId) throw new Error("OpenCode session state is missing");
      const saveInteractionTime = async () => {
        await updateInstanceState<InstanceState>(
          statePath,
          current => { current.lastInteractionAt = Date.now(); },
          { identityFingerprint: "", sessionId: state.sessionId }
        );
      };
      await saveInteractionTime();
      const client = new OpenCodeClient(instance.opencodeUrl, this.registry.getOpenCodePassword(id));
      const message = await client.prompt(state.sessionId, text);
      await saveInteractionTime();
      return OpenCodeClient.extractText(message) || "I completed the request but returned no text.";
    } finally {
      const remaining = (this.activeInteractions.get(id) ?? 1) - 1;
      if (remaining > 0) this.activeInteractions.set(id, remaining);
      else this.activeInteractions.delete(id);
    }
  }

  getPendingQuestion(channelId: string, threadTs: string): PendingAgentQuestion | undefined {
    return this.questions.getByThread(channelId, threadTs);
  }

  async replyToQuestion(question: PendingAgentQuestion, userId: string, text: string): Promise<void> {
    if (userId !== config.SLACK_OWNER_USER_ID) throw new Error("Only the configured Slack owner can answer agent questions");
    const instance = this.registry.getByChannel(question.channelId);
    if (!instance || instance.id !== question.agentId) throw new Error("Agent question channel is no longer available");
    const claimed = this.questions.claim(question.agentId, question.questionId);
    if (!claimed || claimed.channelId !== question.channelId || claimed.sessionId !== question.sessionId) {
      throw new Error("This agent question is no longer pending");
    }

    const count = this.activeInteractions.get(instance.id) ?? 0;
    this.activeInteractions.set(instance.id, count + 1);
    try {
      await this.ensureRunning(instance.id);
      const current = this.registry.get(instance.id);
      if (!current?.opencodeUrl) throw new Error("Agent is not running");
      const statePath = this.stateFile(instance.id);
      const state = JSON.parse(await fs.readFile(statePath, "utf8")) as InstanceState;
      if (state.sessionId !== claimed.sessionId) throw new Error("Agent session changed while the question was pending");
      const answers = parseQuestionAnswers({
        id: claimed.questionId,
        sessionID: claimed.sessionId,
        questions: claimed.questions
      }, text);
      const client = new OpenCodeClient(current.opencodeUrl, this.registry.getOpenCodePassword(instance.id));
      const accepted = await client.replyQuestion(claimed.questionId, answers);
      if (!accepted) throw new Error("OpenCode did not accept the answer to the pending question");
      await updateInstanceState<InstanceState>(
        statePath,
        current => { current.lastInteractionAt = Date.now(); },
        { identityFingerprint: "", sessionId: claimed.sessionId }
      );
      this.questions.markAnswered(instance.id, claimed.questionId);
    } catch (error) {
      this.questions.release(instance.id, claimed.questionId);
      throw error;
    } finally {
      const remaining = (this.activeInteractions.get(instance.id) ?? 1) - 1;
      if (remaining > 0) this.activeInteractions.set(instance.id, remaining);
      else this.activeInteractions.delete(instance.id);
    }
  }

  getPendingPermission(channelId: string, threadTs: string): PendingAgentPermission | undefined {
    return this.permissions.getByThread(channelId, threadTs);
  }

  async replyToPermission(
    permission: PendingAgentPermission,
    userId: string,
    reply: OpenCodePermissionReply
  ): Promise<void> {
    if (userId !== config.SLACK_OWNER_USER_ID) {
      throw new Error("Only the configured Slack owner can answer agent permission requests");
    }
    if (reply === "always" && permission.always.length === 0) {
      throw new Error("OpenCode did not provide a persistent permission scope");
    }
    const instance = this.registry.getByChannel(permission.channelId);
    if (!instance || instance.id !== permission.agentId) {
      throw new Error("Agent permission channel is no longer available");
    }
    const claimed = this.permissions.claim(permission.agentId, permission.permissionId);
    if (!claimed || claimed.channelId !== permission.channelId || claimed.sessionId !== permission.sessionId) {
      throw new Error("This agent permission request is no longer pending");
    }

    const count = this.activeInteractions.get(instance.id) ?? 0;
    this.activeInteractions.set(instance.id, count + 1);
    let replied = false;
    try {
      await this.ensureRunning(instance.id);
      const current = this.registry.get(instance.id);
      if (!current?.opencodeUrl) throw new Error("Agent is not running");
      const statePath = this.stateFile(instance.id);
      const state = JSON.parse(await fs.readFile(statePath, "utf8")) as InstanceState;
      if (state.sessionId !== claimed.sessionId) {
        throw new Error("Agent session changed while the permission request was pending");
      }
      await updateInstanceState<InstanceState>(
        statePath,
        current => { current.lastInteractionAt = Date.now(); },
        { identityFingerprint: "", sessionId: claimed.sessionId }
      );
      const client = new OpenCodeClient(current.opencodeUrl, this.registry.getOpenCodePassword(instance.id));
      const accepted = await client.replyPermission(claimed.sessionId, claimed.permissionId, reply);
      if (!accepted) throw new Error("OpenCode did not accept the permission decision");
      replied = true;
      this.permissions.markReplied(instance.id, claimed.permissionId);
    } catch (error) {
      if (!replied) this.permissions.release(instance.id, claimed.permissionId);
      throw error;
    } finally {
      const remaining = (this.activeInteractions.get(instance.id) ?? 1) - 1;
      if (remaining > 0) this.activeInteractions.set(instance.id, remaining);
      else this.activeInteractions.delete(instance.id);
    }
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
      manifest: ResolvedIdentity["manifest"]; fingerprint: string;
    };
    const workspace = path.join(root, "workspace");
    const opencodeConfig = JSON.parse(await fs.readFile(path.join(workspace, "opencode.json"), "utf8")) as Record<string, unknown>;
    const identity: ResolvedIdentity = {
      manifest: snapshot.manifest, root, instructions: await fs.readFile(path.join(workspace, "AGENTS.md"), "utf8"),
      opencodeConfig, repositories: [], skills: [], fingerprint: snapshot.fingerprint
    };
    const prepared = { root, workspace, state: path.join(root, "opencode-state"),
      sshKeyPath: identity.manifest.ssh?.mount_runtime ? path.join(config.sshSecretsDir, identity.manifest.ssh.key_ref) : undefined };
    await this.startPrepared(id, identity, prepared, instance.containerName);
  }

  async stop(id: string): Promise<void> {
    const instance = this.registry.get(id);
    if (!instance) throw new Error("Agent not found");
    this.stopOpenCodeEventWatcher(id);
    if (instance.containerId) await this.runtime.stop(instance.containerId);
    this.registry.update(id, { status: "stopped", opencodeUrl: undefined });
  }

  async stopByChannel(channelId: string): Promise<void> {
    const instance = this.registry.getByChannel(channelId);
    if (!instance || instance.status === "stopped") return;
    await this.stop(instance.id);
    logger.info({ instanceId: instance.id, channelId }, "Stopped agent for archived Slack channel");
  }

  async sendSlackFile(id: string, requestedPath: string, comment?: string): Promise<void> {
    const instance = this.registry.get(id);
    if (!instance) throw new Error("Agent not found");
    if (!instance.slackChannelId) throw new Error("Agent has no Slack channel");
    if (instance.status !== "running" && instance.status !== "idle") {
      throw new Error("Agent must be running to send files");
    }

    const root = path.join(config.instanceRoot, id);
    const snapshot = JSON.parse(await fs.readFile(path.join(root, "identity-snapshot.json"), "utf8")) as {
      manifest?: { outputs?: { files?: boolean } };
    };
    if (snapshot.manifest?.outputs?.files !== true) {
      throw new Error("File output is not enabled for this agent");
    }

    if (!requestedPath || requestedPath.includes("\\") || requestedPath.includes("\0")) {
      throw new Error("File path must be a workspace-relative POSIX path");
    }
    const workspacePath = requestedPath.startsWith("/workspace/")
      ? requestedPath.slice("/workspace/".length)
      : requestedPath;
    if (path.posix.isAbsolute(workspacePath)) {
      throw new Error("File path must be inside /workspace");
    }
    const normalizedPath = path.posix.normalize(workspacePath);
    if (normalizedPath === "." || normalizedPath === ".." || normalizedPath.startsWith("../")) {
      throw new Error("File path must identify a file inside /workspace");
    }

    const workspace = await fs.realpath(path.join(root, "workspace"));
    const filePath = path.resolve(workspace, ...normalizedPath.split("/"));
    const realFilePath = await fs.realpath(filePath);
    const relativeFilePath = path.relative(workspace, realFilePath);
    if (!relativeFilePath || relativeFilePath === ".." || relativeFilePath.startsWith(`..${path.sep}`) || path.isAbsolute(relativeFilePath)) {
      throw new Error("File path must resolve inside /workspace");
    }
    let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
    try {
      handle = await fs.open(realFilePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
      const stat = await handle.stat();
      if (!stat.isFile()) throw new Error("Only regular files can be sent to Slack");
      if (stat.size > MAX_SLACK_FILE_SIZE) throw new Error("Slack file exceeds the 50 MB limit");

      let openedInsideWorkspace = false;
      try {
        const openedRealPath = await fs.realpath(`/proc/self/fd/${handle.fd}`);
        const relativeOpenedPath = path.relative(workspace, openedRealPath);
        openedInsideWorkspace = relativeOpenedPath !== "" &&
          relativeOpenedPath !== ".." &&
          !relativeOpenedPath.startsWith(`..${path.sep}`) &&
          !path.isAbsolute(relativeOpenedPath);
      } catch {
        // Platforms without /proc/self/fd: verify the pathname and opened inode agree.
        const [currentRealPath, currentStat] = await Promise.all([
          fs.realpath(realFilePath),
          fs.lstat(realFilePath)
        ]);
        const relativeCurrentPath = path.relative(workspace, currentRealPath);
        const currentInsideWorkspace = relativeCurrentPath !== "" &&
          relativeCurrentPath !== ".." &&
          !relativeCurrentPath.startsWith(`..${path.sep}`) &&
          !path.isAbsolute(relativeCurrentPath);
        openedInsideWorkspace = currentInsideWorkspace &&
          currentStat.dev === stat.dev &&
          currentStat.ino === stat.ino;
      }
      if (!openedInsideWorkspace) {
        throw new Error("File path must resolve inside /workspace");
      }

      const content = await handle.readFile();
      if (content.byteLength > MAX_SLACK_FILE_SIZE) throw new Error("Slack file exceeds the 50 MB limit");

      await this.slack.uploadFile(
        instance.slackChannelId,
        path.basename(realFilePath).replace(/[\r\n]/g, "_"),
        content,
        comment
      );
    } finally {
      await handle?.close();
    }
  }

  private async readGitKnownHosts(): Promise<Buffer> {
    const candidates = [
      path.join(config.sshSecretsDir, "known_hosts"),
      path.join(os.homedir(), ".ssh", "known_hosts")
    ];
    for (const candidate of candidates) {
      try {
        const stat = await fs.stat(candidate);
        if (!stat.isFile()) throw new Error(`SSH known_hosts is not a regular file: ${candidate}`);
        return await fs.readFile(candidate);
      } catch (error) {
        if (!isMissingFile(error)) throw error;
      }
    }
    throw new Error("SSH known_hosts is required for Git operations in the helper container");
  }

  private async withGitHelper<T>(
    agentId: string,
    workspace: string,
    sshKeyPath: string | undefined,
    knownHosts: Buffer | undefined,
    sshPassphrase: string | undefined,
    operation: (helperId: string) => Promise<T>
  ): Promise<T> {
    const agentRoot = path.join(config.instanceRoot, agentId);
    const helperFiles = await fs.mkdtemp(path.join(agentRoot, "git-helper-"));
    let helperId: string | undefined;
    let operationFailed = false;
    try {
      const emptyHooks = path.join(helperFiles, "empty-hooks");
      await fs.mkdir(emptyHooks, { mode: 0o555 });
      if (process.platform !== "win32") await fs.chmod(emptyHooks, 0o555);

      const mounts: BindMount[] = [
        {
          source: toHostPath(workspace, config.instanceRoot, config.hostInstanceRoot),
          target: "/workspace"
        },
        {
          source: toHostPath(emptyHooks, config.instanceRoot, config.hostInstanceRoot),
          target: "/run/zookeeper/empty-hooks",
          readOnly: true
        }
      ];
      if (sshKeyPath) {
        const sshRoot = await fs.realpath(config.sshSecretsDir);
        mounts.push({
          source: toHostPath(sshKeyPath, sshRoot, config.hostSshSecretsDir),
          target: "/run/secrets/git-key",
          readOnly: true
        });
      }
      if (knownHosts) {
        const knownHostsFile = path.join(helperFiles, "known_hosts");
        await fs.writeFile(knownHostsFile, knownHosts, { mode: 0o600 });
        mounts.push({
          source: toHostPath(knownHostsFile, config.instanceRoot, config.hostInstanceRoot),
          target: "/run/secrets/known_hosts",
          readOnly: true
        });
      }

      const startupCommand = sshPassphrase
        ? [
            "cat > /tmp/zookeeper-ssh-askpass <<'EOF'",
            "#!/bin/sh",
            "printf '%s\\n' \"$ZK_SSH_PASSPHRASE\"",
            "EOF",
            "chmod 700 /tmp/zookeeper-ssh-askpass",
            "exec sleep infinity"
          ].join("\n")
        : "exec sleep infinity";
      helperId = await this.runtime.create({
        name: `git-${agentId.slice(0, 8)}-${crypto.randomUUID().slice(0, 8)}`,
        image: config.AGENT_IMAGE,
        env: {},
        mounts,
        workingDirectory: "/workspace",
        command: ["sh", "-lc", startupCommand],
        memory: "512m",
        nanoCpus: 1_000_000_000
      });
      await this.runtime.start(helperId);
      return await operation(helperId);
    } catch (error) {
      operationFailed = true;
      throw error;
    } finally {
      const cleanupErrors: unknown[] = [];
      if (helperId) {
        try {
          await this.runtime.remove(helperId);
        } catch (error) {
          cleanupErrors.push(error);
        }
      }
      try {
        await fs.rm(helperFiles, { recursive: true, force: true });
      } catch (error) {
        cleanupErrors.push(error);
      }
      if (cleanupErrors.length > 0) {
        logger.error({ errors: cleanupErrors, agentId, helperId }, "Could not fully clean up Git helper");
        if (!operationFailed) throw new AggregateError(cleanupErrors, "Could not fully clean up Git helper");
      }
    }
  }

  async toolCapabilities(id: string): Promise<AgentToolCapabilities> {
    if (!this.registry.get(id)) throw new Error("Agent not found");
    const snapshot = JSON.parse(await fs.readFile(
      path.join(config.instanceRoot, id, "identity-snapshot.json"),
      "utf8"
    )) as {
      manifest?: {
        outputs?: {
          files?: boolean;
          git?: Partial<Record<GitRepositoryAction, boolean>>;
        };
      };
    };
    return {
      files: snapshot.manifest?.outputs?.files === true,
      git: {
        update: snapshot.manifest?.outputs?.git?.update === true,
        push: snapshot.manifest?.outputs?.git?.push === true,
        checkout: snapshot.manifest?.outputs?.git?.checkout === true
      }
    };
  }

  async gitRepositoryAction(
    id: string,
    action: GitRepositoryAction,
    requestedDestination: string,
    branch?: string
  ): Promise<string> {
    const instance = this.registry.get(id);
    if (!instance) throw new Error("Agent not found");
    if (instance.status !== "running" && instance.status !== "idle") {
      throw new Error("Agent must be running to manage repositories");
    }

    const root = path.join(config.instanceRoot, id);
    const snapshot = JSON.parse(await fs.readFile(path.join(root, "identity-snapshot.json"), "utf8")) as {
      manifest?: {
        outputs?: { git?: Partial<Record<GitRepositoryAction, boolean>> };
        repositories?: RepositorySpec[];
        ssh?: { key_ref: string; passphrase_secret?: string };
      };
      repositories?: RepositorySpec[];
    };
    if (snapshot.manifest?.outputs?.git?.[action] !== true) {
      throw new Error(`Git ${action} is not enabled for this agent`);
    }

    const repositories = snapshot.repositories ?? snapshot.manifest.repositories ?? [];
    const repository = repositories.find(candidate => candidate.destination === requestedDestination);
    if (!repository) throw new Error("Repository destination is not configured for this agent");
    if (!requestedDestination || path.isAbsolute(requestedDestination) || /^[\\/]/.test(requestedDestination) ||
      requestedDestination.split(/[\\/]/).includes("..")) {
      throw new Error("Configured repository destination is invalid");
    }
    if (action === "checkout" && (!branch || branch.length > 255 || /[\u0000-\u0020\u007f]/.test(branch))) {
      throw new Error("A valid branch name is required");
    }

    const workspace = await fs.realpath(path.join(root, "workspace"));
    const destinationParts = requestedDestination.split(/[\\/]/).filter(part => part && part !== ".");
    if (destinationParts.length === 0) throw new Error("Configured repository destination is invalid");
    const repositoryPath = path.resolve(workspace, ...destinationParts);
    const relativePath = path.relative(workspace, repositoryPath);
    if (!relativePath || relativePath === ".." || relativePath.startsWith(`..${path.sep}`) || path.isAbsolute(relativePath)) {
      throw new Error("Repository destination must identify a repository inside /workspace");
    }

    let currentPath = workspace;
    for (const part of destinationParts) {
      currentPath = path.join(currentPath, part);
      const stat = await fs.lstat(currentPath);
      if (stat.isSymbolicLink()) throw new Error("Repository destination cannot contain symbolic links");
    }
    if (!(await fs.stat(repositoryPath)).isDirectory()) {
      throw new Error("Configured repository destination is not a directory");
    }

    const containerDirectory = path.posix.join("/workspace", ...destinationParts);
    const usesSsh = action !== "checkout" &&
      (repository.url.startsWith("git@") || /^ssh:\/\//i.test(repository.url));
    let sshKeyPath: string | undefined;
    let sshPassphrase: string | undefined;
    let knownHosts: Buffer | undefined;
    if (usesSsh) {
      knownHosts = await this.readGitKnownHosts();
      const ssh = snapshot.manifest?.ssh;
      if (ssh) {
        if (path.basename(ssh.key_ref) !== ssh.key_ref || ssh.key_ref.includes("..")) {
          throw new Error("Invalid SSH key reference in agent identity snapshot");
        }
        const sshRoot = await fs.realpath(config.sshSecretsDir);
        sshKeyPath = await fs.realpath(path.join(sshRoot, ssh.key_ref));
        const relativeKeyPath = path.relative(sshRoot, sshKeyPath);
        if (!relativeKeyPath || relativeKeyPath === ".." ||
          relativeKeyPath.startsWith(`..${path.sep}`) || path.isAbsolute(relativeKeyPath)) {
          throw new Error("SSH key is outside the SSH secrets directory");
        }
        if (!(await fs.stat(sshKeyPath)).isFile()) throw new Error("SSH key is not a regular file");
        if (ssh.passphrase_secret) {
          sshPassphrase = this.environmentSecrets.resolveSecret(ssh.passphrase_secret);
        }
      }
    }

    const configEntries: Array<[string, string]> = [
      ["core.hooksPath", "/run/zookeeper/empty-hooks"],
      ["credential.helper", ""],
      ["protocol.allow", "never"],
      ["protocol.ssh.allow", "always"],
      ["protocol.https.allow", "always"],
      ["protocol.http.allow", "always"],
      ["protocol.file.allow", "always"],
      ["protocol.ext.allow", "never"],
      ["core.fsmonitor", "false"],
      ["safe.directory", containerDirectory]
    ];
    const gitEnvironment = (withSshCredentials: boolean, filterDrivers: string[] = []) => {
      const entries = [...configEntries];
      for (const driver of filterDrivers) {
        entries.push(
          [`filter.${driver}.smudge`, ""],
          [`filter.${driver}.process`, ""],
          [`filter.${driver}.clean`, ""]
        );
      }
      const env: Record<string, string> = {
        GIT_TERMINAL_PROMPT: "0",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_COUNT: String(entries.length)
      };
      entries.forEach(([key, value], index) => {
        env[`GIT_CONFIG_KEY_${index}`] = key;
        env[`GIT_CONFIG_VALUE_${index}`] = value;
      });
      if (withSshCredentials && usesSsh) {
        env.GIT_SSH_COMMAND = sshKeyPath
          ? formatGitSshCommand("/run/secrets/git-key", process.platform, "/run/secrets/known_hosts")
          : "ssh -o StrictHostKeyChecking=yes -o UserKnownHostsFile=/run/secrets/known_hosts";
        if (sshPassphrase) {
          env.SSH_ASKPASS = "/tmp/zookeeper-ssh-askpass";
          env.SSH_ASKPASS_REQUIRE = "force";
          env.DISPLAY = "zookeeper";
          env.ZK_SSH_PASSPHRASE = sshPassphrase;
        }
      }
      return env;
    };
    const runGit = (helperId: string, args: string[], withSshCredentials = false, filterDrivers: string[] = []) =>
      this.runtime.exec(
        helperId,
        "git",
        args,
        containerDirectory,
        gitEnvironment(withSshCredentials, filterDrivers)
      );
    const assertGitRoot = async (helperId: string) => {
      const result = await runGit(helperId, ["rev-parse", "--show-toplevel"]);
      if (result.exitCode !== 0) {
        throw new Error(result.output.trim() || `Git repository root lookup failed (exit code ${result.exitCode})`);
      }
      const actualRoot = result.output.trim();
      if (actualRoot !== containerDirectory) {
        throw new Error(
          `Configured destination is not the root of a Git repository (expected ${containerDirectory}, got ${actualRoot || "no root"})`
        );
      }
    };
    const assertConfiguredUpstream = async (helperId: string, push: boolean): Promise<string> => {
      const upstream = await runGit(helperId, [
        "rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"
      ]);
      throwGitError(upstream, "upstream lookup");
      const upstreamRef = upstream.output.trim();
      if (!upstreamRef.startsWith("origin/") || upstreamRef.length === "origin/".length) {
        throw new Error("Git branch must track a branch on the configured origin remote");
      }
      const remote = await runGit(helperId, [
        "remote", "get-url", ...(push ? ["--push"] : []), "origin"
      ]);
      throwGitError(remote, "remote lookup");
      if (remote.output.trim() !== repository.url) {
        throw new Error("Git origin does not match the repository URL configured for this identity");
      }
      return upstreamRef.slice("origin/".length);
    };
    const throwGitError = (result: { output: string; exitCode: number }, operation: string): void => {
      if (result.exitCode !== 0) {
        throw new Error(result.output.trim() || `Git ${operation} failed (exit code ${result.exitCode})`);
      }
    };
    const runInHelper = (
      withSshCredentials: boolean,
      operation: (helperId: string) => Promise<string>
    ) => this.withGitHelper(
      id,
      workspace,
      withSshCredentials ? sshKeyPath : undefined,
      withSshCredentials ? knownHosts : undefined,
      withSshCredentials ? sshPassphrase : undefined,
      operation
    );

    if (action === "update") {
      await runInHelper(true, async helperId => {
        await assertGitRoot(helperId);
        const upstreamBranch = await assertConfiguredUpstream(helperId, false);
        const result = await runGit(helperId, [
          "fetch", "--upload-pack=git-upload-pack", "origin", upstreamBranch
        ], true);
        throwGitError(result, "fetch");
        return result.output.trim();
      });
      return runInHelper(false, async helperId => {
        await assertGitRoot(helperId);
        const filters = await runGit(helperId, [
          "config", "--local", "--name-only", "--get-regexp", "^filter\\..*\\.(smudge|process|clean)$"
        ]);
        if (filters.exitCode !== 0 && filters.exitCode !== 1) throwGitError(filters, "filter inspection");
        const filterDrivers = [...new Set(filters.output.split(/\r?\n/)
          .map(line => /^filter\.(.+)\.(?:smudge|process|clean)$/i.exec(line)?.[1])
          .filter((driver): driver is string => Boolean(driver)))];
        const merge = await runGit(helperId, ["merge", "--ff-only", "FETCH_HEAD"], false, filterDrivers);
        throwGitError(merge, "update");
        return merge.output.trim() || `Git update completed for ${requestedDestination}.`;
      });
    }

    return runInHelper(action === "push", async helperId => {
      await assertGitRoot(helperId);
      if (action === "checkout") {
        const branchResult = await runGit(helperId, ["check-ref-format", "--branch", branch!]);
        if (branchResult.exitCode !== 0) throw new Error("Invalid branch name");
        const result = await runGit(helperId, ["switch", branch!]);
        throwGitError(result, "checkout");
        return result.output.trim() || `Git checkout completed for ${requestedDestination}.`;
      }
      const upstreamBranch = await assertConfiguredUpstream(helperId, true);
      const result = await runGit(helperId, [
        "push", "--no-verify", "origin", `HEAD:refs/heads/${upstreamBranch}`
      ], true);
      throwGitError(result, "push");
      return result.output.trim() || `Git push completed for ${requestedDestination}.`;
    });
  }

  isProcessingInteraction(id: string): boolean {
    return (this.activeInteractions.get(id) ?? 0) > 0;
  }

  async stopForIdle(id: string): Promise<void> {
    const pending = this.idleStops.get(id);
    if (pending) return pending;
    if (this.isProcessingInteraction(id)) return;
    const instance = this.registry.get(id);
    if (!instance || instance.status !== "running") return;
    const operation = (async () => {
      if (this.isProcessingInteraction(id)) return;
      const current = this.registry.get(id);
      if (!current || current.status !== "running") return;
      this.stopOpenCodeEventWatcher(id);
      if (current.containerId) await this.runtime.stop(current.containerId);
      this.registry.update(id, { status: "idle", opencodeUrl: undefined });
      logger.info({ instanceId: id, containerId: current.containerId }, "Stopped idle agent container");
    })();
    this.idleStops.set(id, operation);
    try { await operation; }
    finally { if (this.idleStops.get(id) === operation) this.idleStops.delete(id); }
  }

  async ensureRunning(id: string): Promise<void> {
    const pending = this.resumeOperations.get(id);
    if (pending) return pending;
    const idleStop = this.idleStops.get(id);
    if (idleStop) await idleStop;
    const instance = this.registry.get(id);
    if (!instance) throw new Error("Agent not found");
    if (instance.status === "running" && instance.containerId && instance.opencodeUrl) return;
    if (instance.status !== "idle" && instance.status !== "stopped") {
      throw new Error(`Agent cannot be resumed from status '${instance.status}'`);
    }
    const operation = this.restart(id);
    this.resumeOperations.set(id, operation);
    try { await operation; }
    finally { if (this.resumeOperations.get(id) === operation) this.resumeOperations.delete(id); }
  }

  async restart(id: string): Promise<void> {
    const instance = this.registry.get(id);
    if (!instance) throw new Error("Agent not found");
    this.stopOpenCodeEventWatcher(id);
    if (instance.containerId) {
      try { await this.runtime.stop(instance.containerId); }
      catch (error) { if (!isNotFound(error)) throw error; }
    }
    await this.start(id);
  }

  async destroy(id: string, archiveChannel = true): Promise<void> {
    const instance = this.registry.get(id);
    if (!instance) throw new Error("Agent not found");
    this.stopOpenCodeEventWatcher(id);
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
          logger.info({ instanceId: instance.id, containerId: instance.containerId, status }, "Reconciled agent container status");
        }
      } catch (error) {
        if ((error as { statusCode?: number }).statusCode === 404) {
          if (this.registry.updateContainerStatus(instance.containerId, "stopped")) {
            logger.info({ instanceId: instance.id, containerId: instance.containerId }, "Marked missing agent container as stopped");
          }
        } else {
          logger.warn({ err: error, instanceId: instance.id, containerId: instance.containerId }, "Could not inspect agent container status");
        }
      }
    }
  }

  get(id: string): AgentInstance | undefined { return this.registry.get(id); }
  list(): AgentInstance[] { return this.registry.list(); }
  identity(id: string): Promise<ResolvedIdentity> { return this.catalog.resolve(id); }
}
