import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";
import { config } from "../config.js";
import type { ResolvedIdentity } from "../types.js";

function run(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    child.stderr.on("data", chunk => { stderr += chunk.toString(); });
    child.on("error", reject);
    child.on("close", code => code === 0 ? resolve() : reject(new Error(`${command} failed (${code}): ${stderr}`)));
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function formatGitSshCommand(
  keyPath: string,
  platform: NodeJS.Platform = process.platform,
  knownHostsPath?: string
): string {
  const quotePath = (file: string) => {
    const commandPath = platform === "win32" ? file.replace(/\\/g, "/") : file;
    return `'${commandPath.replace(/'/g, "'\\''")}'`;
  };
  return `ssh -i ${quotePath(keyPath)} -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes${
    knownHostsPath ? ` -o UserKnownHostsFile=${quotePath(knownHostsPath)}` : ""
  }`;
}

export class IdentityProvisioner {
  async prepare(identity: ResolvedIdentity, instanceId: string, sshPassphrase?: string): Promise<{
    root: string; workspace: string; state: string; sshKeyPath?: string;
  }> {
    const root = path.join(config.instanceRoot, instanceId);
    const workspace = path.join(root, "workspace");
    const state = path.join(root, "opencode-state");
    await fs.mkdir(workspace, { recursive: true });
    await fs.mkdir(path.join(state, "config", "opencode", "skills"), { recursive: true });
    if (process.platform !== "win32") {
      await fs.chmod(workspace, 0o770);
      await fs.chmod(state, 0o770);
    }

    // Persist the exact identity version used by this instance. Existing agents must not
    // silently inherit later catalog edits when restarted.
    await fs.writeFile(path.join(root, "identity-snapshot.json"), JSON.stringify({
      manifest: identity.manifest,
      repositories: identity.repositories,
      fingerprint: identity.fingerprint
    }, null, 2), { mode: 0o600 });

    let sshKeyPath: string | undefined;
    if (identity.manifest.ssh) {
      const keyRef = identity.manifest.ssh.key_ref;
      if (path.basename(keyRef) !== keyRef || keyRef.includes("..")) throw new Error("Invalid SSH key_ref");
      sshKeyPath = path.join(config.sshSecretsDir, keyRef);
      const stat = await fs.stat(sshKeyPath);
      if (!stat.isFile()) throw new Error("SSH key reference is not a regular file");
    }

    const gitTools = identity.manifest.outputs?.git ?? {};
    const enabledGitTools = Object.entries(gitTools)
      .filter(([, enabled]) => enabled)
      .map(([tool]) => tool);
    const gitInstructions = enabledGitTools.length > 0 ? [
      "",
      "## Git repository tools",
      "Use the `zookeeper-git-*` tools only for repositories listed below, passing the repository destination exactly as shown.",
      ...(gitTools.update ? ["- `zookeeper-git-update`: fast-forward-only update from the configured upstream."] : []),
      ...(gitTools.push ? ["- `zookeeper-git-push`: push the current branch to its configured upstream."] : []),
      ...(gitTools.checkout ? ["- `zookeeper-git-checkout`: switch to a local branch, or fetch and create it from `origin` when absent locally."] : []),
      ...(gitTools.create_branch ? ["- `zookeeper-git-create-branch`: create a new local branch from an existing local or remote branch."] : []),
      ...(gitTools.branches ? ["- `zookeeper-git-list-branches`: list branch names available on the configured `origin` remote."] : []),
      ...identity.repositories.map(repository => `- Repository destination: \`${repository.destination}\``)
    ] : [];
    const interactionInstructions = [
      "",
      "## Asking for user input",
      "When a missing decision blocks correct progress, use OpenCode's built-in question tool to ask the user. Prefer concise, concrete choices and wait for the user's answer before continuing. Questions are delivered in the agent's Telegram topic.",
      ...(identity.manifest.outputs?.files ? [
        "",
        "## Sending files to Telegram",
        "When you need to deliver a generated file, call the `zookeeper-send-file` MCP tool with its path inside /workspace. The file is uploaded to this agent's Telegram topic."
      ] : []),
      ...gitInstructions
    ].join("\n");
    await fs.writeFile(path.join(workspace, "AGENTS.md"),
      `${identity.instructions.trimEnd()}${interactionInstructions}\n`, { mode: 0o644 });
    const projectConfig = structuredClone(identity.opencodeConfig);
    if (identity.manifest.outputs?.files || enabledGitTools.length > 0) {
      const mcp = projectConfig.mcp === undefined ? {} : projectConfig.mcp;
      if (!isRecord(mcp)) throw new Error("OpenCode mcp configuration must be an object");
      const servers = mcp.servers === undefined ? {} : mcp.servers;
      if (!isRecord(servers)) throw new Error("OpenCode mcp.servers configuration must be an object");
      projectConfig.mcp = {
        ...mcp,
        servers: {
          ...servers,
          "zookeeper-telegram": {
            type: "remote",
            url: config.AGENT_MCP_URL,
            oauth: false,
            codemode: false,
            headers: { Authorization: `Bearer ${instanceId}` }
          }
        }
      };
    }
    await fs.writeFile(path.join(workspace, "opencode.json"), JSON.stringify(projectConfig, null, 2), { mode: 0o644 });

    for (const skill of identity.skills) {
      const destination = path.join(workspace, ".opencode", "skills", skill.name);
      await fs.mkdir(path.dirname(destination), { recursive: true });
      await fs.cp(skill.source, destination, { recursive: true });
    }

    const hasSshRepositories = identity.repositories.some(repository =>
      repository.url.startsWith("git@") || /^ssh:\/\//i.test(repository.url)
    );
    let askPassDirectory: string | undefined;
    try {
      let askPassPath: string | undefined;
      if (sshPassphrase && hasSshRepositories) {
        askPassDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "zookeeper-ssh-askpass-"));
        askPassPath = path.join(askPassDirectory, process.platform === "win32" ? "askpass.cmd" : "askpass");
        const askPassScript = process.platform === "win32"
          ? `@echo off\r\n"%NODE_EXE%" -e "process.stdout.write(process.env.ZK_SSH_PASSPHRASE || '')"\r\n`
          : "#!/bin/sh\nprintf '%s\\n' \"$ZK_SSH_PASSPHRASE\"\n";
        await fs.writeFile(askPassPath, askPassScript, { mode: 0o700 });
      }
      for (const repository of identity.repositories) {
        const destination = path.resolve(workspace, repository.destination);
        if (!destination.startsWith(workspace + path.sep)) throw new Error("Repository destination escapes workspace");
        await fs.mkdir(path.dirname(destination), { recursive: true });
        const args = [
          "-c", "core.autocrlf=false",
          "-c", "core.eol=lf",
          "clone", "--depth", "1"
        ];
        if (repository.branch) args.push("--branch", repository.branch);
        args.push(repository.url, destination);
        const env: NodeJS.ProcessEnv = {
          ...process.env,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null"
        };
        const isSshRepository = repository.url.startsWith("git@") || /^ssh:\/\//i.test(repository.url);
        if (sshKeyPath && isSshRepository) env.GIT_SSH_COMMAND = formatGitSshCommand(sshKeyPath);
        if (sshPassphrase && askPassPath && isSshRepository) {
          env.SSH_ASKPASS = askPassPath;
          env.SSH_ASKPASS_REQUIRE = "force";
          env.DISPLAY = env.DISPLAY ?? "zookeeper";
          env.ZK_SSH_PASSPHRASE = sshPassphrase;
          if (process.platform === "win32") env.NODE_EXE = process.execPath;
        }
        await run("git", args, workspace, env);
      }
    } finally {
      if (askPassDirectory) await fs.rm(askPassDirectory, { recursive: true, force: true });
    }

    if (!identity.manifest.ssh?.mount_runtime) sshKeyPath = undefined;
    await fs.writeFile(path.join(root, "instance.json"), JSON.stringify({
      identityId: identity.manifest.id,
      identityVersion: identity.manifest.version,
      identityFingerprint: identity.fingerprint,
      createdAt: new Date().toISOString()
    }, null, 2), { mode: 0o600 });

    return { root, workspace, state, sshKeyPath };
  }
}
