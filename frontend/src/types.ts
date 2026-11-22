export interface IdentitySummary {
  id: string;
  name: string;
  version: string;
  description?: string;
}

export interface AgentStatus {
  id: string;
  identityId: string;
  identityVersion: string;
  displayName: string;
  status: string;
  containerName: string;
  createdAt: string;
}

export interface Repository {
  url: string;
  branch: string;
  destination: string;
}

export interface Skill {
  name: string;
  content: string;
}

export interface EnvironmentVariable {
  key: string;
  value: string;
  secret: boolean;
  secretId?: string;
  secretConfigured?: boolean;
}

export interface EditableIdentity {
  id: string;
  name: string;
  description: string;
  version: string;
  instructions: string;
  userData?: string;
  opencodeConfig: Record<string, unknown>;
  outputs: { text: boolean; files: boolean; git: { update: boolean; push: boolean; checkout: boolean; create_branch: boolean; branches: boolean } };
  environment: EnvironmentVariable[];
  ssh?: {
    key_ref: string;
    mount_path?: string;
    read_only?: boolean;
    mount_runtime?: boolean;
    passphrase_configured: boolean;
  };
  repositories: Array<Omit<Repository, "branch"> & { branch?: string }>;
  skills: Skill[];
  runtime?: { working_directory?: string };
  autonomy?: { enabled?: boolean; interval_seconds?: number; initial_prompt?: string };
  fingerprint: string;
}

export interface IdentityDraft {
  id: string;
  name: string;
  description: string;
  version: string;
  instructions: string;
  userData: string;
  opencodeConfig: string;
  outputFiles: boolean;
  gitUpdate: boolean;
  gitPush: boolean;
  gitCheckout: boolean;
  gitCreateBranch: boolean;
  gitBranches: boolean;
  environment: EnvironmentVariable[];
  sshKeyRef: string;
  sshPassphraseKeyRef: string;
  sshPassphrase: string;
  sshPassphraseConfigured: boolean;
  sshMountPath: string;
  sshReadOnly: boolean;
  sshMountRuntime: boolean;
  repositories: Repository[];
  skills: Skill[];
  workingDirectory: string;
  autonomyEnabled: boolean;
  autonomyInterval: string;
  initialPrompt: string;
}

export interface IdentityPayload {
  id: string;
  name: string;
  description: string;
  version: string;
  instructions: string;
  userData: string;
  opencodeConfig: Record<string, unknown>;
  outputs: { text: true; files: boolean; git: { update: boolean; push: boolean; checkout: boolean; create_branch: boolean; branches: boolean } };
  environment: EnvironmentVariable[];
  repositories: Array<{ url: string; branch?: string; destination: string }>;
  skills: Skill[];
  runtime: { working_directory: string };
  autonomy: { enabled: boolean; interval_seconds: number; initial_prompt: string };
  ssh?: {
    key_ref: string;
    mount_path?: string;
    read_only: boolean;
    mount_runtime: boolean;
  };
  sshPassphrase: string;
  expectedFingerprint?: string;
}

export interface ApiErrorDetails {
  status: number;
  code: string;
}
