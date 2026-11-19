import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { CatalogSidebar } from "./CatalogSidebar";
import { IdentityEditor } from "./IdentityEditor";
import { createApiClient, createDraft, errorMessage, isRecord } from "./api";
import { useAgentEventStream } from "./useAgentEventStream";
import type {
  AgentStatus,
  EditableIdentity,
  EnvironmentVariable,
  IdentityDraft,
  IdentityPayload,
  IdentitySummary
} from "./types";

export default function App() {
  const [identities, setIdentities] = useState<IdentitySummary[]>([]);
  const [agents, setAgents] = useState<AgentStatus[]>([]);
  const [agentsCheckedAt, setAgentsCheckedAt] = useState<Date | null>(null);
  const [agentsError, setAgentsError] = useState<string | null>(null);
  const [deletingAgentId, setDeletingAgentId] = useState<string | null>(null);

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

  const getToken = useCallback(() => tokenRef.current, []);
  const handleUnauthorized = useCallback(() => {
    sessionStorage.removeItem("identityCatalogToken");
    tokenRef.current = "";
    setAuthenticated(false);
  }, []);
  const api = createApiClient(getToken, handleUnauthorized);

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
      throw error;
    }
  };

  useEffect(() => {
    if (!authenticated) {
      showTokenDialog();
      return;
    }
    void refreshList().catch(error => setNotice({ message: errorMessage(error), kind: "error" }));
  }, [authenticated]);

  useAgentEventStream(authenticated, getToken, handleUnauthorized, setAgents, setAgentsCheckedAt, setAgentsError);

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
        <CatalogSidebar
          identities={identities}
          selectedId={selectedId}
          agents={agents}
          agentsCheckedAt={agentsCheckedAt}
          agentsError={agentsError}
          deletingAgentId={deletingAgentId}
          onNew={startNewIdentity}
          onSelect={id => void loadIdentity(id)}
          onRefreshAgents={() => void refreshAgents()}
          onDeleteAgent={agent => void handleDeleteAgent(agent)}
        />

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
