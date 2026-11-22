import type { IdentityEnvironment } from "./identity/environment.js";

export interface RepositorySpec {
  url: string;
  branch?: string;
  destination: string;
}

export interface IdentityManifest {
  id: string;
  name: string;
  description?: string;
  version: string;
  files: { instructions: string; opencode: string };
  outputs?: {
    text: true;
    files: boolean;
    git?: { update?: boolean; push?: boolean; checkout?: boolean; create_branch?: boolean; branches?: boolean };
  };
  user_data?: string;
  environment?: IdentityEnvironment;
  ssh?: {
    key_ref: string;
    mount_path?: string;
    read_only?: boolean;
    mount_runtime?: boolean;
    passphrase_secret?: string;
  };
  repositories?: RepositorySpec[];
  skills?: string[];
  runtime?: { working_directory?: string };
  autonomy?: {
    enabled?: boolean;
    interval_seconds?: number;
    initial_prompt?: string;
  };
}

export interface ResolvedIdentity {
  manifest: IdentityManifest;
  root: string;
  instructions: string;
  opencodeConfig: Record<string, unknown>;
  repositories: RepositorySpec[];
  skills: Array<{ name: string; source: string }>;
  fingerprint: string;
}

export type AgentStatus =
  | "provisioning"
  | "starting"
  | "running"
  | "idle"
  | "stopped"
  | "error"
  | "paused";

export interface AgentInstance {
  id: string;
  identityId: string;
  identityVersion: string;
  displayName: string;
  status: AgentStatus;
  containerId?: string;
  containerName: string;
  telegramTopicId?: string;
  opencodeUrl?: string;
  createdAt: string;
}
