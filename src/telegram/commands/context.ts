import type { AgentRegistry } from "../../agents/registry.js";
import type { PendingAgentPermission } from "../../agents/permissions.js";
import type { PendingAgentQuestion } from "../../agents/questions.js";
import type { IdentityCatalog } from "../../identity/catalog.js";
import type { OpenCodeOAuthAuthorization, OpenCodePermissionReply, OpenCodeProvider } from "../../opencode/client.js";
import type { AgentInstance } from "../../types.js";
import type { InlineKeyboard } from "../ui/keyboard.js";
import type { CreationWizard } from "../state/creation-wizard.js";
import type { NewSessionWizard } from "../state/new-session-wizard.js";
import type { SessionGuard } from "../state/session-guard.js";
import type { ModelBrowser } from "../state/model-browser.js";
import type { SessionBrowser } from "../state/session-browser.js";
import type { ProviderBrowser } from "../state/provider-browser.js";
import type { OAuthCodeRequestStore } from "../state/oauth-code-request.js";
import type { RenameSessionWizard } from "../state/rename-session-wizard.js";

export interface InteractionCallbacks {
  getPendingByThread: (topicId: string, messageId: string) => PendingAgentQuestion | undefined;
  submitAnswer: (question: PendingAgentQuestion, userId: string, text: string) => Promise<void>;
  getPendingPermissionByThread: (topicId: string, messageId: string) => PendingAgentPermission | undefined;
  submitPermissionReply: (permission: PendingAgentPermission, userId: string, reply: OpenCodePermissionReply) => Promise<void>;
  listProviderAuth: (instanceId: string) => Promise<{ providers: OpenCodeProvider[]; connected: string[]; oauthProviders: string[] }>;
  listModels: (instanceId: string) => Promise<Array<{ providerId: string; providerName: string; modelId: string; modelName: string }>>;
  setModel: (instanceId: string, providerId: string, modelId: string) => Promise<void>;
  selectSession: (instanceId: string, sessionId: string) => Promise<{ id: string; title?: string }>;
  forkSession: (instanceId: string) => Promise<{ id: string; title?: string }>;
  renameSession: (instanceId: string, title: string) => Promise<{ id: string; title?: string }>;
  compactSession: (instanceId: string) => Promise<void>;
  deleteSession: (instanceId: string, sessionId: string) => Promise<{ id: string; title?: string } | undefined>;
  listSessions: (instanceId: string, limit?: number, cursor?: string, search?: string) => Promise<{
    data?: Array<{ id: string; title?: string; createdAt?: string | number; time?: { created?: number; updated?: number } }>;
    items?: Array<{ id: string; title?: string; createdAt?: string | number; time?: { created?: number; updated?: number } }>;
    sessions?: Array<{ id: string; title?: string; createdAt?: string | number; time?: { created?: number; updated?: number } }>;
    cursor?: { next?: string; previous?: string };
  }>;
  createNewSession: (instanceId: string, oldSessionTitle?: string) => Promise<{ id: string; title?: string }>;
  getCurrentModel: (instanceId: string) => Promise<{ providerId: string; modelId: string; modelName?: string } | undefined>;
  authorizeProviderOAuth: (instanceId: string, providerId: string) => Promise<OpenCodeOAuthAuthorization>;
  completeProviderOAuth: (instanceId: string, providerId: string, code?: string) => Promise<void>;
  startAgent: (instanceId: string) => Promise<void>;
  restartAgent: (instanceId: string) => Promise<void>;
  stopAgent: (instanceId: string) => Promise<void>;
  isProcessingInteraction: (instanceId: string) => boolean;
}

export interface TelegramCommandInput {
  topicId?: string;
  args: string[];
  text: string;
}

export type TelegramMenuCategoryName = "Agent" | "Sessions" | "Models" | "Providers";

export type TelegramMenuCommand =
  | { id: string; label: string; command: string }
  | { id: string; label: string; suggestion: string };

export interface TelegramMenuCategory {
  name: TelegramMenuCategoryName;
  commands: TelegramMenuCommand[];
}

export interface TelegramCommandContext {
  send(topicId: string | undefined, text: string, replyTo?: number): Promise<void>;
  sendWithKeyboard(topicId: string, text: string, keyboard: InlineKeyboard, replyTo?: number): Promise<number>;
  api<T>(method: string, payload: object): Promise<T>;
  requireAgent(topicId?: string): Promise<AgentInstance | undefined>;
  registry: AgentRegistry;
  catalog: IdentityCatalog;
  callbacks: InteractionCallbacks;
  createAgent(identityId: string, displayName: string): Promise<AgentInstance>;
  creationWizard: Pick<CreationWizard, "start" | "cancel">;
  newSessionWizard: Pick<NewSessionWizard, "start">;
  renameSessionWizard: Pick<RenameSessionWizard, "start" | "cancel">;
  sessionGuard: SessionGuard;
  modelBrowser: ModelBrowser;
  sessionBrowser: SessionBrowser;
  providerBrowser: ProviderBrowser;
  oauthCodeRequests: OAuthCodeRequestStore;
  getMenuCategories(): TelegramMenuCategory[];
  formatHelp(): string;
}
