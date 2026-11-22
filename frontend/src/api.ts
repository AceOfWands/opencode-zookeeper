import type {
  ApiErrorDetails,
  EditableIdentity,
  IdentityDraft,
  IdentityPayload
} from "./types";

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class ApiError extends Error implements ApiErrorDetails {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export function isApiError(error: unknown): error is ApiError {
  return error instanceof ApiError;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function createDraft(identity?: EditableIdentity): IdentityDraft {
  return {
    id: identity?.id ?? "",
    name: identity?.name ?? "",
    description: identity?.description ?? "",
    version: identity?.version ?? "1.0.0",
    instructions: identity?.instructions ?? "",
    userData: identity?.userData ?? "",
    opencodeConfig: JSON.stringify(identity?.opencodeConfig ?? {}, null, 2),
    outputFiles: Boolean(identity?.outputs?.files),
    gitUpdate: Boolean(identity?.outputs?.git?.update),
    gitPush: Boolean(identity?.outputs?.git?.push),
    gitCheckout: Boolean(identity?.outputs?.git?.checkout),
    gitCreateBranch: Boolean(identity?.outputs?.git?.create_branch),
    gitBranches: Boolean(identity?.outputs?.git?.branches),
    environment: identity?.environment.map(variable => ({ ...variable })) ?? [],
    sshKeyRef: identity?.ssh?.key_ref ?? "",
    sshPassphraseKeyRef: identity?.ssh?.key_ref ?? "",
    sshPassphrase: "",
    sshPassphraseConfigured: Boolean(identity?.ssh?.passphrase_configured),
    sshMountPath: identity?.ssh?.mount_path ?? "",
    sshReadOnly: identity?.ssh?.read_only !== false,
    sshMountRuntime: Boolean(identity?.ssh?.mount_runtime),
    repositories: (identity?.repositories ?? []).map(repository => ({
      url: repository.url,
      branch: repository.branch ?? "",
      destination: repository.destination
    })),
    skills: identity?.skills.map(skill => ({ ...skill })) ?? [],
    workingDirectory: identity?.runtime?.working_directory ?? "/workspace",
    autonomyEnabled: Boolean(identity?.autonomy?.enabled),
    autonomyInterval: String(identity?.autonomy?.interval_seconds ?? 900),
    initialPrompt: identity?.autonomy?.initial_prompt ?? ""
  };
}

export function createApiClient(
  getToken: () => string,
  onUnauthorized: () => void
): <T>(url: string, options?: RequestInit) => Promise<T> {
  return async <T,>(url: string, options: RequestInit = {}): Promise<T> => {
    const token = getToken();
    const response = await fetch(url, {
      ...options,
      headers: {
        ...(options.body != null ? { "content-type": "application/json" } : {}),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...options.headers
      }
    });
    let data: unknown = {};
    try {
      data = await response.json();
    } catch {
      data = {};
    }
    if (response.status === 401) {
      onUnauthorized();
      throw new ApiError("Authentication required", 401, "UNAUTHORIZED");
    }
    if (!response.ok) {
      const record = isRecord(data) ? data : {};
      const message = typeof record.error === "string"
        ? record.error
        : `Request failed (${response.status})`;
      const code = typeof record.code === "string" ? record.code : "HTTP_ERROR";
      throw new ApiError(message, response.status, code);
    }
    return data as T;
  };
}
