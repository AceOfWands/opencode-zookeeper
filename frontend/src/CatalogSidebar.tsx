import { useState } from "react";
import type { AgentStatus, IdentitySummary } from "./types";

function agentStatusClass(status: string): string {
  if (status === "running") return "border-emerald-800 bg-emerald-950/50 text-emerald-300";
  if (status === "idle") return "border-sky-800 bg-sky-950/50 text-sky-300";
  if (status === "starting" || status === "provisioning" || status === "paused") {
    return "border-amber-800 bg-amber-950/50 text-amber-300";
  }
  if (status === "error") return "border-rose-800 bg-rose-950/50 text-rose-300";
  return "border-slate-700 bg-slate-800/70 text-slate-300";
}

interface CatalogSidebarProps {
  identities: IdentitySummary[];
  selectedId: string | null;
  agents: AgentStatus[];
  agentsCheckedAt: Date | null;
  agentsError: string | null;
  deletingAgentId: string | null;
  onNew: () => void;
  onSelect: (id: string) => void;
  onRefreshAgents: () => void;
  onDeleteAgent: (agent: AgentStatus) => void;
}

export function CatalogSidebar({
  identities,
  selectedId,
  agents,
  agentsCheckedAt,
  agentsError,
  deletingAgentId,
  onNew,
  onSelect,
  onRefreshAgents,
  onDeleteAgent
}: CatalogSidebarProps) {
  const [search, setSearch] = useState("");
  const visibleIdentities = identities.filter(identity =>
    `${identity.name} ${identity.id} ${identity.description ?? ""}`.toLowerCase().includes(search.toLowerCase())
  );

  return (
    <aside className="border-b border-slate-800 bg-slate-900/80 p-5 lg:min-h-screen lg:border-b-0 lg:border-r">
      <div className="mb-8 flex items-center gap-3">
        <div className="grid size-10 place-items-center rounded-xl bg-indigo-500 text-lg font-bold text-white">A</div>
        <div><div className="font-semibold tracking-tight">Agent Catalog</div><div className="text-xs text-slate-400">Identity management</div></div>
      </div>
      <div className="mb-3 flex items-center justify-between">
        <h2 className="text-xs font-semibold uppercase tracking-widest text-slate-400">Identities</h2>
        <button type="button" onClick={onNew} className="rounded-lg bg-indigo-500 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-400 cursor-pointer">+ New</button>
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
            onClick={() => onSelect(identity.id)}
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
              {agentsCheckedAt ? `Updated ${agentsCheckedAt.toLocaleTimeString()}` : "Connecting..."}
            </p>
          </div>
          <button type="button" onClick={onRefreshAgents} className="rounded-lg border border-slate-700 px-2 py-1 text-xs hover:bg-slate-800 cursor-pointer">Refresh</button>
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
                    onClick={() => onDeleteAgent(agent)}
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
  );
}
