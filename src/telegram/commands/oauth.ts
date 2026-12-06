import { OAuthUnsupportedError } from "../../agents/interactions.js";
import { logger } from "../../logger.js";
import type { OpenCodeOAuthAuthorization } from "../../opencode/client.js";
import type { InteractionCallbacks, TelegramCommandContext, TelegramCommandInput } from "./context.js";
import type { TelegramCommand } from "./registry.js";
import { inlineButton, type InlineKeyboard } from "../ui/keyboard.js";

type OAuthContext = Pick<TelegramCommandContext, "send" | "sendWithKeyboard" | "requireAgent" | "providerBrowser"> & {
  callbacks: Pick<
    InteractionCallbacks,
    "listProviderAuth" | "authorizeProviderOAuth" | "completeProviderOAuth"
  >;
};

type OAuthPageCallback = {
  id: string;
  data?: string;
  message?: { message_id: number };
};

export function formatOAuthAuthorization(
  providerId: string,
  authorization: OpenCodeOAuthAuthorization
): string {
  const lines = [
    `**OAuth authorization for '${providerId}'**`,
    "",
    `[Open authorization page](${authorization.url})`
  ];

  const instructions = authorization.instructions?.trim();
  if (instructions) {
    lines.push("", instructions);
  }

  if (authorization.method === "code") {
    lines.push(
      "",
      `After authorizing, send the returned code with:\n\`/agent_oauth callback ${providerId} <code>\``
    );
  }

  return lines.join("\n");
}

export function formatOAuthAuthorizationKeyboard(
  providerId: string,
  method: OpenCodeOAuthAuthorization["method"]
): InlineKeyboard {
  return [[inlineButton(
    method === "code" ? "Enter OAuth code" : "Complete OAuth callback",
    method === "code"
      ? `aoauth_code:${providerId}`
      : `aoauth_callback:${providerId}`
  )]];
}

async function showProviderPage(
  context: OAuthContext,
  topicId: string,
  instanceId: string,
  result: Awaited<ReturnType<InteractionCallbacks["listProviderAuth"]>>,
  page: number
): Promise<void> {
  context.providerBrowser.set(topicId, instanceId, result);
  const rendered = context.providerBrowser.formatPage(result, page);
  if (rendered.keyboard.length) {
    await context.sendWithKeyboard(topicId, rendered.text, rendered.keyboard);
  } else {
    await context.send(topicId, rendered.text);
  }
}

export async function oauth(
  context: OAuthContext,
  input: TelegramCommandInput
): Promise<void> {
  const { topicId, args } = input;
  const instance = await context.requireAgent(topicId);
  if (!instance) return;

  try {
    if (args.length === 0) {
      await listProviders(context, instance.id, topicId);
      return;
    }
    await runOAuth(context, instance.id, topicId, args);
  } catch (error) {
    if (!(error instanceof OAuthUnsupportedError)) throw error;
    await context.send(topicId, `Provider '${error.providerId}' does not support OAuth authentication. Use /agent_oauth providers to list the providers with OAuth support.`);
  }
}

async function listProviders(
  context: OAuthContext,
  instanceId: string,
  topicId: string | undefined
): Promise<void> {
  if (!topicId) return;
  await context.send(topicId, "Loading providers...");
  const result = await context.callbacks.listProviderAuth(instanceId);
  await showProviderPage(context, topicId, instanceId, result, 0);
}

async function runOAuth(
  context: OAuthContext,
  instanceId: string,
  topicId: string | undefined,
  args: string[]
): Promise<void> {
  const instance = { id: instanceId };
  if (args[0] === "providers" && args.length === 1) {
    await listProviders(context, instance.id, topicId);
  } else if (args[0] === "authorize" && args[1] && args.length === 2) {
    if (topicId) await context.send(topicId, "Starting provider authorization...");
    const result = await context.callbacks.authorizeProviderOAuth(instance.id, args[1]);
    const text = formatOAuthAuthorization(args[1], result);
    if (topicId) {
      const keyboard = formatOAuthAuthorizationKeyboard(args[1], result.method);
      if (keyboard.length) {
        await context.sendWithKeyboard(topicId, text, keyboard);
      } else {
        await context.send(topicId, text);
      }
    } else {
      await context.send(topicId, text);
    }
  } else if (args[0] === "callback" && args[1] && args.length <= 3) {
    if (topicId) await context.send(topicId, "Completing provider authorization...");
    await context.callbacks.completeProviderOAuth(instance.id, args[1], args[2]);
    await context.send(topicId, "Provider OAuth completed.");
  } else {
    await context.send(topicId, "Usage: /agent_oauth [providers] | authorize <provider-id> | callback <provider-id> [code]");
  }
}

export async function handleProviderPageCallback(
  context: Pick<TelegramCommandContext, "send" | "sendWithKeyboard" | "api" | "registry" | "providerBrowser"> & {
    callbacks: Pick<InteractionCallbacks, "listProviderAuth">;
  },
  callback: OAuthPageCallback,
  topicId: string
): Promise<void> {
  const page = Number(callback.data?.slice("aprovider:".length));
  if (!Number.isSafeInteger(page) || page < 0) {
    await context.api("answerCallbackQuery", { callback_query_id: callback.id, text: "Invalid provider page.", show_alert: true });
    return;
  }
  const instance = context.registry.getByTopic(topicId);
  if (!instance) {
    await context.api("answerCallbackQuery", { callback_query_id: callback.id, text: "This agent topic is no longer available.", show_alert: true });
    return;
  }
  await context.api("answerCallbackQuery", { callback_query_id: callback.id, text: "Loading providers..." });
  let result = context.providerBrowser.get(topicId, instance.id);
  if (!result) {
    await context.send(topicId, "Loading providers...");
    result = await context.callbacks.listProviderAuth(instance.id);
  }
  context.providerBrowser.set(topicId, instance.id, result);
  const rendered = context.providerBrowser.formatPage(result, page);
  if (rendered.keyboard.length) {
    await context.sendWithKeyboard(topicId, rendered.text, rendered.keyboard);
  } else {
    await context.send(topicId, rendered.text);
  }
}

export async function handleOAuthCallback(
  context: Pick<TelegramCommandContext, "send" | "api" | "registry"> & {
    callbacks: Pick<InteractionCallbacks, "completeProviderOAuth">;
  },
  callback: OAuthPageCallback,
  topicId: string
): Promise<void> {
  const providerId = callback.data?.startsWith("aoauth_callback:")
    ? callback.data.slice("aoauth_callback:".length)
    : "";
  if (!providerId) {
    await context.api("answerCallbackQuery", {
      callback_query_id: callback.id,
      text: "Invalid OAuth callback.",
      show_alert: true
    });
    return;
  }

  const instance = context.registry.getByTopic(topicId);
  if (!instance) {
    await context.api("answerCallbackQuery", {
      callback_query_id: callback.id,
      text: "This agent topic is no longer available.",
      show_alert: true
    });
    return;
  }

  await context.api("answerCallbackQuery", {
    callback_query_id: callback.id,
    text: "Completing provider authorization..."
  });
  try {
    await context.callbacks.completeProviderOAuth(instance.id, providerId);
    await context.send(topicId, "Provider OAuth completed.");
  } catch (error) {
    logger.error(
      { err: error, topicId, instanceId: instance.id, providerId },
      "Inline provider OAuth callback failed"
    );
    await context.send(
      topicId,
      `Could not complete OAuth for '${providerId}'. Complete the provider authorization first, then try the callback again.`
    );
  }
}

export async function handleOAuthCodeRequest(
  context: Pick<TelegramCommandContext, "send" | "api" | "oauthCodeRequests" | "registry">,
  callback: OAuthPageCallback,
  topicId: string
): Promise<void> {
  const providerId = callback.data?.startsWith("aoauth_code:")
    ? callback.data.slice("aoauth_code:".length)
    : "";
  if (!providerId) {
    await context.api("answerCallbackQuery", {
      callback_query_id: callback.id,
      text: "Invalid OAuth code request.",
      show_alert: true
    });
    return;
  }
  if (!context.registry.getByTopic(topicId)) {
    await context.api("answerCallbackQuery", {
      callback_query_id: callback.id,
      text: "This agent topic is no longer available.",
      show_alert: true
    });
    return;
  }

  context.oauthCodeRequests.begin(topicId, providerId);
  await context.api("answerCallbackQuery", {
    callback_query_id: callback.id,
    text: "Enter the OAuth code..."
  });
  await context.send(
    topicId,
    `Reply here with the OAuth code for '${providerId}'.`,
    callback.message?.message_id
  );
}

export const oauthCommand: TelegramCommand = {
  name: "agent_oauth",
  aliases: ["agent_authorize"],
  description: "Manage provider OAuth",
  menu: [{
    category: "Providers",
    id: "provider-oauth",
    label: "Provider OAuth",
    command: "/agent_oauth providers"
  }],
  handler: oauth
};
