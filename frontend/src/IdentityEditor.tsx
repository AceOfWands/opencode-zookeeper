import { type FormEvent } from "react";
import type { IdentityDraft, Repository, Skill, EnvironmentVariable } from "./types";

const inputClass = "field mt-2";
const textAreaClass = "codefield";
const sectionClass = "rounded-2xl border border-slate-800 bg-slate-900/60 p-5 sm:p-6";
const buttonClass = "rounded-lg border border-slate-700 px-3 py-2 text-sm hover:bg-slate-800 cursor-pointer";

export interface IdentityEditorProps {
  draft: IdentityDraft;
  creating: boolean;
  sshKeyPassphraseRequired: boolean;
  sshKeyCheckError: string | null;
  sshKeyCheckInFlight: boolean;
  onChange: (draft: IdentityDraft) => void;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
  onCancel: () => void;
}

export function IdentityEditor({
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
            <span><span className="block font-medium">Files</span><span className="mt-1 block text-xs text-slate-400">Allow the agent to upload workspace files to its Telegram topic.</span></span>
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
            <span><span className="block font-medium">Git checkout</span><span className="mt-1 block text-xs text-slate-400">Switch to a local branch or fetch and create a tracking branch from origin.</span></span>
          </label>
          <label className="flex items-center gap-3 rounded-xl border border-slate-700 bg-slate-950/60 p-4 text-sm text-slate-200">
            <input type="checkbox" checked={draft.gitCreateBranch} onChange={event => setField("gitCreateBranch", event.currentTarget.checked)} className="accent-indigo-500" />
            <span><span className="block font-medium">Git create branch</span><span className="mt-1 block text-xs text-slate-400">Create a new local branch from an existing local or remote branch.</span></span>
          </label>
          <label className="flex items-center gap-3 rounded-xl border border-slate-700 bg-slate-950/60 p-4 text-sm text-slate-200">
            <input type="checkbox" checked={draft.gitBranches} onChange={event => setField("gitBranches", event.currentTarget.checked)} className="accent-indigo-500" />
            <span><span className="block font-medium">Git remote branches</span><span className="mt-1 block text-xs text-slate-400">List branches available on the configured origin remote.</span></span>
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
        <div className="mb-4"><h2 className="font-semibold">Periodic check-ins</h2><p className="mt-1 text-sm text-slate-400">Let a running agent periodically decide whether it has a useful update to send to its Telegram topic.</p></div>
        <label className="flex items-start gap-3 rounded-xl border border-slate-700 bg-slate-950/60 p-4 text-sm text-slate-200">
          <input type="checkbox" checked={draft.autonomyEnabled} onChange={event => setField("autonomyEnabled", event.currentTarget.checked)} className="mt-1 accent-indigo-500" />
          <span><span className="block font-medium">Enable periodic check-ins</span><span className="mt-1 block text-xs text-slate-400">If there is nothing useful to report, the agent stays silent. This setting also requires autonomy to be enabled on the server.</span></span>
        </label>
        <div className="mt-4 grid gap-4 sm:grid-cols-2">
          <label className="block text-sm">Minimum interval (seconds)<input type="number" min="1" value={draft.autonomyInterval} onChange={event => setField("autonomyInterval", event.currentTarget.value)} className={inputClass} placeholder="900" /><span className="mt-1 block text-xs text-slate-400">Minimum time between checks (900 seconds = 15 minutes). Checks may happen later depending on the server's polling interval.</span></label>
          <label className="block text-sm">What should the agent check for?<textarea value={draft.initialPrompt} onChange={event => setField("initialPrompt", event.currentTarget.value)} className="field mt-2 min-h-20" placeholder="For example: Report important blockers, but skip routine updates." /><span className="mt-1 block text-xs text-slate-400">Describe what counts as a useful update. Updates are sent to the instance's Telegram topic.</span></label>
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