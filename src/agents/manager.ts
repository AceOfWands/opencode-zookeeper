import type { AgentInstance, ResolvedIdentity } from "../types.js";
import { IdentityCatalog } from "../identity/catalog.js";
import { IdentityProvisioner } from "../identity/provisioner.js";
import { AgentRegistry } from "./registry.js";
import type { PendingAgentQuestion } from "./questions.js";
import type { PendingAgentPermission } from "./permissions.js";
import type { ContainerRuntime } from "../runtime/container-runtime.js";
import {
  type OpenCodePermissionReply,
  type OpenCodeOAuthAuthorization,
  type OpenCodeProvider
} from "../opencode/client.js";
import { IdentityEnvironmentSecrets } from "../identity/environment-secrets.js";
import type { TelegramGateway } from "../telegram/gateway.js";
import {
  AgentWorkspaceService,
  type AgentToolCapabilities,
  type GitRepositoryAction
} from "./workspace.js";
import { AgentActivityCoordinator } from "./activity.js";
import { AgentInteractionService, type OpenCodeEventSubscriber } from "./interactions.js";
import { AgentLifecycleService } from "./lifecycle.js";

export type { AgentToolCapabilities, GitRepositoryAction } from "./workspace.js";

export class AgentManager {
  private readonly workspace: AgentWorkspaceService;
  private readonly activity = new AgentActivityCoordinator();
  private readonly interactions: AgentInteractionService;
  private readonly lifecycle: AgentLifecycleService;

  constructor(
    private readonly catalog: IdentityCatalog,
    private readonly provisioner: IdentityProvisioner,
    private readonly runtime: ContainerRuntime,
    private readonly registry: AgentRegistry,
    private readonly telegram: TelegramGateway,
    private readonly environmentSecrets: IdentityEnvironmentSecrets
  ) {
    this.workspace = new AgentWorkspaceService(runtime, registry, telegram, environmentSecrets);
    let lifecycle!: AgentLifecycleService;
    this.interactions = new AgentInteractionService(
      registry,
      telegram,
      this.activity,
      id => lifecycle.ensureRunning(id),
      runtime
    );
    lifecycle = new AgentLifecycleService(
      catalog,
      provisioner,
      runtime,
      registry,
      telegram,
      environmentSecrets,
      this.activity,
      this.interactions
    );
    this.lifecycle = lifecycle;
  }

  async create(identityId: string, displayName: string): Promise<AgentInstance> {
    return this.lifecycle.create(identityId, displayName);
  }

  async listProviderAuth(instanceId: string): Promise<{ providers: OpenCodeProvider[]; connected: string[]; oauthProviders: string[] }> {
    return this.interactions.listProviderAuth(instanceId);
  }

  async listModels(instanceId: string): Promise<Array<{ providerId: string; providerName: string; modelId: string; modelName: string }>> {
    return this.interactions.listModels(instanceId);
  }

  async setModel(instanceId: string, providerId: string, modelId: string): Promise<void> {
    await this.interactions.setModel(instanceId, providerId, modelId);
  }

  async selectSession(instanceId: string, sessionId: string) {
    return await this.interactions.selectSession(instanceId, sessionId);
  }

  async forkSession(instanceId: string) {
    return await this.interactions.forkSession(instanceId);
  }

  async renameSession(instanceId: string, title: string) {
    return await this.interactions.renameSession(instanceId, title);
  }

  async listSessions(instanceId: string, limit = 100, cursor?: string, search?: string) {
    return await this.interactions.listSessions(instanceId, limit, cursor, search);
  }

  async compactSession(instanceId: string): Promise<void> {
    await this.interactions.compactSession(instanceId);
  }

  async deleteSession(instanceId: string, sessionId: string) {
    return await this.interactions.deleteSession(instanceId, sessionId);
  }

  async createNewSession(instanceId: string, oldSessionTitle?: string): Promise<{ id: string; title?: string }> {
    return await this.interactions.createNewSession(instanceId, oldSessionTitle);
  }

  async getCurrentModel(instanceId: string): Promise<{ providerId: string; modelId: string; modelName?: string } | undefined> {
    return this.interactions.getCurrentModel(instanceId);
  }

  async authorizeProviderOAuth(instanceId: string, providerId: string): Promise<OpenCodeOAuthAuthorization> {
    return this.interactions.authorizeProviderOAuth(instanceId, providerId);
  }

  async completeProviderOAuth(instanceId: string, providerId: string, code?: string): Promise<void> {
    await this.interactions.completeProviderOAuth(instanceId, providerId, code);
  }

  async sendMessage(
    id: string,
    text: string,
    draft?: { onText: (text: string, kind?: "reasoning") => void | Promise<void> },
    attachment?: { filename: string; content: Buffer }
  ): Promise<string> {
    return this.interactions.sendMessage(id, text, draft, attachment);
  }

  async stopDraft(id: string): Promise<void> {
    await this.interactions.stopDraft(id);
  }

  subscribeOpenCodeEvent<T extends string>(id: string, type: T, subscriber: OpenCodeEventSubscriber<T>): () => void {
    return this.interactions.subscribeOpenCodeEvent(id, type, subscriber);
  }

  getPendingQuestion(channelId: string, threadTs: string): PendingAgentQuestion | undefined {
    return this.interactions.getPendingQuestion(channelId, threadTs);
  }

  async replyToQuestion(question: PendingAgentQuestion, userId: string, text: string): Promise<void> {
    await this.interactions.replyToQuestion(question, userId, text);
  }

  getPendingPermission(channelId: string, threadTs: string): PendingAgentPermission | undefined {
    return this.interactions.getPendingPermission(channelId, threadTs);
  }

  async replyToPermission(permission: PendingAgentPermission, userId: string, reply: OpenCodePermissionReply): Promise<void> {
    await this.interactions.replyToPermission(permission, userId, reply);
  }

  async start(id: string): Promise<void> {
    await this.lifecycle.start(id);
  }

  async stop(id: string): Promise<void> {
    await this.lifecycle.stop(id);
  }

  async sendTelegramFile(id: string, requestedPath: string, comment?: string): Promise<void> {
    await this.workspace.sendTelegramFile(id, requestedPath, comment);
  }

  async toolCapabilities(id: string): Promise<AgentToolCapabilities> {
    return this.workspace.toolCapabilities(id);
  }

  async gitRepositoryAction(
    id: string,
    action: GitRepositoryAction,
    requestedDestination: string,
    branch?: string,
    base?: string
  ): Promise<string> {
    return this.workspace.gitRepositoryAction(id, action, requestedDestination, branch, base);
  }

  isProcessingInteraction(id: string): boolean {
    return this.lifecycle.isProcessingInteraction(id);
  }

  async stopForIdle(id: string): Promise<void> {
    await this.lifecycle.stopForIdle(id);
  }

  async ensureRunning(id: string): Promise<void> {
    await this.lifecycle.ensureRunning(id);
  }

  async restart(id: string): Promise<void> {
    await this.lifecycle.restart(id);
  }

  async destroy(id: string): Promise<void> {
    await this.lifecycle.destroy(id);
  }


  async recover(): Promise<void> {
    await this.lifecycle.recover();
  }

  async reconcileContainerStatuses(): Promise<void> {
    await this.lifecycle.reconcileContainerStatuses();
  }

  get(id: string): AgentInstance | undefined { return this.registry.get(id); }
  list(): AgentInstance[] { return this.registry.list(); }
  identity(id: string): Promise<ResolvedIdentity> { return this.catalog.resolve(id); }
}
