import fs from "node:fs/promises";
import { config } from "./config.js";
import { logger } from "./logger.js";
import { IdentityCatalog } from "./identity/catalog.js";
import { IdentityProvisioner } from "./identity/provisioner.js";
import { AgentRegistry } from "./agents/registry.js";
import { AgentManager } from "./agents/manager.js";
import { DockerRuntime } from "./runtime/docker-runtime.js";
import { TelegramGateway } from "./telegram/gateway.js";
import { AgentScheduler } from "./scheduler.js";
import { buildHttpServer } from "./http/server.js";
import { closeDatabase } from "./db.js";
import { SecretVault } from "./secrets/vault.js";
import { IdentityEnvironmentSecrets } from "./identity/environment-secrets.js";

await fs.mkdir(config.instanceRoot, { recursive: true });
const catalog = new IdentityCatalog();
const secretVault = config.ADMIN_PASSWORD
  ? new SecretVault(config.secretsDatabasePath, config.ADMIN_PASSWORD)
  : undefined;
const environmentSecrets = new IdentityEnvironmentSecrets(secretVault);
try {
  await environmentSecrets.prune(catalog);
} catch (error) {
  logger.warn({ err: error }, "Could not prune unused identity secrets during startup");
}
const registry = new AgentRegistry();
const runtime = new DockerRuntime();
let manager!: AgentManager;
const telegram = new TelegramGateway(registry, catalog, async (instanceId, text, draft, attachment) => {
  return await manager.sendMessage(instanceId, text, draft, attachment);
}, (identityId, displayName) => manager.create(identityId, displayName),
{
  getPendingByThread: (channelId, threadTs) => manager.getPendingQuestion(channelId, threadTs),
  submitAnswer: (question, userId, text) => manager.replyToQuestion(question, userId, text),
  getPendingPermissionByThread: (channelId, threadTs) => manager.getPendingPermission(channelId, threadTs),
  submitPermissionReply: (permission, userId, reply) => manager.replyToPermission(permission, userId, reply),
  listProviderAuth: instanceId => manager.listProviderAuth(instanceId),
  listModels: instanceId => manager.listModels(instanceId),
  setModel: (instanceId, providerId, modelId) => manager.setModel(instanceId, providerId, modelId),
  listSessions: (instanceId, limit, cursor, search) => manager.listSessions(instanceId, limit, cursor, search),
  compactSession: instanceId => manager.compactSession(instanceId),
  selectSession: (instanceId, sessionId) => manager.selectSession(instanceId, sessionId),
  forkSession: instanceId => manager.forkSession(instanceId),
  renameSession: (instanceId, title) => manager.renameSession(instanceId, title),
  deleteSession: (instanceId, sessionId) => manager.deleteSession(instanceId, sessionId),
  createNewSession: (instanceId, oldSessionTitle) => manager.createNewSession(instanceId, oldSessionTitle),
  getCurrentModel: instanceId => manager.getCurrentModel(instanceId),
  authorizeProviderOAuth: (instanceId, providerId) => manager.authorizeProviderOAuth(instanceId, providerId),
  completeProviderOAuth: (instanceId, providerId, code) => manager.completeProviderOAuth(instanceId, providerId, code),
  startAgent: instanceId => manager.start(instanceId),
  restartAgent: instanceId => manager.restart(instanceId),
  stopAgent: instanceId => manager.stop(instanceId),
  isProcessingInteraction: instanceId => manager.isProcessingInteraction(instanceId)
}, instanceId => manager.stopDraft(instanceId));
manager = new AgentManager(catalog, new IdentityProvisioner(), runtime, registry, telegram, environmentSecrets);

const server = buildHttpServer(catalog, manager, registry, environmentSecrets);
await server.listen({ port: config.PORT, host: "0.0.0.0" });
logger.info({ port: config.PORT, runtime: config.CONTAINER_RUNTIME }, "Orchestrator HTTP API listening");

await telegram.start();
await manager.recover();
const stopWatchingContainerEvents = runtime.watchEvents(update => {
  if (registry.updateContainerStatus(update.containerId, update.status)) {
    logger.info({ containerId: update.containerId, status: update.status }, "Updated agent status from Docker event");
  }
}, () => manager.reconcileContainerStatuses());
const scheduler = new AgentScheduler(manager, registry, telegram);
scheduler.start();

async function shutdown(signal: string) {
  logger.info({ signal }, "Shutting down orchestrator");
  scheduler.stop();
  stopWatchingContainerEvents();
  await server.close();
  await telegram.stop();
  secretVault?.close();
  closeDatabase();
  process.exit(0);
}
process.once("SIGINT", () => void shutdown("SIGINT"));
process.once("SIGTERM", () => void shutdown("SIGTERM"));
