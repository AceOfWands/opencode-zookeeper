import { OAuthUnsupportedError } from "../../agents/interactions.js";
import type { InteractionCallbacks, TelegramCommandContext, TelegramCommandInput } from "./context.js";
import type { TelegramCommand } from "./registry.js";

type OAuthContext = Pick<TelegramCommandContext, "send" | "requireAgent"> & {
  callbacks: Pick<
    InteractionCallbacks,
    "listProviderAuth" | "authorizeProviderOAuth" | "completeProviderOAuth"
  >;
};

export async function oauth(
  context: OAuthContext,
  { topicId, args }: TelegramCommandInput
): Promise<void> {
  const instance = await context.requireAgent(topicId);
  if (!instance) return;

  try {
    await runOAuth(context, instance.id, topicId, args);
  } catch (error) {
    if (!(error instanceof OAuthUnsupportedError)) throw error;
    await context.send(topicId, `Provider '${error.providerId}' does not support OAuth authentication. Use /agent_oauth providers to list the providers with OAuth support.`);
  }
}

async function runOAuth(
  context: OAuthContext,
  instanceId: string,
  topicId: string | undefined,
  args: string[]
): Promise<void> {
  const instance = { id: instanceId };
  if (args[0] === "providers" && args.length === 1) {
    const result = await context.callbacks.listProviderAuth(instance.id);
    await context.send(topicId, result.providers.length
      ? result.providers.map(provider =>
        `${provider.id} - ${provider.name}${result.connected.includes(provider.id) ? " (connected)" : ""}${result.oauthProviders.includes(provider.id) ? " (OAuth)" : ""}`
      ).join("\n")
      : "No providers are available.");
  } else if (args[0] === "authorize" && args[1] && args.length === 2) {
    const result = await context.callbacks.authorizeProviderOAuth(instance.id, args[1]);
    await context.send(topicId, JSON.stringify(result, null, 2));
  } else if (args[0] === "callback" && args[1] && args.length <= 3) {
    await context.callbacks.completeProviderOAuth(instance.id, args[1], args[2]);
    await context.send(topicId, "Provider OAuth completed.");
  } else {
    await context.send(topicId, "Usage: /agent_oauth providers | authorize <provider-id> | callback <provider-id> [code]");
  }
}

export const oauthCommand: TelegramCommand = {
  name: "agent_oauth",
  aliases: [],
  description: "Manage provider OAuth",
  menu: [{
    category: "Providers",
    id: "provider-oauth",
    label: "Provider OAuth",
    command: "/agent_oauth providers"
  }],
  handler: oauth
};
