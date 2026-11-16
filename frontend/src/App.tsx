import { useEffect, useRef, useState, type FormEvent } from "react";

interface IdentitySummary {
  id: string;
  name: string;
  version: string;
  description?: string;
}

interface AgentStatus {
  id: string;
  identityId: string;
  identityVersion: string;
  displayName: string;
  status: string;
  containerName: string;
  createdAt: string;
}

interface Repository {
  url: string;
  branch: string;
  destination: string;
}

interface Skill {
  name: string;
  content: string;
}

interface EnvironmentVariable {
  key: string;
  value: string;
  secret: boolean;
  secretId?: string;
  secretConfigured?: boolean;
}

interface EditableIdentity {
  id: string;
  name: string;
  description: string;
  version: string;
  instructions: string;
  userData?: string;
  opencodeConfig: Record<string, unknown>;
  outputs: { text: boolean; files: boolean; git: { update: boolean; push: boolean; checkout: boolean } };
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

interface IdentityDraft {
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

interface IdentityPayload {
  id: string;
  name: string;
  description: string;
  version: string;
  instructions: string;
  userData: string;
  opencodeConfig: Record<string, unknown>;
  outputs: { text: true; files: boolean; git: { update: boolean; push: boolean; checkout: boolean } };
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

const inputClass = "field mt-2";
const textAreaClass = "codefield";
const sectionClass = "rounded-2xl border border-slate-800 bg-slate-900/60 p-5 sm:p-6";
const buttonClass = "rounded-lg border border-slate-700 px-3 py-2 text-sm hover:bg-slate-800 cursor-pointer";

function createDraft(identity?: EditableIdentity): IdentityDraft {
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

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function agentStatusClass(status: string): string {
  if (status === "running") return "border-emerald-800 bg-emerald-950/50 text-emerald-300";
  if (status === "idle") return "border-sky-800 bg-sky-950/50 text-sky-300";
  if (status === "starting" || status === "provisioning" || status === "paused") {
    return "border-amber-800 bg-amber-950/50 text-amber-300";
  }
  if (status === "error") return "border-rose-800 bg-rose-950/50 text-rose-300";
  return "border-slate-700 bg-slate-800/70 text-slate-300";
}

export default function App() {
  const [identities, setIdentities] = useState<IdentitySummary[]>([]);
  const [agents, setAgents] = useState<AgentStatus[]>([]);
  const [agentsCheckedAt, setAgentsCheckedAt] = useState<Date | null>(null);
  const [agentsError, setAgentsError] = useState<string | null>(null);
  const [deletingAgentId, setDeletingAgentId] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [original, setOriginal] = useState<EditableIdentity | null>(null);
  const [creating, setCreating] = useState(false);
  const [draft, setDraft] = useState<IdentityDraft | null>(null);
  const [sshKeyPassphraseRequired, setSshKeyPassphraseRequired] = useState(false);
  const [sshKeyCheckError, setSshKeyCheckError] = useState<string | null>(null);
  const [sshKeyCheckInFlight, setSshKeyCheckInFlight] = useState(false);
  const [notice, setNotice] = useState<{ message: string; kind: "success" | "error" } | null>(null);
  const [tokenInput, setTokenInput] = useState("");
  const tokenRef = useRef(sessionStorage.getItem("identityCatalogToken") ?? "");
  const [authenticated, setAuthenticated] = useState(Boolean(tokenRef.current));
  const agentsRefreshInFlight = useRef(false);
  const tokenDialog = useRef<HTMLDialogElement>(null);

  const showTokenDialog = () => {
    if (tokenDialog.current && !tokenDialog.current.open) tokenDialog.current.showModal();
  };

  const api = async <T,>(url: string, options: RequestInit = {}): Promise<T> => {
    const response = await fetch(url, {
      ...options,
      headers: {
        ...(options.body != null ? { "content-type": "application/json" } : {}),
        ...(tokenRef.current ? { authorization: `Bearer ${tokenRef.current}` } : {}),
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
      sessionStorage.removeItem("identityCatalogToken");
      tokenRef.current = "";
      setAuthenticated(false);
      throw new Error("Authentication required");
    }
    if (!response.ok) {
      const message = typeof data === "object" && data !== null && "error" in data
        ? String(data.error)
        : `Request failed (${response.status})`;
      throw new Error(message);
    }
    return data as T;
  };

  const refreshList = async () => {
    setIdentities(await api<IdentitySummary[]>("/api/identities"));
  };

  const refreshAgents = async () => {
    if (agentsRefreshInFlight.current || !tokenRef.current) return;
    agentsRefreshInFlight.current = true;
    try {
      setAgents(await api<AgentStatus[]>("/api/agents"));
      setAgentsCheckedAt(new Date());
      setAgentsError(null);
    } catch (error) {
      setAgentsError(errorMessage(error));
    } finally {
      agentsRefreshInFlight.current = false;
    }
  };

  const loadIdentity = async (id: string) => {
    try {
      setNotice(null);
      const identity = await api<EditableIdentity>(`/api/identities/${encodeURIComponent(id)}`);
      setSelectedId(id);
      setCreating(false);
      setOriginal(identity);
      setDraft(createDraft(identity));
      await refreshList();
    } catch (error) {
      setNotice({ message: errorMessage(error), kind: "error" });
    }
  };

  useEffect(() => {
    if (!authenticated) {
      showTokenDialog();
      return;
    }
    void refreshList().catch(error => setNotice({ message: errorMessage(error), kind: "error" }));
    const controller = new AbortController();
    const connectToAgentEvents = async () => {
      while (!controller.signal.aborted) {
        try {
          const response = await fetch("/api/agents/events", {
            headers: tokenRef.current ? { authorization: `Bearer ${tokenRef.current}` } : {},
            signal: controller.signal
          });
          if (response.status === 401) {
            sessionStorage.removeItem("identityCatalogToken");
            tokenRef.current = "";
            setAuthenticated(false);
            throw new Error("Authentication required");
          }
          if (!response.ok) throw new Error(`Request failed (${response.status})`);
          if (!response.body) throw new Error("Agent event stream is unavailable");

          const reader = response.body.getReader();
          const decoder = new TextDecoder();
          let buffer = "";
          while (!controller.signal.aborted) {
            const { done, value } = await reader.read();
            if (done) throw new Error("Agent event stream ended");
            buffer += decoder.decode(value, { stream: true });

            let frameBoundary = /\r?\n\r?\n/.exec(buffer);
            while (frameBoundary?.index !== undefined) {
              const frame = buffer.slice(0, frameBoundary.index);
              buffer = buffer.slice(frameBoundary.index + frameBoundary[0].length);
              const data = frame.split(/\r?\n/)
                .filter(line => line.startsWith("data:"))
                .map(line => line.slice(5).replace(/^ /, ""))
                .join("\n");
              if (data) {
                setAgents(JSON.parse(data) as AgentStatus[]);
                setAgentsCheckedAt(new Date());
                setAgentsError(null);
              }
              frameBoundary = /\r?\n\r?\n/.exec(buffer);
            }
          }
        } catch (error) {
          if (controller.signal.aborted) return;
          setAgentsError(errorMessage(error));
          if (errorMessage(error) === "Authentication required") return;
          await new Promise(resolve => window.setTimeout(resolve, 5000));
        }
      }
    };
    void connectToAgentEvents();
    return () => controller.abort();
  }, [authenticated]);

  const sshKeyRef = draft?.sshKeyRef.trim() ?? "";
  useEffect(() => {
    let active = true;
    setSshKeyPassphraseRequired(false);
    setSshKeyCheckError(null);
    if (!authenticated || !sshKeyRef) {
      setSshKeyCheckInFlight(false);
      return () => { active = false; };
    }

    setSshKeyCheckInFlight(true);
    const timeout = window.setTimeout(() => {
      void api<{ requiresPassphrase: boolean }>("/api/ssh-keys/inspect", {
        method: "POST",
        body: JSON.stringify({ keyRef: sshKeyRef })
      }).then(result => {
        if (active) setSshKeyPassphraseRequired(result.requiresPassphrase);
      }).catch(error => {
        if (active) setSshKeyCheckError(errorMessage(error));
      }).finally(() => {
        if (active) setSshKeyCheckInFlight(false);
      });
    }, 300);
    return () => {
      active = false;
      window.clearTimeout(timeout);
    };
  }, [authenticated, sshKeyRef]);

  const visibleIdentities = identities.filter(identity =>
    `${identity.name} ${identity.id} ${identity.description ?? ""}`.toLowerCase().includes(search.toLowerCase())
  );

  const startNewIdentity = () => {
    setNotice(null);
    setSelectedId(null);
    setOriginal(null);
    setCreating(true);
    setDraft(createDraft({
      id: "",
      name: "",
      description: "",
      version: "1.0.0",
      instructions: "# Agent instructions\n\nDescribe the role, responsibilities and working principles of this agent.",
      userData: "",
      opencodeConfig: {},
      outputs: { text: true, files: false, git: { update: false, push: false, checkout: false } },
      environment: [],
      repositories: [],
      skills: [],
      fingerprint: ""
    }));
  };

  const handleSave = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!draft) return;

    try {
      let opencodeConfig: unknown;
      try {
        opencodeConfig = JSON.parse(draft.opencodeConfig);
      } catch {
        throw new Error("OpenCode configuration is not valid JSON");
      }
      if (!isRecord(opencodeConfig)) {
        throw new Error("OpenCode configuration must be a JSON object");
      }
      const environment: EnvironmentVariable[] = [];
      const environmentKeys = new Set<string>();
      for (const variable of draft.environment) {
        const key = variable.key.trim();
        if (!key && !variable.value && !variable.secret && !variable.secretId) continue;
        if (!key) throw new Error("Every environment variable needs a key");
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
          throw new Error(`Invalid environment variable name: ${key}`);
        }
        if (environmentKeys.has(key)) throw new Error(`Duplicate environment variable: ${key}`);
        environmentKeys.add(key);
        if (variable.secret && !variable.secretId && !variable.value) {
          throw new Error(`Enter a value for new secret variable ${key}`);
        }
        if (!variable.secret && variable.secretId && !variable.value) {
          throw new Error(`Enter a value for ${key} before removing its secret status`);
        }
        environment.push({
          key,
          value: variable.value,
          secret: variable.secret,
          ...(variable.secretId ? { secretId: variable.secretId } : {})
        });
      }
      if (!draft.name.trim() || !draft.version.trim() || !draft.instructions.trim()) {
        throw new Error("Name, version and instructions are required");
      }

      const payload: IdentityPayload = {
        id: draft.id.trim(),
        name: draft.name.trim(),
        description: draft.description.trim(),
        version: draft.version.trim(),
        instructions: draft.instructions,
        userData: draft.userData,
        opencodeConfig,
        outputs: {
          text: true,
          files: draft.outputFiles,
          git: {
            update: draft.gitUpdate,
            push: draft.gitPush,
            checkout: draft.gitCheckout
          }
        },
        environment,
        repositories: draft.repositories
          .map(repository => ({
            url: repository.url.trim(),
            branch: repository.branch.trim() || undefined,
            destination: repository.destination.trim()
          }))
          .filter(repository => repository.url || repository.destination),
        skills: draft.skills.map(skill => ({ name: skill.name.trim(), content: skill.content })),
        runtime: { working_directory: draft.workingDirectory.trim() || "/workspace" },
        autonomy: {
          enabled: draft.autonomyEnabled,
          interval_seconds: Number(draft.autonomyInterval || 900),
          initial_prompt: draft.initialPrompt
        },
        sshPassphrase: draft.sshPassphrase
      };

      if (draft.sshKeyRef.trim()) {
        payload.ssh = {
          key_ref: draft.sshKeyRef.trim(),
          ...(draft.sshMountPath.trim() ? { mount_path: draft.sshMountPath.trim() } : {}),
          read_only: draft.sshReadOnly,
          mount_runtime: draft.sshMountRuntime
        };
      }
      if (original?.fingerprint && !creating) payload.expectedFingerprint = original.fingerprint;

      const isCreating = creating;
      const id = selectedId;
      await api(
        isCreating ? "/api/identities" : `/api/identities/${encodeURIComponent(id ?? payload.id)}`,
        { method: isCreating ? "POST" : "PUT", body: JSON.stringify(payload) }
      );
      await loadIdentity(payload.id);
      setNotice({ message: "Identity saved successfully.", kind: "success" });
    } catch (error) {
      setNotice({ message: errorMessage(error), kind: "error" });
    }
  };

  const handleDelete = async () => {
    if (!selectedId || !window.confirm(`Delete identity "${selectedId}" from the catalog? Existing agent snapshots are not affected.`)) return;
    try {
      await api(`/api/identities/${encodeURIComponent(selectedId)}`, { method: "DELETE" });
      setSelectedId(null);
      setOriginal(null);
      setDraft(null);
      setNotice({ message: "Identity deleted.", kind: "success" });
      await refreshList();
    } catch (error) {
      setNotice({ message: errorMessage(error), kind: "error" });
    }
  };

  const handleDeleteAgent = async (agent: AgentStatus) => {
    if (!window.confirm(`Delete agent "${agent.displayName}"? Its container (if present), Slack channel, and local data will also be removed.`)) return;
    setDeletingAgentId(agent.id);
    setNotice(null);
    try {
      await api(`/api/agents/${encodeURIComponent(agent.id)}`, { method: "DELETE" });
      setAgents(current => current.filter(item => item.id !== agent.id));
      setNotice({ message: `Agent "${agent.displayName}" deleted.`, kind: "success" });
    } catch (error) {
      setNotice({ message: errorMessage(error), kind: "error" });
    } finally {
      setDeletingAgentId(null);
    }
  };

  const handleDuplicate = () => {
    if (!original) return;
    const newId = window.prompt("New identity ID (lowercase letters, numbers and hyphens):", `${original.id}-copy`);
    if (!newId) return;
    const copy = structuredClone(original);
    copy.id = newId;
    copy.name = `${copy.name} (copy)`;
    copy.version = "1.0.0";
    copy.environment = copy.environment.map(variable => variable.secret
      ? { ...variable, value: "", secretId: undefined, secretConfigured: false }
      : variable);
    setSelectedId(null);
    setOriginal(null);
    setCreating(true);
    setDraft(createDraft(copy));
  };

  const handleCancel = () => {
    if (selectedId) {
      void loadIdentity(selectedId);
    } else {
      setDraft(null);
      setCreating(false);
    }
  };

  const handleTokenSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    tokenRef.current = tokenInput;
    sessionStorage.setItem("identityCatalogToken", tokenInput);
    tokenDialog.current?.close();
    setAuthenticated(true);
    setTokenInput("");
  };

  return (
    <>
      <div className="min-h-screen lg:grid lg:grid-cols-[280px_minmax(0,1fr)]">
        <aside className="border-b border-slate-800 bg-slate-900/80 p-5 lg:min-h-screen lg:border-b-0 lg:border-r">
          <div className="mb-8 flex items-center gap-3">
            <div className="grid size-10 place-items-center rounded-xl bg-indigo-500 text-lg font-bold text-white">A</div>
            <div><div className="font-semibold tracking-tight">Agent Catalog</div><div className="text-xs text-slate-400">Identity management</div></div>
          </div>
          <div className="mb-3 flex items-center justify-between">
            <h2 className="text-xs font-semibold uppercase tracking-widest text-slate-400">Identities</h2>
            <button type="button" onClick={startNewIdentity} className="rounded-lg bg-indigo-500 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-400 cursor-pointer">+ New</button>
          </div>
          <input
            value={search}
            onChange={event => setSearch(event.currentTarget.value)}
            placeholder="Search identities..."
            aria-label="Search identities"
            className="mb-3 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm outline-none focus:border-indigo-400"
          />
          <div className="space-y-1">
            {visibleIdentities.map(identity => (
              <button
                type="button"
                key={identity.id}
                onClick={() => void loadIdentity(identity.id)}
                className={`w-full rounded-xl px-3 py-3 text-left transition ${selectedId === identity.id ? "bg-indigo-500/15 ring-1 ring-indigo-400/40" : "hover:bg-slate-800"}`}
              >
                <div className="text-sm font-medium">{identity.name}</div>
                <div className="mt-1 text-xs text-slate-500">{identity.id} · v{identity.version}</div>
              </button>
            ))}
          </div>
          <section aria-label="Live agent status" className="mt-8 border-t border-slate-800 pt-5">
            <div className="mb-3 flex items-start justify-between gap-2">
              <div>
                <h2 className="text-xs font-semibold uppercase tracking-widest text-slate-400">Runtime agents</h2>
                <p className="mt-1 text-xs text-slate-500">
                  {agentsCheckedAt
                    ? `Updated ${agentsCheckedAt.toLocaleTimeString()}`
                    : "Connecting..."}
                </p>
              </div>
              <button type="button" onClick={() => void refreshAgents()} className="rounded-lg border border-slate-700 px-2 py-1 text-xs hover:bg-slate-800 cursor-pointer">Refresh</button>
            </div>
            {agentsError ? (
              <p role="status" className="rounded-lg border border-rose-900 bg-rose-950/40 px-3 py-2 text-xs text-rose-200">
                Could not refresh agents: {agentsError}
              </p>
            ) : agents.length === 0 ? (
              <p className="rounded-lg border border-slate-800 bg-slate-950/50 px-3 py-3 text-xs text-slate-400">
                {agentsCheckedAt ? "No agent instances found." : "Loading agent instances..."}
              </p>
            ) : (
              <ul className="divide-y divide-slate-800">
                {agents.map(agent => (
                  <li
                    key={agent.id}
                    title={`${agent.identityId} · v${agent.identityVersion} · ${agent.containerName} · Created ${new Date(agent.createdAt).toLocaleString()}`}
                    className="flex min-w-0 items-center justify-between gap-2 py-2"
                  >
                    <div className="min-w-0">
                      <h3 className="truncate text-sm font-medium" title={agent.displayName}>{agent.displayName}</h3>
                      <p className="truncate font-mono text-[10px] text-slate-500">{agent.id}</p>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      <span className={`rounded-full border px-2 py-0.5 text-[10px] font-medium capitalize ${agentStatusClass(agent.status)}`}>
                        {agent.status}
                      </span>
                      <button
                        type="button"
                        disabled={deletingAgentId !== null}
                        onClick={() => void handleDeleteAgent(agent)}
                        aria-label={deletingAgentId === agent.id ? "Deleting agent" : `Delete agent ${agent.displayName}`}
                        title={deletingAgentId === agent.id ? "Deleting..." : "Delete agent"}
                        className="grid size-7 place-items-center rounded-lg border border-rose-900/70 text-rose-300 hover:bg-rose-950/60 disabled:cursor-not-allowed disabled:opacity-40 cursor-pointer"
                      >
                        {deletingAgentId === agent.id ? (
                          <span aria-hidden="true" className="text-xs">...</span>
                        ) : (
                          <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" className="size-4">
                            <path strokeLinecap="round" strokeLinejoin="round" d="M4 7h16M10 11v6m4-6v6M5.5 7l1 13h11l1-13M9 7V4h6v3" />
                          </svg>
                        )}
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </section>
          <div className="mt-8 rounded-xl border border-slate-800 bg-slate-950/70 p-3 text-xs leading-5 text-slate-400">
            This console manages identity definitions only. Running agent instances and their snapshots are not modified.
          </div>
        </aside>

        <main className="min-w-0 p-5 sm:p-8">
          <header className="mb-7 flex flex-wrap items-start justify-between gap-4">
            <div>
              <p className="mb-1 text-xs font-semibold uppercase tracking-[.2em] text-indigo-300">Configuration workspace</p>
              <h1 className="text-2xl font-semibold tracking-tight sm:text-3xl">{draft?.name || "Identity catalog"}</h1>
              <p className="mt-2 text-sm text-slate-400">
                {draft
                  ? draft.id ? `${draft.id} · Version ${draft.version}` : "Create a new reusable agent identity."
                  : "Create and maintain reusable agent identities."}
              </p>
            </div>
            <div className="flex gap-2">
              <button type="button" disabled={!original || creating} onClick={handleDuplicate} className="rounded-lg border border-slate-700 px-3 py-2 text-sm text-slate-300 hover:bg-slate-800 disabled:opacity-40 cursor-pointer">Duplicate</button>
              <button type="button" disabled={!selectedId || creating} onClick={() => void handleDelete()} className="rounded-lg border border-rose-900/70 px-3 py-2 text-sm text-rose-300 hover:bg-rose-950/60 disabled:opacity-40 cursor-pointer">Delete</button>
            </div>
          </header>

          {notice && (
            <div role="status" className={`mb-5 rounded-xl border px-4 py-3 text-sm ${notice.kind === "error" ? "border-rose-900 bg-rose-950/50 text-rose-200" : "border-emerald-900 bg-emerald-950/40 text-emerald-200"}`}>
              {notice.message}
            </div>
          )}

          {!draft ? (
            <div className="rounded-2xl border border-dashed border-slate-700 p-12 text-center">
              <div className="mx-auto mb-4 grid size-12 place-items-center rounded-2xl bg-slate-800 text-xl">✦</div>
              <h2 className="text-lg font-semibold">Select an identity</h2>
              <p className="mt-2 text-sm text-slate-400">Choose an identity from the catalog or create a new one.</p>
            </div>
          ) : (
            <IdentityEditor
              draft={draft}
              creating={creating}
              sshKeyPassphraseRequired={sshKeyPassphraseRequired}
              sshKeyCheckError={sshKeyCheckError}
              sshKeyCheckInFlight={sshKeyCheckInFlight}
              onChange={setDraft}
              onSubmit={handleSave}
              onCancel={handleCancel}
            />
          )}
        </main>
      </div>

      <dialog ref={tokenDialog} className="m-auto w-[min(92vw,440px)] rounded-2xl border border-slate-700 bg-slate-900 p-6 text-slate-100 backdrop:bg-black/70">
        <h2 className="text-lg font-semibold">Administrator access</h2>
        <p className="mt-2 text-sm text-slate-400">Enter the admin password configured on the orchestrator.</p>
        <form onSubmit={event => void handleTokenSubmit(event)} className="mt-5">
          <input
            type="password"
            autoComplete="current-password"
            required
            value={tokenInput}
            onChange={event => setTokenInput(event.currentTarget.value)}
            className="field"
            placeholder="Bearer token"
            aria-label="Admin password"
          />
          <div className="mt-4 flex justify-end">
            <button className="rounded-lg bg-indigo-500 px-4 py-2 text-sm font-semibold text-white cursor-pointer">Continue</button>
          </div>
        </form>
      </dialog>
    </>
  );
}

interface IdentityEditorProps {
  draft: IdentityDraft;
  creating: boolean;
  sshKeyPassphraseRequired: boolean;
  sshKeyCheckError: string | null;
  sshKeyCheckInFlight: boolean;
  onChange: (draft: IdentityDraft) => void;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
  onCancel: () => void;
}

function IdentityEditor({
  draft,
  creating,
  sshKeyPassphraseRequired,
  sshKeyCheckError,
  sshKeyCheckInFlight,
  onChange,
  onSubmit,
  onCancel
}: IdentityEditorProps) {
  const setField = <K extends keyof IdentityDraft>(key: K, value: IdentityDraft[K]) => {
    onChange({ ...draft, [key]: value });
  };

  const updateRepository = (index: number, key: keyof Repository, value: string) => {
    setField("repositories", draft.repositories.map((repository, current) =>
      current === index ? { ...repository, [key]: value } : repository
    ));
  };

  const updateSkill = (index: number, key: keyof Skill, value: string) => {
    setField("skills", draft.skills.map((skill, current) =>
      current === index ? { ...skill, [key]: value } : skill
    ));
  };

  const updateEnvironment = (index: number, patch: Partial<EnvironmentVariable>) => {
    setField("environment", draft.environment.map((variable, current) =>
      current === index ? { ...variable, ...patch } : variable
    ));
  };

  return (
    <form onSubmit={onSubmit} className="space-y-6">
      <section className={sectionClass}>
        <div className="mb-5"><h2 className="font-semibold">General</h2><p className="mt-1 text-sm text-slate-400">Identity metadata and version.</p></div>
        <div className="grid gap-4 sm:grid-cols-2">
          <label className="block text-sm">Identity ID<input value={draft.id} onChange={event => setField("id", event.currentTarget.value)} required pattern="[a-z0-9][a-z0-9-]{0,62}" readOnly={!creating} className={inputClass} placeholder="software-architect" /></label>
          <label className="block text-sm">Display name<input value={draft.name} onChange={event => setField("name", event.currentTarget.value)} required maxLength={120} className={inputClass} placeholder="Software Architect" /></label>
          <label className="block text-sm">Version<input value={draft.version} onChange={event => setField("version", event.currentTarget.value)} required className={inputClass} placeholder="1.0.0" /></label>
          <label className="block text-sm sm:col-span-2">Description<input value={draft.description} onChange={event => setField("description", event.currentTarget.value)} maxLength={1000} className={inputClass} placeholder="Short description of this identity" /></label>
        </div>
      </section>

      <section className={sectionClass}>
        <div className="mb-4"><h2 className="font-semibold">Agent capabilities</h2><p className="mt-1 text-sm text-slate-400">Choose which tools this agent can use. Git tools are limited to repositories configured below.</p></div>
        <div className="space-y-3">
          <label className="flex items-center gap-3 rounded-xl border border-slate-700 bg-slate-950/60 p-4 text-sm text-slate-200">
            <input type="checkbox" checked disabled className="accent-indigo-500" aria-label="Text output (always enabled)" />
            <span><span className="block font-medium">Text</span><span className="mt-1 block text-xs text-slate-400">Always enabled.</span></span>
          </label>
          <label className="flex items-center gap-3 rounded-xl border border-slate-700 bg-slate-950/60 p-4 text-sm text-slate-200">
            <input type="checkbox" checked={draft.outputFiles} onChange={event => setField("outputFiles", event.currentTarget.checked)} className="accent-indigo-500" />
            <span><span className="block font-medium">Files</span><span className="mt-1 block text-xs text-slate-400">Allow the agent to upload workspace files to its Slack channel.</span></span>
          </label>
          <label className="flex items-center gap-3 rounded-xl border border-slate-700 bg-slate-950/60 p-4 text-sm text-slate-200">
            <input type="checkbox" checked={draft.gitUpdate} onChange={event => setField("gitUpdate", event.currentTarget.checked)} className="accent-indigo-500" />
            <span><span className="block font-medium">Git update</span><span className="mt-1 block text-xs text-slate-400">Pull upstream changes using fast-forward only.</span></span>
          </label>
          <label className="flex items-center gap-3 rounded-xl border border-slate-700 bg-slate-950/60 p-4 text-sm text-slate-200">
            <input type="checkbox" checked={draft.gitPush} onChange={event => setField("gitPush", event.currentTarget.checked)} className="accent-indigo-500" />
            <span><span className="block font-medium">Git push</span><span className="mt-1 block text-xs text-slate-400">Push the current branch to its configured upstream.</span></span>
          </label>
          <label className="flex items-center gap-3 rounded-xl border border-slate-700 bg-slate-950/60 p-4 text-sm text-slate-200">
            <input type="checkbox" checked={draft.gitCheckout} onChange={event => setField("gitCheckout", event.currentTarget.checked)} className="accent-indigo-500" />
            <span><span className="block font-medium">Git checkout</span><span className="mt-1 block text-xs text-slate-400">Switch to an existing local branch in a configured repository.</span></span>
          </label>
        </div>
        <p className="mt-3 text-xs text-slate-400">Git tools use a temporary isolated helper and the orchestrator's SSH key; credentials are not mounted into this agent. The SSH runtime mount below is only for direct SSH use by the agent.</p>
      </section>

      <section className={sectionClass}>
        <div className="mb-4"><h2 className="font-semibold">Instructions</h2><p className="mt-1 text-sm text-slate-400">The identity's AGENTS.md instructions.</p></div>
        <textarea value={draft.instructions} onChange={event => setField("instructions", event.currentTarget.value)} required spellCheck={false} className={`${textAreaClass} min-h-64`} />
      </section>

      <section className={sectionClass}>
        <div className="mb-4"><h2 className="font-semibold">User data</h2><p className="mt-1 text-sm text-slate-400">Optional shell script executed once when a new container first starts, before OpenCode launches. It runs after repositories are cloned.</p></div>
        <textarea aria-label="User data" value={draft.userData} onChange={event => setField("userData", event.currentTarget.value)} spellCheck={false} className={`${textAreaClass} min-h-48`} placeholder="#!/bin/sh&#10;# Initialize the container" />
      </section>

      <section className={sectionClass}>
        <div className="mb-4"><h2 className="font-semibold">OpenCode configuration</h2><p className="mt-1 text-sm text-slate-400">A JSON object written to opencode.json.</p></div>
        <textarea value={draft.opencodeConfig} onChange={event => setField("opencodeConfig", event.currentTarget.value)} required spellCheck={false} className={`${textAreaClass} min-h-64`} />
      </section>

      <section className={sectionClass}>
        <div className="mb-4">
          <h2 className="font-semibold">Container environment</h2>
          <p className="mt-1 text-sm text-slate-400">Variables injected when a new agent container starts.</p>
          <p className="mt-2 text-xs text-amber-300">Secret values are encrypted in a separate SQLite vault. They are never returned to the editor; leave a stored secret's value blank to keep it. The agent still receives the value as an environment variable.</p>
        </div>
        <div className="space-y-2">
          {draft.environment.map((variable, index) => (
            <div key={index} className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,2fr)_auto_auto]">
              <input
                aria-label={`Environment variable ${index + 1} key`}
                value={variable.key}
                onChange={event => updateEnvironment(index, { key: event.currentTarget.value })}
                className="field"
                placeholder="OPENAI_API_KEY"
              />
              <input
                aria-label={`Environment variable ${index + 1} value`}
                type={variable.secret ? "password" : "text"}
                autoComplete={variable.secret ? "new-password" : "off"}
                value={variable.value}
                onChange={event => updateEnvironment(index, { value: event.currentTarget.value })}
                className="field"
                placeholder={variable.secret
                  ? variable.secretConfigured ? "Stored (blank keeps current value)" : "Enter secret value"
                  : "Value"}
              />
              <label className="flex items-center gap-2 px-2 text-sm text-slate-300">
                <input
                  type="checkbox"
                  checked={variable.secret}
                  onChange={event => updateEnvironment(index, { secret: event.currentTarget.checked })}
                  className="accent-indigo-500"
                  aria-label={`Treat environment variable ${index + 1} as a secret`}
                />
                Secret
              </label>
              <button
                type="button"
                onClick={() => setField("environment", draft.environment.filter((_, current) => current !== index))}
                className="rounded-lg px-3 text-rose-300 hover:bg-rose-950/40 cursor-pointer"
              >
                Remove
              </button>
            </div>
          ))}
        </div>
        <button
          type="button"
          onClick={() => setField("environment", [...draft.environment, { key: "", value: "", secret: false }])}
          className={`mt-3 ${buttonClass}`}
        >
          + Add variable
        </button>
      </section>

      <section className={sectionClass}>
        <div className="mb-4"><h2 className="font-semibold">Repositories</h2><p className="mt-1 text-sm text-slate-400">Repositories cloned into the initial workspace. Destination must be relative.</p></div>
        <div className="space-y-3">
          {draft.repositories.map((repository, index) => (
            <div key={index} className="grid gap-2 rounded-xl border border-slate-800 bg-slate-950/60 p-3 sm:grid-cols-[minmax(0,2fr)_minmax(0,1fr)_minmax(0,1fr)_auto]">
              <input aria-label="Repository URL" value={repository.url} onChange={event => updateRepository(index, "url", event.currentTarget.value)} className="field" placeholder="https://github.com/org/repo.git" />
              <input aria-label="Repository branch" value={repository.branch} onChange={event => updateRepository(index, "branch", event.currentTarget.value)} className="field" placeholder="Branch (optional)" />
              <input aria-label="Repository destination" value={repository.destination} onChange={event => updateRepository(index, "destination", event.currentTarget.value)} className="field" placeholder="workspace path" />
              <button type="button" onClick={() => setField("repositories", draft.repositories.filter((_, current) => current !== index))} className="rounded-lg px-3 text-rose-300 hover:bg-rose-950/40">Remove</button>
            </div>
          ))}
        </div>
        <button type="button" onClick={() => setField("repositories", [...draft.repositories, { url: "", branch: "", destination: "" }])} className={`mt-3 ${buttonClass}`}>+ Add repository</button>
      </section>

      <section className={sectionClass}>
        <div className="mb-4"><h2 className="font-semibold">SSH key reference</h2><p className="mt-1 text-sm text-slate-400">Only the server-side secret filename is stored. Private key material is never exposed by this UI.</p></div>
        <div className="grid gap-4 sm:grid-cols-2">
          <label className="block text-sm">Key reference<input value={draft.sshKeyRef} onChange={event => onChange({ ...draft, sshKeyRef: event.currentTarget.value, sshPassphrase: "" })} className={inputClass} placeholder="git-deploy-key" /></label>
          <label className="block text-sm">Container mount path<input value={draft.sshMountPath} onChange={event => setField("sshMountPath", event.currentTarget.value)} className={inputClass} placeholder="/run/secrets/git-key" /></label>
          <label className="flex items-center gap-2 text-sm text-slate-300"><input type="checkbox" checked={draft.sshReadOnly} onChange={event => setField("sshReadOnly", event.currentTarget.checked)} className="accent-indigo-500" /> Read-only mount</label>
          <label className="flex items-center gap-2 text-sm text-slate-300"><input type="checkbox" checked={draft.sshMountRuntime} onChange={event => setField("sshMountRuntime", event.currentTarget.checked)} className="accent-indigo-500" /> Mount into agent runtime</label>
        </div>
        {sshKeyCheckInFlight && <p className="mt-3 text-xs text-slate-400">Checking SSH key protection…</p>}
        {sshKeyCheckError && <p role="alert" className="mt-3 text-xs text-rose-300">{sshKeyCheckError}</p>}
        {sshKeyPassphraseRequired && (
          <label className="mt-4 block max-w-xl text-sm">
            SSH key passphrase
            <input
              type="password"
              autoComplete="new-password"
              value={draft.sshPassphrase}
              onChange={event => setField("sshPassphrase", event.currentTarget.value)}
              className={inputClass}
              placeholder={draft.sshPassphraseConfigured && draft.sshPassphraseKeyRef === draft.sshKeyRef.trim()
                ? "Saved; leave blank to keep it"
                : "Enter the key passphrase"}
            />
            <span className="mt-1 block text-xs text-slate-400">
              The passphrase is encrypted in the secrets database and used only by the orchestrator when cloning.
            </span>
          </label>
        )}
      </section>

      <section className={sectionClass}>
        <div className="mb-4"><h2 className="font-semibold">Skills</h2><p className="mt-1 text-sm text-slate-400">Each skill is stored as skills/&lt;name&gt;/SKILL.md.</p></div>
        <div className="space-y-4">
          {draft.skills.map((skill, index) => (
            <div key={index} className="rounded-xl border border-slate-800 bg-slate-950/60 p-3">
              <div className="mb-2 flex gap-2">
                <input aria-label="Skill name" value={skill.name} onChange={event => updateSkill(index, "name", event.currentTarget.value)} className="field" placeholder="skill-name" />
                <button type="button" onClick={() => setField("skills", draft.skills.filter((_, current) => current !== index))} className="rounded-lg px-3 text-rose-300 hover:bg-rose-950/40">Remove</button>
              </div>
              <textarea aria-label="Skill instructions" value={skill.content} onChange={event => updateSkill(index, "content", event.currentTarget.value)} className="codefield min-h-32" placeholder="# Skill instructions" />
            </div>
          ))}
        </div>
        <button type="button" onClick={() => setField("skills", [...draft.skills, { name: "", content: "" }])} className={`mt-3 ${buttonClass}`}>+ Add skill</button>
      </section>

      <section className={sectionClass}>
        <div className="mb-4"><h2 className="font-semibold">Working directory</h2><p className="mt-1 text-sm text-slate-400">OpenCode starts in this directory when the instance launches.</p></div>
        <label className="block max-w-xl text-sm">Directory path<input value={draft.workingDirectory} onChange={event => setField("workingDirectory", event.currentTarget.value)} className={inputClass} placeholder="/workspace" /><span className="mt-1 block text-xs text-slate-400">Use an absolute path inside the agent container, such as /workspace or /workspace/my-repo.</span></label>
      </section>

      <section className={sectionClass}>
        <div className="mb-4"><h2 className="font-semibold">Periodic check-ins</h2><p className="mt-1 text-sm text-slate-400">Let a running agent periodically decide whether it has a useful update to send to its Slack channel.</p></div>
        <label className="flex items-start gap-3 rounded-xl border border-slate-700 bg-slate-950/60 p-4 text-sm text-slate-200">
          <input type="checkbox" checked={draft.autonomyEnabled} onChange={event => setField("autonomyEnabled", event.currentTarget.checked)} className="mt-1 accent-indigo-500" />
          <span><span className="block font-medium">Enable periodic check-ins</span><span className="mt-1 block text-xs text-slate-400">If there is nothing useful to report, the agent stays silent. This setting also requires autonomy to be enabled on the server.</span></span>
        </label>
        <div className="mt-4 grid gap-4 sm:grid-cols-2">
          <label className="block text-sm">Minimum interval (seconds)<input type="number" min="1" value={draft.autonomyInterval} onChange={event => setField("autonomyInterval", event.currentTarget.value)} className={inputClass} placeholder="900" /><span className="mt-1 block text-xs text-slate-400">Minimum time between checks (900 seconds = 15 minutes). Checks may happen later depending on the server's polling interval.</span></label>
          <label className="block text-sm">What should the agent check for?<textarea value={draft.initialPrompt} onChange={event => setField("initialPrompt", event.currentTarget.value)} className="field mt-2 min-h-20" placeholder="For example: Report important blockers, but skip routine updates." /><span className="mt-1 block text-xs text-slate-400">Describe what counts as a useful update. Updates are sent to the instance's Slack channel.</span></label>
        </div>
      </section>

      <div className="sticky bottom-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-700 bg-slate-950/95 p-3 shadow-2xl backdrop-blur">
        <span className="text-xs text-slate-400">Changes apply to future instances, not existing snapshots.</span>
        <div className="flex gap-2">
          <button type="button" onClick={onCancel} className="rounded-lg px-4 py-2 text-sm text-slate-300 hover:bg-slate-800">Cancel</button>
          <button type="submit" className="rounded-lg bg-indigo-500 px-5 py-2 text-sm font-semibold text-white hover:bg-indigo-400">{creating ? "Create identity" : "Save identity"}</button>
        </div>
      </div>
    </form>
  );
}
