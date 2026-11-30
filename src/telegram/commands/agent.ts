import { logger } from "../../logger.js";
import type { InteractionCallbacks, TelegramCommandContext, TelegramCommandInput } from "./context.js";
import type { TelegramCommand } from "./registry.js";

type AgentCommandContext = Pick<TelegramCommandContext, "send" | "requireAgent"> & {
  callbacks: Pick<InteractionCallbacks, "isProcessingInteraction" | "startAgent" | "restartAgent" | "stopAgent">;
};
type IdentityCommandContext = Pick<TelegramCommandContext, "send"> & {
  catalog: Pick<TelegramCommandContext["catalog"], "list">;
};

export async function create(context: Pick<TelegramCommandContext, "creationWizard">): Promise<void> {
  await context.creationWizard.start();
}

export async function cancel(
  context: Pick<TelegramCommandContext, "creationWizard">,
  { topicId }: TelegramCommandInput
): Promise<void> {
  await context.creationWizard.cancel(topicId);
}

export async function newSession(
  context: Pick<TelegramCommandContext, "send" | "requireAgent" | "newSessionWizard">,
  { topicId, args }: TelegramCommandInput
): Promise<void> {
  const instance = await context.requireAgent(topicId);
  if (!instance || !topicId) return;
  if (args.length !== 0) {
    await context.send(topicId, "Usage: /new_session");
    return;
  }
  await context.newSessionWizard.start(instance.id, topicId);
}

export async function sendIdentities(
  context: IdentityCommandContext,
  topicId: string | undefined
): Promise<void> {
  const identities = await context.catalog.list();
  await context.send(topicId, identities.length
    ? `Available identities:\n${identities.map(identity => `${identity.id} - ${identity.name} (v${identity.version})`).join("\n")}`
    : "No valid identities are available.");
}

export async function identities(
  context: IdentityCommandContext,
  { topicId }: TelegramCommandInput
): Promise<void> {
  await sendIdentities(context, topicId);
}

export async function agentCreate(
  context: Pick<TelegramCommandContext, "send" | "createAgent">,
  { topicId, args }: TelegramCommandInput
): Promise<void> {
  const [identityId, ...name] = args;
  const displayName = name.join(" ").trim();
  if (!identityId || !/^[a-z0-9][a-z0-9-]*$/.test(identityId) || !displayName || displayName.length > 60) {
    await context.send(topicId, "Usage: /agent_create <identity-id> <agent name> (name: 1-60 characters).");
    return;
  }
  await context.send(topicId, `Creating ${displayName}...`);
  const instance = await context.createAgent(identityId, displayName);
  await context.send(topicId, `Created ${instance.displayName} (${instance.identityId}@${instance.identityVersion}).`);
}

export async function status(context: AgentCommandContext, { topicId, args }: TelegramCommandInput): Promise<void> {
  const instance = await context.requireAgent(topicId);
  if (!instance) return;
  if (args.length !== 0) {
    await context.send(topicId, "Usage: /status");
    return;
  }
  const interaction = context.callbacks.isProcessingInteraction(instance.id) ? "in progress" : "none";
  await context.send(topicId, `Agent: ${instance.displayName}\nRuntime status: ${instance.status}\nOrchestrator interaction: ${interaction}`);
}

export async function reboot(context: AgentCommandContext, { topicId, args }: TelegramCommandInput): Promise<void> {
  const instance = await context.requireAgent(topicId);
  if (!instance) return;
  if (args.length !== 0) {
    await context.send(topicId, "Usage: /agent_restart");
    return;
  }
  try {
    await context.callbacks.restartAgent(instance.id);
    await context.send(topicId, `${instance.displayName} rebooted.`);
  } catch (error) {
    logger.error({ err: error, topicId, instanceId: instance.id }, "Agent reboot failed");
    await context.send(topicId, "Could not reboot the agent. Check the orchestrator logs.");
  }
}

export async function stopAgent(context: AgentCommandContext, { topicId, args }: TelegramCommandInput): Promise<void> {
  const instance = await context.requireAgent(topicId);
  if (!instance) return;
  if (args.length !== 0) {
    await context.send(topicId, "Usage: /agent_stop");
    return;
  }
  try {
    await context.callbacks.stopAgent(instance.id);
    await context.send(topicId, `${instance.displayName} stopped.`);
  } catch (error) {
    logger.error({ err: error, topicId, instanceId: instance.id }, "Agent stop failed");
    await context.send(topicId, "Could not stop the agent. Check the orchestrator logs.");
  }
}

export async function startAgent(context: AgentCommandContext, { topicId, args }: TelegramCommandInput): Promise<void> {
  const instance = await context.requireAgent(topicId);
  if (!instance) return;
  if (args.length !== 0) {
    await context.send(topicId, "Usage: /agent_start");
    return;
  }
  try {
    await context.callbacks.startAgent(instance.id);
    await context.send(topicId, `${instance.displayName} started.`);
  } catch (error) {
    logger.error({ err: error, topicId, instanceId: instance.id }, "Agent start failed");
    await context.send(topicId, "Could not start the agent. Check the orchestrator logs.");
  }
}

export const createCommand: TelegramCommand = {
  name: "create", aliases: [], description: "Create a new agent",
  menu: [{ category: "Agent", id: "create-agent", label: "Create agent", command: "/create" }], handler: create
};
export const cancelCommand: TelegramCommand = {
  name: "cancel", aliases: [], description: "Cancel agent creation", handler: cancel
};
export const newSessionCommand: TelegramCommand = {
  name: "new_session", aliases: ["new-session"], description: "Create a new OpenCode session for this agent",
  menu: [{ category: "Sessions", id: "new-session", label: "New session", command: "/new_session" }], handler: newSession
};
export const identitiesCommand: TelegramCommand = {
  name: "identities", aliases: [], description: "List available identities",
  menu: [{ category: "Providers", id: "list-identities", label: "List identities", command: "/identities" }], handler: identities
};
export const agentCreateCommand: TelegramCommand = {
  name: "agent_create", aliases: [], description: "Create an agent with explicit arguments", handler: agentCreate
};
export const statusCommand: TelegramCommand = {
  name: "status", aliases: [], description: "Show the agent status in its topic",
  menu: [{ category: "Agent", id: "agent-status", label: "Agent status", command: "/status" }], handler: status
};
export const rebootCommand: TelegramCommand = {
  name: "agent_restart", aliases: [], description: "Restart this agent",
  menu: [{ category: "Agent", id: "restart-agent", label: "Restart agent", command: "/agent_restart" }], handler: reboot
};
export const stopAgentCommand: TelegramCommand = {
  name: "agent_stop", aliases: [], description: "Stop this agent",
  menu: [{ category: "Agent", id: "stop-agent", label: "Stop agent", command: "/agent_stop" }], handler: stopAgent
};
export const startAgentCommand: TelegramCommand = {
  name: "agent_start", aliases: [], description: "Start this agent",
  menu: [{ category: "Agent", id: "start-agent", label: "Start agent", command: "/agent_start" }], handler: startAgent
};
