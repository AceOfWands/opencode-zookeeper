import fs from "node:fs/promises";
import path from "node:path";
import { config } from "../config.js";
import { logger } from "../logger.js";
import type { AgentRegistry } from "./registry.js";
import type { TelegramGateway } from "../telegram/gateway.js";
import { AgentQuestionRegistry, type PendingAgentQuestion } from "./questions.js";
import { AgentPermissionRegistry, type PendingAgentPermission } from "./permissions.js";
import { parseQuestionAnswers } from "./question-answers.js";
import { legacyModelForSession, updateInstanceState, type InstanceState } from "../instance-state.js";
import { AgentActivityCoordinator } from "./activity.js";
import { describeToolEdit, isFinishedFileTool, newFileDiff, prepareDiffFile, prepareTextFile, toolCounts } from "./tool-diff.js";
import type { ContainerRuntime } from "../runtime/container-runtime.js";
import {
  isOpenCodePermissionRequest,
  isOpenCodeQuestionRequest,
  OpenCodeClient,
  OpenCodeInteractionError,
  type OpenCodeEvent,
  type OpenCodePermissionReply,
  type OpenCodeOAuthAuthorization,
  type OpenCodeProvider,
  type OpenCodeSession,
  type OpenCodeSessionsResponse
} from "../opencode/client.js";

export type OpenCodeEventSubscriber<T extends string = string> =
  (event: OpenCodeEvent & { type: T }) => void | Promise<void>;

export class DraftGenerationStoppedError extends Error {
  constructor() {
    super("Draft generation stopped");
    this.name = "DraftGenerationStoppedError";
  }
}

export class OAuthUnsupportedError extends Error {
  constructor(readonly providerId: string) {
    super(`Provider '${providerId}' does not offer OAuth authentication`);
    this.name = "OAuthUnsupportedError";
  }
}

export class AgentInteractionService {
  private readonly questions = new AgentQuestionRegistry();
  private readonly permissions = new AgentPermissionRegistry();
  private readonly eventWatchers = new Map<string, { controller: AbortController; unsubscribe: () => void }>();
  private readonly sentToolCalls = new Map<string, Set<string>>();
  private readonly eventSubscribers = new Map<string, Set<{
    handle: (event: OpenCodeEvent) => void | Promise<void>;
    reconnectOnError: boolean;
  }>>();
  private readonly draftListeners = new Map<string, {
    sessionId: string;
    onText: (text: string, kind?: "reasoning") => void | Promise<void>;
    resolve: (text: string) => void;
    reject: (error: Error) => void;
    text: string;
    textParts: Map<string, string>;
    reasoningParts: Map<string, string>;
    activeReasoningPartId: string | undefined;
    partTypes: Map<string, "text" | "reasoning">;
    pendingDeltas: Map<string, string>;
    assistantMessageIds: Set<string>;
    waitingForInteractions: Set<string>;
    pendingSessionIdle: boolean;
    client: OpenCodeClient;
  }>();

  constructor(
    private readonly registry: AgentRegistry,
    private readonly telegram: TelegramGateway,
    private readonly activity: AgentActivityCoordinator,
    private readonly ensureRunning: (id: string) => Promise<void>,
    private readonly runtime?: ContainerRuntime
  ) {}

  private stateFile(id: string): string {
    return path.join(config.instanceRoot, id, "instance-state.json");
  }

  startOpenCodeEventWatcher(id: string, client: OpenCodeClient, sessionId: string): void {
    this.stopOpenCodeEventWatcher(id);
    const controller = new AbortController();
    const unsubscribe = [
      this.registerOpenCodeEventSubscriber(id, "question.asked", event => this.handleQuestionEvent(id, sessionId, event.properties), true),
      this.registerOpenCodeEventSubscriber(id, "permission.asked", event => this.handlePermissionEvent(id, sessionId, event.properties), true),
      this.registerOpenCodeEventSubscriber(id, "message.part.updated", event => this.handleToolEvent(id, sessionId, event), false),
      ...(["message.part.updated", "message.part.delta", "message.updated", "session.idle", "session.error"] as const)
        .map(type => this.registerOpenCodeEventSubscriber(id, type, event => this.handleDraftEvent(id, sessionId, client, event), true))
    ];
    const watcher = { controller, unsubscribe: () => unsubscribe.forEach(unsubscribe => unsubscribe()) };
    this.eventWatchers.set(id, watcher);
    void this.watchOpenCodeEvents(id, client, controller.signal).catch(error => {
      if (!controller.signal.aborted) {
        logger.error({ err: error, instanceId: id }, "OpenCode event watcher stopped unexpectedly");
      }
      if (this.eventWatchers.get(id) === watcher) {
        watcher.unsubscribe();
        this.eventWatchers.delete(id);
        this.sentToolCalls.delete(id);
      }
    });
  }

  stopOpenCodeEventWatcher(id: string): void {
    const watcher = this.eventWatchers.get(id);
    watcher?.controller.abort();
    watcher?.unsubscribe();
    this.eventWatchers.delete(id);
    this.sentToolCalls.delete(id);
  }

  private async handleToolEvent(id: string, sessionId: string, event: OpenCodeEvent): Promise<void> {
    const part = event.properties.part;
    if (!isFinishedFileTool(part) || part.sessionID !== sessionId) return;
    const seen = this.sentToolCalls.get(id) ?? new Set<string>();
    this.sentToolCalls.set(id, seen);
    if (seen.has(part.callID)) return;

    const topicId = this.registry.get(id)?.telegramTopicId;
    if (!topicId) throw new Error("Cannot deliver a tool diff without a Telegram topic");
    const description = describeToolEdit(part, config.DIFF_SHARE_FILE);
    const metadata = part.state.metadata;
    if (!config.DIFF_SHARE_FILE) {
      const notice = !toolCounts(part) ? "\nDiff counts unavailable."
        : part.tool === "write" && metadata?.exists === false
          ? "\nCounts are based on requested content; formatting may change them." : "";
      await this.telegram.postMessage(topicId, `${description}${notice}`);
      seen.add(part.callID);
      return;
    }
    let diff = typeof metadata?.diff === "string" ? metadata.diff : "";
    const writeContent = part.tool === "write" && typeof part.state.input?.content === "string"
      ? part.state.input.content : undefined;
    let caption = description;
    if (!diff && writeContent !== undefined && metadata?.exists === false) {
      diff = newFileDiff(writeContent);
      if (diff) caption = `New file: requested content; formatting may change it.\n${description}`;
    }
    if (part.tool === "apply_patch" && Array.isArray(metadata?.files) && metadata.files.length) {
      const sections = metadata.files.map((file: unknown, index: number) => {
        if (typeof file !== "object" || file === null || Array.isArray(file)) {
          throw new Error("Malformed apply_patch file metadata");
        }
        const record = file as Record<string, unknown>;
        const name = [record.relativePath, record.filePath, record.file]
          .find(value => typeof value === "string" && value.length > 0) ?? `file ${index + 1}`;
        const patch = typeof record.patch === "string" ? record.patch : record.diff;
        return `File: ${name}\n${typeof patch === "string" && patch.trim() ? patch : "(diff unavailable)"}`;
      });
      diff = sections.join("\n\n");
    }
    const filePath = part.tool === "apply_patch" ? "changes"
      : typeof part.state.input?.filePath === "string" ? part.state.input.filePath : description;
    const file = diff
      ? prepareDiffFile(diff, filePath)
      : writeContent !== undefined ? prepareTextFile(writeContent, filePath) : null;
    if (file) {
      if (!diff) {
        caption = metadata?.exists === false
          ? `New file: empty requested content; formatting may change it.\n${description}`
          : `Requested content; previous file content and diff counts unavailable. Formatting may change it.\n${description}`;
      }
      await this.telegram.uploadFile(topicId, file.filename, file.buffer, caption.slice(0, 1000).replace(/[\uD800-\uDBFF]$/, ""));
    } else {
      await this.telegram.postMessage(topicId, `${description}\n${diff.trim() || writeContent !== undefined ? "Attachment exceeds the configured size limit or has no content." : "Diff unavailable."}`);
    }
    seen.add(part.callID);
  }

  subscribeOpenCodeEvent<T extends string>(id: string, type: T, subscriber: OpenCodeEventSubscriber<T>): () => void {
    return this.registerOpenCodeEventSubscriber(id, type, subscriber, false);
  }

  private registerOpenCodeEventSubscriber<T extends string>(
    id: string, type: T, subscriber: OpenCodeEventSubscriber<T>, reconnectOnError: boolean
  ): () => void {
    let subscribers = this.eventSubscribers.get(id);
    if (!subscribers) {
      subscribers = new Set();
      this.eventSubscribers.set(id, subscribers);
    }
    const registered = {
      handle: (event: OpenCodeEvent) => {
        if (event.type === type) return subscriber({ ...event, type });
      },
      reconnectOnError
    };
    subscribers.add(registered);
    return () => {
      subscribers.delete(registered);
      if (subscribers.size === 0 && this.eventSubscribers.get(id) === subscribers) {
        this.eventSubscribers.delete(id);
      }
    };
  }

  private async dispatchOpenCodeEvent(id: string, event: OpenCodeEvent, signal: AbortSignal): Promise<void> {
    const errors: unknown[] = [];
    const subscribers = this.eventSubscribers.get(id);
    if (!subscribers) return;
    for (const subscriber of [...subscribers]) {
      if (signal.aborted) return;
      if (!subscribers.has(subscriber)) continue;
      try {
        await subscriber.handle(event);
      } catch (error) {
        logger.warn({ err: error, instanceId: id, eventType: event.type }, "OpenCode event subscriber failed");
        if (subscriber.reconnectOnError) errors.push(error);
      }
    }
    if (errors.length) throw new AggregateError(errors, "OpenCode event dispatch failed");
  }

  private async watchOpenCodeEvents(
    id: string,
    client: OpenCodeClient,
    signal: AbortSignal
  ): Promise<void> {
    while (!signal.aborted) {
      try {
        await this.deliverUndeliveredQuestions(id);
        await this.deliverUndeliveredPermissions(id);
        for await (const event of client.events(signal)) {
          if (signal.aborted) return;
          await this.dispatchOpenCodeEvent(id, event, signal);
        }
        if (!signal.aborted) logger.warn({ instanceId: id }, "OpenCode event stream ended; reconnecting");
      } catch (error) {
        if (signal.aborted) return;
        logger.warn({ err: error, instanceId: id }, "OpenCode event stream failed; reconnecting");
      }
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
  }

  private async handleDraftEvent(
    id: string,
    sessionId: string,
    client: OpenCodeClient,
    event: OpenCodeEvent
  ): Promise<void> {
    const listener = this.draftListeners.get(id);
    if (!listener || listener.sessionId !== sessionId) return;
    const eventSessionId = event.properties.sessionID
      ?? (typeof event.properties.part === "object" && event.properties.part !== null
        ? (event.properties.part as Record<string, unknown>).sessionID
        : undefined);
    if (typeof eventSessionId === "string" && eventSessionId !== sessionId) return;

    if (event.type === "session.error") {
      if (event.properties.sessionID !== sessionId) return;
      this.draftListeners.delete(id);
      listener.reject(new OpenCodeInteractionError(event.properties.error));
      return;
    }

    if (event.type === "message.part.updated" || event.type === "message.part.delta") {
      if (event.type === "message.part.updated") {
        const part = event.properties.part;
        if (typeof part !== "object" || part === null) return;
        const record = part as Record<string, unknown>;

        if (record.type === "step-start" && typeof record.messageID === "string") {
          listener.assistantMessageIds.add(record.messageID);
          return;
        }

        const partId = typeof record.id === "string" ? record.id : undefined;
        if (!partId) return;
        if (record.type !== "text" && record.type !== "reasoning" && record.type !== "thinking") return;
        if (record.type === "text"
          && (!listener.assistantMessageIds.size
            || (typeof record.messageID === "string"
              && !listener.assistantMessageIds.has(record.messageID)))) return;

        const partType = record.type === "text" ? "text" : "reasoning";
        if (typeof record.messageID === "string") {
          if (partType === "reasoning") listener.assistantMessageIds.add(record.messageID);
        }
        listener.partTypes.set(partId, partType);

        const parts = partType === "text" ? listener.textParts : listener.reasoningParts;
        const pending = listener.pendingDeltas.get(partId);
        if (typeof record.text === "string" && record.text.length > 0) {
          parts.set(partId, record.text);
          listener.pendingDeltas.delete(partId);
        } else if (pending) {
          parts.set(partId, (parts.get(partId) ?? "") + pending);
          listener.pendingDeltas.delete(partId);
        }
        if (partType === "reasoning") listener.activeReasoningPartId = partId;
        if (partType === "text") listener.activeReasoningPartId = undefined;
        listener.text = [...listener.textParts.values()].join("\n").trim();
        if (listener.text) await listener.onText(listener.text);
        else if (listener.activeReasoningPartId) {
          await listener.onText(listener.reasoningParts.get(listener.activeReasoningPartId) ?? "", "reasoning");
        } else await listener.onText("");
        return;
      }

      if (event.properties.field !== "text") return;
      if (typeof event.properties.delta !== "string") return;
      const messageId = typeof event.properties.messageID === "string"
        ? event.properties.messageID
        : undefined;
      if (!messageId) return;
      const partId = typeof event.properties.partID === "string"
        ? event.properties.partID
        : undefined;
      if (!partId) return;

      const partType = listener.partTypes.get(partId);
      if (!partType) {
        listener.pendingDeltas.set(partId, (listener.pendingDeltas.get(partId) ?? "") + event.properties.delta);
        return;
      }

      const parts = partType === "text" ? listener.textParts : listener.reasoningParts;
      if (partType === "reasoning") listener.activeReasoningPartId = partId;
      if (partType === "text") listener.activeReasoningPartId = undefined;
      parts.set(partId, (parts.get(partId) ?? "") + event.properties.delta);
      listener.text = [...listener.textParts.values()].join("\n").trim();
      if (listener.text) await listener.onText(listener.text);
      else if (listener.activeReasoningPartId) {
        await listener.onText(listener.reasoningParts.get(listener.activeReasoningPartId) ?? "", "reasoning");
      } else await listener.onText("");
    }

    if (event.type === "message.updated") {
      const message = event.properties.info;
      if (typeof message === "object" && message !== null) {
        const record = message as Record<string, unknown>;
        if (record.role === "assistant" && typeof record.id === "string") {
          if (typeof record.sessionID === "string" && record.sessionID !== sessionId) return;
          listener.assistantMessageIds.add(record.id);
          if (record.sessionID === sessionId && record.error !== undefined) {
            this.draftListeners.delete(id);
            listener.reject(new OpenCodeInteractionError(record.error));
            return;
          }
        }
      }
    }

    if (event.type === "session.idle") {
      if (listener.waitingForInteractions.size > 0) {
        listener.pendingSessionIdle = true;
        return;
      }
      await this.finishDraft(id, listener, client);
    }
  }

  private formatContextTokens(value: number): string {
    if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(value % 1_000_000 === 0 ? 0 : 1)}M`;
    if (value >= 1_000) return `${(value / 1_000).toFixed(value % 1_000 === 0 ? 0 : 1)}k`;
    return String(value);
  }

  private formatPinnedContext(
    identity: string,
    providerId?: string,
    modelId?: string,
    used?: number,
    limit?: number
  ): string {
    const lines = [
      `Identita: ${identity}`,
      `Provider/modello: ${providerId && modelId ? `${providerId}/${modelId}` : "n/d"}`
    ];
    if (used === undefined) {
      lines.unshift(limit
        ? `Utilizzo: n/d\nLimite: ${this.formatContextTokens(limit)}`
        : "Utilizzo: n/d");
      return lines.join("\n");
    }
    if (!limit || limit <= 0) {
      lines.unshift(`Utilizzati: ${this.formatContextTokens(used)} token`);
      return lines.join("\n");
    }
    const boundedUsed = Math.min(used, limit);
    const percentage = Math.round((boundedUsed / limit) * 100);
    lines.unshift(
      `${this.formatContextTokens(boundedUsed)} / ${this.formatContextTokens(limit)} token (${percentage}%)`
    );
    return lines.join(" | ");
  }

  private async updatePinnedContext(id: string, sessionId: string, client: OpenCodeClient): Promise<void> {
    const instance = this.registry.get(id);
    if (!instance?.telegramTopicId) return;
    const identity = `${instance.identityId}@${instance.identityVersion}`;

    let used: number | undefined;
    try {
      const messages = await client.messages(sessionId, 20);
      const latestAssistant = [...messages].reverse().find(message =>
        message.info?.role === "assistant"
      );
      if (latestAssistant) used = OpenCodeClient.extractContextUsage(latestAssistant);
    } catch (error) {
      logger.warn({ err: error, instanceId: id, sessionId }, "Could not read context usage for pinned message");
    }

    let limit: number | undefined;
    let providerId: string | undefined;
    let modelId: string | undefined;
    try {
      const state = JSON.parse(await fs.readFile(this.stateFile(id), "utf8")) as InstanceState;
      const legacyModel = legacyModelForSession(state, sessionId);
      const session = await client.session(sessionId);
      const selected = legacyModel
        ? { providerID: legacyModel.providerID, id: legacyModel.modelID }
        : session.data.model;
      if (selected) {
        providerId = selected.providerID;
        modelId = selected.id;
        const providers = await client.providers();
        const provider = providers.all.find(item => item.id === selected.providerID);
        const model = provider?.models?.[selected.id];
        limit = model?.limit?.context
          ?? model?.contextWindow
          ?? model?.context_window;
      }
    } catch (error) {
      logger.warn({ err: error, instanceId: id, sessionId }, "Could not read context limit for pinned message");
    }

    const text = this.formatPinnedContext(identity, providerId, modelId, used, limit);
    const statePath = this.stateFile(id);
    const state = JSON.parse(await fs.readFile(statePath, "utf8")) as InstanceState;
    if (typeof this.telegram.editPinnedMessage === "function" && state.pinnedTelegramMessageId) {
      try {
        await this.telegram.editPinnedMessage(instance.telegramTopicId, state.pinnedTelegramMessageId, text);
      } catch (error) {
        logger.warn({ err: error, instanceId: id, topicId: instance.telegramTopicId }, "Could not update pinned context message");
      }
      return;
    }
    if (typeof this.telegram.postPinnedMessage === "function") {
      try {
        const messageId = await this.telegram.postPinnedMessage(instance.telegramTopicId, text);
        await updateInstanceState<InstanceState>(
          statePath,
          current => { current.pinnedTelegramMessageId = messageId; },
          { identityFingerprint: "", sessionId }
        );
      } catch (error) {
        logger.warn({ err: error, instanceId: id, topicId: instance.telegramTopicId }, "Could not pin context message");
      }
    }
  }

  private async finishDraft(
    id: string,
    listener: (typeof this.draftListeners) extends Map<string, infer T> ? T : never,
    client?: OpenCodeClient
  ): Promise<void> {
    if (this.draftListeners.get(id) !== listener) return;
    let finalText = listener.text;
    try {
      const activeClient = listener.client ?? client;
      const messages = activeClient ? await activeClient.messages(listener.sessionId, 20) : [];
      const latestAssistant = [...messages].reverse().find(message =>
        message.info?.role === "assistant" && message.info.id && listener.assistantMessageIds.has(message.info.id));
      if (latestAssistant?.info?.error !== undefined) {
        this.draftListeners.delete(id);
        listener.reject(new OpenCodeInteractionError(latestAssistant.info.error));
        return;
      }
      const assistantText = [...messages].reverse()
        .find(message => message.info?.role === "assistant" && OpenCodeClient.extractText(message));
      if (assistantText) finalText = OpenCodeClient.extractText(assistantText);
      await this.updatePinnedContext(id, listener.sessionId, activeClient);
    } catch (error) {
      logger.warn({ err: error, instanceId: id, sessionId: listener.sessionId }, "Could not fetch final OpenCode message text");
    }
    this.draftListeners.delete(id);
    listener.resolve(finalText);
  }

  private async finishDraftAfterInteractions(id: string): Promise<void> {
    const listener = this.draftListeners.get(id);
    if (!listener || listener.waitingForInteractions.size > 0 || !listener.pendingSessionIdle) return;
    listener.pendingSessionIdle = false;
    await this.finishDraft(id, listener);
  }

  private async handleQuestionEvent(id: string, sessionId: string, properties: Record<string, unknown>): Promise<void> {
    if (!isOpenCodeQuestionRequest(properties)) {
      logger.warn({ instanceId: id }, "Ignoring malformed OpenCode question event");
      return;
    }
    if (properties.sessionID !== sessionId) return;
    this.draftListeners.get(id)?.waitingForInteractions.add(`question:${properties.id}`);
    const instance = this.registry.get(id);
    if (!instance?.telegramTopicId) throw new Error("Cannot deliver an agent question without a Telegram topic");
    const created = this.questions.create({
      agentId: id,
      questionId: properties.id,
      sessionId: properties.sessionID,
      channelId: instance.telegramTopicId,
      questions: properties.questions,
      status: "pending"
    });
    if (created) logger.info({ instanceId: id, questionId: properties.id }, "Received an OpenCode question");
    await this.deliverUndeliveredQuestions(id);
  }

  private async handlePermissionEvent(id: string, sessionId: string, properties: Record<string, unknown>): Promise<void> {
    if (!isOpenCodePermissionRequest(properties)) {
      logger.warn({ instanceId: id }, "Ignoring malformed OpenCode permission event");
      return;
    }
    if (properties.sessionID !== sessionId) return;
    this.draftListeners.get(id)?.waitingForInteractions.add(`permission:${properties.id}`);
    const instance = this.registry.get(id);
    if (!instance?.telegramTopicId) throw new Error("Cannot deliver an agent permission without a Telegram topic");
    const created = this.permissions.create(id, instance.telegramTopicId, properties);
    if (created) {
      logger.info({ instanceId: id, permissionId: properties.id, permission: properties.permission },
        "Received an OpenCode permission request");
    }
    await this.deliverUndeliveredPermissions(id);
  }

  private async deliverUndeliveredQuestions(id: string): Promise<void> {
    const instance = this.registry.get(id);
    if (!instance?.telegramTopicId) {
      if (this.questions.listUndelivered(id).length > 0) {
        throw new Error("Cannot deliver pending agent questions without a Telegram topic");
      }
      return;
    }
    for (const question of this.questions.listUndelivered(id)) {
      const threadTs = await this.telegram.postQuestion(instance.telegramTopicId, instance.displayName, {
        id: question.questionId,
        sessionID: question.sessionId,
        questions: question.questions
      });
      this.questions.setThreadTs(id, question.questionId, threadTs);
      logger.info({ instanceId: id, questionId: question.questionId, threadTs }, "Posted agent question to Telegram");
    }
  }

  private async deliverUndeliveredPermissions(id: string): Promise<void> {
    const instance = this.registry.get(id);
    if (!instance?.telegramTopicId) {
      if (this.permissions.listUndelivered(id).length > 0) {
        throw new Error("Cannot deliver pending agent permissions without a Telegram topic");
      }
      return;
    }
    for (const permission of this.permissions.listUndelivered(id)) {
      const threadTs = await this.telegram.postPermission(instance.telegramTopicId, instance.displayName, {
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
      }, "Posted agent permission request to Telegram");
    }
  }

  private async withOpenCodeClient<T>(id: string, action: (client: OpenCodeClient) => Promise<T>): Promise<T> {
    this.activity.begin(id);
    try {
      const idleStop = this.activity.getIdleStop(id);
      if (idleStop) await idleStop;
      await this.ensureRunning(id);
      const instance = this.registry.get(id);
      if (!instance?.containerId || !instance.opencodeUrl || instance.status !== "running") {
        throw new Error("Agent is not running");
      }
      await updateInstanceState<InstanceState>(
        this.stateFile(id),
        state => { state.lastInteractionAt = Date.now(); },
        { identityFingerprint: "" }
      );
      return await action(new OpenCodeClient(instance.opencodeUrl, this.registry.getOpenCodePassword(id)));
    } finally {
      this.activity.end(id);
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

  async listModels(instanceId: string): Promise<Array<{ providerId: string; providerName: string; modelId: string; modelName: string }>> {
    return this.withOpenCodeClient(instanceId, async client => {
      const providers = await client.providers();
      return providers.all.flatMap(provider => Object.entries(provider.models ?? {}).map(([modelId, model]) => ({
        providerId: provider.id,
        providerName: provider.name,
        modelId: model.id ?? modelId,
        modelName: model.name ?? model.id ?? modelId
      })));
    });
  }

  async setModel(instanceId: string, providerId: string, modelId: string): Promise<void> {
    await this.withOpenCodeClient(instanceId, async client => {
      const statePath = this.stateFile(instanceId);
      const state = JSON.parse(await fs.readFile(statePath, "utf8")) as InstanceState;
      const sessionId = state.sessionId;
      if (!sessionId) throw new Error("OpenCode session state is missing");
      if (await client.getApiVersion() === "v1") {
        await client.session(sessionId);
        const providers = await client.providers();
        const provider = providers.all.find(item => item.id === providerId);
        if (!provider || !Object.entries(provider.models ?? {}).some(([id, model]) => id === modelId || model.id === modelId)) {
          throw new Error(`OpenCode model '${providerId}/${modelId}' is not available`);
        }
        await updateInstanceState<InstanceState>(statePath, current => {
          if (current.sessionId !== sessionId) throw new Error("OpenCode session changed while selecting the model");
          current.legacySessionModels = (current.legacySessionModels ?? []).filter(entry => entry.sessionId !== sessionId);
          current.legacySessionModels.push({ sessionId, model: { providerID: providerId, modelID: modelId } });
        }, { identityFingerprint: "" });
      } else {
        await client.switchSessionModel(sessionId, providerId, modelId);
      }
      await this.updatePinnedContext(instanceId, sessionId, client);
    });
  }

  async listSessions(instanceId: string, limit = 100, cursor?: string, search?: string): Promise<OpenCodeSessionsResponse> {
    return await this.withOpenCodeClient(instanceId, async client => {
      const response = await client.sessions(limit, cursor, search);
      let sessions = response.data ?? response.items ?? response.sessions ?? [];
      if (search?.trim()) {
        const needle = search.trim().toLowerCase();
        sessions = sessions.filter(session => (session.title ?? "").toLowerCase().includes(needle));
      }
      sessions.sort((left, right) => {
        const leftTime = typeof left.createdAt === "number" ? left.createdAt
          : typeof left.createdAt === "string" ? Date.parse(left.createdAt)
          : left.time?.created ?? 0;
        const rightTime = typeof right.createdAt === "number" ? right.createdAt
          : typeof right.createdAt === "string" ? Date.parse(right.createdAt)
          : right.time?.created ?? 0;
        return rightTime - leftTime;
      });
      return { ...response, data: sessions };
    });
  }

  async compactSession(instanceId: string): Promise<void> {
    await this.withOpenCodeClient(instanceId, async client => {
      const state = JSON.parse(await fs.readFile(this.stateFile(instanceId), "utf8")) as InstanceState;
      const sessionId = state.sessionId;
      if (!sessionId) throw new Error("OpenCode session state is missing");
      let model = legacyModelForSession(state, sessionId);
      if (await client.getApiVersion() === "v1" && !model) {
        const messages = await client.messages(sessionId);
        model = messages.reverse().find(message =>
          message.info?.role === "user" && message.info.model?.providerID && message.info.model.modelID
        )?.info?.model;
        if (!model) throw new Error("No model is available for this session; select one with /models first");
      }
      await client.compactSession(sessionId, model);
      await this.updatePinnedContext(instanceId, sessionId, client);
    });
  }

  async selectSession(instanceId: string, sessionId: string): Promise<OpenCodeSession> {
    return await this.withOpenCodeClient(instanceId, async client => {
      let session!: OpenCodeSession;
      const statePath = this.stateFile(instanceId);
      await updateInstanceState<InstanceState>(
        statePath,
        async state => {
          session = await client.selectSession(sessionId);
          state.sessionId = session.id;
          state.lastInteractionAt = Date.now();
        },
        { identityFingerprint: "" }
      );
      this.stopOpenCodeEventWatcher(instanceId);
      this.startOpenCodeEventWatcher(instanceId, client, session.id);
      await this.updatePinnedContext(instanceId, session.id, client);
      return session;
    });
  }

  async forkSession(instanceId: string): Promise<OpenCodeSession> {
    return await this.withOpenCodeClient(instanceId, async client => {
      const statePath = this.stateFile(instanceId);
      const state = JSON.parse(await fs.readFile(statePath, "utf8")) as InstanceState;
      if (!state.sessionId) throw new Error("OpenCode session state is missing");

      const forked = await client.forkSession(state.sessionId);
      if (!forked.id || forked.id === state.sessionId) {
        throw new Error("OpenCode returned an invalid forked session");
      }
      await updateInstanceState<InstanceState>(
        statePath,
        current => {
          const legacyModel = legacyModelForSession(current, state.sessionId!);
          current.sessionId = forked.id;
          current.lastInteractionAt = Date.now();
          if (legacyModel) {
            current.legacySessionModels = (current.legacySessionModels ?? [])
              .filter(entry => entry.sessionId !== forked.id);
            current.legacySessionModels.push({ sessionId: forked.id, model: legacyModel });
          }
        },
        { identityFingerprint: "" }
      );
      this.stopOpenCodeEventWatcher(instanceId);
      this.startOpenCodeEventWatcher(instanceId, client, forked.id);
      await this.updatePinnedContext(instanceId, forked.id, client);
      return forked;
    });
  }

  async renameSession(instanceId: string, title: string): Promise<OpenCodeSession> {
    return await this.withOpenCodeClient(instanceId, async client => {
      const state = JSON.parse(await fs.readFile(this.stateFile(instanceId), "utf8")) as InstanceState;
      if (!state.sessionId) throw new Error("OpenCode session state is missing");
      const trimmedTitle = title.trim();
      if (!trimmedTitle) throw new Error("Session title is required");
      await client.renameSession(state.sessionId, trimmedTitle);
      await this.updatePinnedContext(instanceId, state.sessionId, client);
      return { id: state.sessionId, title: trimmedTitle };
    });
  }

  async deleteSession(instanceId: string, sessionId: string): Promise<OpenCodeSession | undefined> {
    return await this.withOpenCodeClient(instanceId, async client => {
      const instance = this.registry.get(instanceId);
      if (!instance) throw new Error("Agent not found");
      const statePath = this.stateFile(instanceId);
      let replacement: OpenCodeSession | undefined;
      await updateInstanceState<InstanceState>(statePath, async state => {
        if (!state.sessionId) throw new Error("OpenCode session state is missing");
        if (state.sessionId === sessionId) {
          replacement = await client.createSession(`${instance.displayName} - ${instanceId.slice(0, 8)}`);
          if (!replacement.id || replacement.id === sessionId) throw new Error("OpenCode returned an invalid replacement session");
          state.sessionId = replacement.id;
          state.lastInteractionAt = Date.now();
        }
      }, { identityFingerprint: "" });
      if (replacement) {
        this.stopOpenCodeEventWatcher(instanceId);
        this.startOpenCodeEventWatcher(instanceId, client, replacement.id);
        await this.updatePinnedContext(instanceId, replacement.id, client);
      }
      await updateInstanceState<InstanceState>(statePath, async state => {
        if (state.sessionId === sessionId) throw new Error("Cannot delete the currently selected session");
        await client.deleteSession(sessionId);
        state.legacySessionModels = state.legacySessionModels?.filter(entry => entry.sessionId !== sessionId);
      }, { identityFingerprint: "" });
      return replacement;
    });
  }

  async createNewSession(instanceId: string, oldSessionTitle?: string): Promise<OpenCodeSession> {
    return await this.withOpenCodeClient(instanceId, async client => {
      const instance = this.registry.get(instanceId);
      if (!instance) throw new Error("Agent not found");
      const statePath = this.stateFile(instanceId);
      const state = JSON.parse(await fs.readFile(statePath, "utf8")) as InstanceState;
      if (oldSessionTitle?.trim()) {
        if (!state.sessionId) throw new Error("OpenCode session state is missing");
        await client.renameSession(state.sessionId, oldSessionTitle.trim());
      }
      const session = await client.createSession(`${instance.displayName} - ${instanceId.slice(0, 8)}`);
      await updateInstanceState<InstanceState>(
        statePath,
        state => {
          state.sessionId = session.id;
          state.lastInteractionAt = Date.now();
        },
        { identityFingerprint: "", sessionId: session.id }
      );
      this.stopOpenCodeEventWatcher(instanceId);
      this.startOpenCodeEventWatcher(instanceId, client, session.id);
      await this.updatePinnedContext(instanceId, session.id, client);
      return session;
    });
  }

  async getCurrentModel(instanceId: string): Promise<{ providerId: string; modelId: string; modelName?: string } | undefined> {
    return await this.withOpenCodeClient(instanceId, async client => {
      const state = JSON.parse(await fs.readFile(this.stateFile(instanceId), "utf8")) as InstanceState;
      if (!state.sessionId) throw new Error("OpenCode session state is missing");
      const session = await client.session(state.sessionId);
      const legacyModel = client.supportsV1 ? legacyModelForSession(state, state.sessionId) : undefined;
      const selected = legacyModel
        ? { providerID: legacyModel.providerID, id: legacyModel.modelID }
        : session.data.model;
      if (!selected) return undefined;
      const providers = await client.providers();
      const provider = providers.all.find(item => item.id === selected.providerID);
      const model = provider?.models?.[selected.id];
      return {
        providerId: selected.providerID,
        modelId: selected.id,
        modelName: model?.name ?? model?.id ?? selected.id
      };
    });
  }

  async authorizeProviderOAuth(instanceId: string, providerId: string): Promise<OpenCodeOAuthAuthorization> {
    return this.withOpenCodeClient(instanceId, async client => {
      const methods = await client.providerAuthMethods();
      const methodIndex = methods[providerId]?.findIndex(method => method.type === "oauth") ?? -1;
      if (methodIndex < 0) throw new OAuthUnsupportedError(providerId);
      const authorization = await client.authorizeProviderOAuth(providerId, methodIndex);
      if (!authorization) throw new Error(`Provider '${providerId}' returned no OAuth authorization details`);
      return authorization;
    });
  }

  async completeProviderOAuth(instanceId: string, providerId: string, code?: string): Promise<void> {
    await this.withOpenCodeClient(instanceId, async client => {
      const methods = await client.providerAuthMethods();
      const methodIndex = methods[providerId]?.findIndex(method => method.type === "oauth") ?? -1;
      if (methodIndex < 0) throw new OAuthUnsupportedError(providerId);
      const accepted = await client.providerOAuthCallback(providerId, methodIndex, code);
      if (!accepted) throw new Error(`Provider '${providerId}' did not accept the OAuth callback`);
    });
  }

  async sendMessage(
    id: string,
    text: string,
    draft?: { onText: (text: string, kind?: "reasoning") => void | Promise<void> },
    attachment?: { filename: string; content: Buffer }
  ): Promise<string> {
    this.activity.begin(id);
    try {
      const idleStop = this.activity.getIdleStop(id);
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
      const sessionId = state.sessionId;
      if (!sessionId) throw new Error("OpenCode session state is missing");
      if (attachment) {
        if (!this.runtime) throw new Error("Container file transfer is not configured");
        const filePath = await this.runtime.putTemporaryFile(instance.containerId, sessionId, attachment.filename, attachment.content);
        text = [text, `Telegram attachment available in the agent container: ${JSON.stringify(filePath)}`].filter(Boolean).join("\n\n");
      }
      const legacyModel = legacyModelForSession(state, sessionId);
      const saveInteractionTime = async () => {
        await updateInstanceState<InstanceState>(
          statePath,
          current => { current.lastInteractionAt = Date.now(); },
          { identityFingerprint: "", sessionId }
        );
      };
      await saveInteractionTime();
      const client = new OpenCodeClient(instance.opencodeUrl, this.registry.getOpenCodePassword(id));
      if (draft) {
        const completion = new Promise<string>((resolve, reject) => {
          this.draftListeners.set(id, {
            sessionId,
            onText: draft.onText,
            resolve,
            reject,
            text: "",
            textParts: new Map(),
            reasoningParts: new Map(),
            activeReasoningPartId: undefined,
            partTypes: new Map(),
            pendingDeltas: new Map(),
            assistantMessageIds: new Set(),
            waitingForInteractions: new Set(),
            pendingSessionIdle: false,
            client
          });
        });
        try {
          const [, response] = await Promise.all([client.promptAsync(sessionId, text, legacyModel), completion]);
          await saveInteractionTime();
          return response || "I completed the request but returned no text.";
        } catch (error) {
          this.draftListeners.delete(id);
          throw error;
        }
      }
      const message = await client.prompt(sessionId, text, legacyModel);
      if (message.info?.error !== undefined) throw new OpenCodeInteractionError(message.info.error);
      await saveInteractionTime();
      await this.updatePinnedContext(id, sessionId, client);
      return OpenCodeClient.extractText(message) || "I completed the request but returned no text.";
    } finally {
      this.activity.end(id);
    }
  }

  async stopDraft(id: string): Promise<void> {
    const listener = this.draftListeners.get(id);
    if (!listener) return;
    const instance = this.registry.get(id);
    if (instance?.opencodeUrl) {
      const client = new OpenCodeClient(instance.opencodeUrl, this.registry.getOpenCodePassword(id));
      await client.abortSession(listener.sessionId);
    }
    listener.reject(new DraftGenerationStoppedError());
    this.draftListeners.delete(id);
  }

  getPendingQuestion(channelId: string, threadTs: string): PendingAgentQuestion | undefined {
    return this.questions.getByThread(channelId, threadTs);
  }

  async replyToQuestion(question: PendingAgentQuestion, userId: string, text: string): Promise<void> {
    if (userId !== config.TELEGRAM_OWNER_USER_ID) throw new Error("Only the configured Telegram owner can answer agent questions");
    const instance = this.registry.getByTopic(question.channelId);
    if (!instance || instance.id !== question.agentId) throw new Error("Agent question channel is no longer available");
    const claimed = this.questions.claim(question.agentId, question.questionId);
    if (!claimed || claimed.channelId !== question.channelId || claimed.sessionId !== question.sessionId) {
      throw new Error("This agent question is no longer pending");
    }

    this.activity.begin(instance.id);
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
      this.draftListeners.get(instance.id)?.waitingForInteractions.delete(`question:${claimed.questionId}`);
      await this.finishDraftAfterInteractions(instance.id);
    } catch (error) {
      this.questions.release(instance.id, claimed.questionId);
      throw error;
    } finally {
      this.activity.end(instance.id);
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
    if (userId !== config.TELEGRAM_OWNER_USER_ID) {
      throw new Error("Only the configured Telegram owner can answer agent permission requests");
    }
    if (reply === "always" && permission.always.length === 0) {
      throw new Error("OpenCode did not provide a persistent permission scope");
    }
    const instance = this.registry.getByTopic(permission.channelId);
    if (!instance || instance.id !== permission.agentId) {
      throw new Error("Agent permission channel is no longer available");
    }
    const claimed = this.permissions.claim(permission.agentId, permission.permissionId);
    if (!claimed || claimed.channelId !== permission.channelId || claimed.sessionId !== permission.sessionId) {
      throw new Error("This agent permission request is no longer pending");
    }

    this.activity.begin(instance.id);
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
      this.draftListeners.get(instance.id)?.waitingForInteractions.delete(`permission:${claimed.permissionId}`);
      await this.finishDraftAfterInteractions(instance.id);
    } catch (error) {
      if (!replied) this.permissions.release(instance.id, claimed.permissionId);
      throw error;
    } finally {
      this.activity.end(instance.id);
    }
  }
}
