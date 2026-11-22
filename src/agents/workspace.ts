import fs from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import os from "node:os";
import { config } from "../config.js";
import { logger } from "../logger.js";
import type { RepositorySpec } from "../types.js";
import type { IdentityEnvironmentSecrets } from "../identity/environment-secrets.js";
import { formatGitSshCommand } from "../identity/provisioner.js";
import type { ContainerRuntime, BindMount } from "../runtime/container-runtime.js";
import type { AgentRegistry } from "./registry.js";
import type { TelegramGateway } from "../telegram/gateway.js";

const MAX_TELEGRAM_FILE_SIZE = 50 * 1024 * 1024;
export type GitRepositoryAction = "update" | "push" | "checkout" | "create_branch" | "branches";

export interface AgentToolCapabilities {
  files: boolean;
  git: Record<GitRepositoryAction, boolean>;
}

function isMissingFile(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

function toHostPath(containerPath: string, containerRoot: string, hostRoot: string): string {
  const relative = path.relative(containerRoot, containerPath);
  if (relative.startsWith("..") || path.isAbsolute(relative)) throw new Error("Mount path is outside its configured root");
  return path.join(hostRoot, relative);
}

export class AgentWorkspaceService {
  constructor(
    private readonly runtime: ContainerRuntime,
    private readonly registry: AgentRegistry,
    private readonly telegram: TelegramGateway,
    private readonly environmentSecrets: IdentityEnvironmentSecrets
  ) {}

  async sendTelegramFile(id: string, requestedPath: string, comment?: string): Promise<void> {
    const instance = this.registry.get(id);
    if (!instance) throw new Error("Agent not found");
    if (!instance.telegramTopicId) throw new Error("Agent has no Telegram topic");
    if (instance.status !== "running" && instance.status !== "idle") {
      throw new Error("Agent must be running to send files");
    }

    const root = path.join(config.instanceRoot, id);
    const snapshot = JSON.parse(await fs.readFile(path.join(root, "identity-snapshot.json"), "utf8")) as {
      manifest?: { outputs?: { files?: boolean } };
    };
    if (snapshot.manifest?.outputs?.files !== true) {
      throw new Error("File output is not enabled for this agent");
    }

    if (!requestedPath || requestedPath.includes("\\") || requestedPath.includes("\0")) {
      throw new Error("File path must be a workspace-relative POSIX path");
    }
    const workspacePath = requestedPath.startsWith("/workspace/")
      ? requestedPath.slice("/workspace/".length)
      : requestedPath;
    if (path.posix.isAbsolute(workspacePath)) {
      throw new Error("File path must be inside /workspace");
    }
    const normalizedPath = path.posix.normalize(workspacePath);
    if (normalizedPath === "." || normalizedPath === ".." || normalizedPath.startsWith("../")) {
      throw new Error("File path must identify a file inside /workspace");
    }

    const workspace = await fs.realpath(path.join(root, "workspace"));
    const filePath = path.resolve(workspace, ...normalizedPath.split("/"));
    const realFilePath = await fs.realpath(filePath);
    const relativeFilePath = path.relative(workspace, realFilePath);
    if (!relativeFilePath || relativeFilePath === ".." || relativeFilePath.startsWith(`..${path.sep}`) || path.isAbsolute(relativeFilePath)) {
      throw new Error("File path must resolve inside /workspace");
    }
    let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
    try {
      handle = await fs.open(realFilePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
      const stat = await handle.stat();
      if (!stat.isFile()) throw new Error("Only regular files can be sent to Telegram");
      if (stat.size > MAX_TELEGRAM_FILE_SIZE) throw new Error("Telegram file exceeds the 50 MB limit");

      let openedInsideWorkspace = false;
      try {
        const openedRealPath = await fs.realpath(`/proc/self/fd/${handle.fd}`);
        const relativeOpenedPath = path.relative(workspace, openedRealPath);
        openedInsideWorkspace = relativeOpenedPath !== "" &&
          relativeOpenedPath !== ".." &&
          !relativeOpenedPath.startsWith(`..${path.sep}`) &&
          !path.isAbsolute(relativeOpenedPath);
      } catch {
        const [currentRealPath, currentStat] = await Promise.all([
          fs.realpath(realFilePath),
          fs.lstat(realFilePath)
        ]);
        const relativeCurrentPath = path.relative(workspace, currentRealPath);
        const currentInsideWorkspace = relativeCurrentPath !== "" &&
          relativeCurrentPath !== ".." &&
          !relativeCurrentPath.startsWith(`..${path.sep}`) &&
          !path.isAbsolute(relativeCurrentPath);
        openedInsideWorkspace = currentInsideWorkspace &&
          currentStat.dev === stat.dev &&
          currentStat.ino === stat.ino;
      }
      if (!openedInsideWorkspace) {
        throw new Error("File path must resolve inside /workspace");
      }

      const content = await handle.readFile();
      if (content.byteLength > MAX_TELEGRAM_FILE_SIZE) throw new Error("Telegram file exceeds the 50 MB limit");

      await this.telegram.uploadFile(
        instance.telegramTopicId,
        path.basename(realFilePath).replace(/[\r\n]/g, "_"),
        content,
        comment
      );
    } finally {
      await handle?.close();
    }
  }

  async toolCapabilities(id: string): Promise<AgentToolCapabilities> {
    if (!this.registry.get(id)) throw new Error("Agent not found");
    const snapshot = JSON.parse(await fs.readFile(
      path.join(config.instanceRoot, id, "identity-snapshot.json"),
      "utf8"
    )) as {
      manifest?: {
        outputs?: {
          files?: boolean;
          git?: Partial<Record<GitRepositoryAction, boolean>>;
        };
      };
    };
    return {
      files: snapshot.manifest?.outputs?.files === true,
      git: {
        update: snapshot.manifest?.outputs?.git?.update === true,
        push: snapshot.manifest?.outputs?.git?.push === true,
        checkout: snapshot.manifest?.outputs?.git?.checkout === true,
        create_branch: snapshot.manifest?.outputs?.git?.create_branch === true,
        branches: snapshot.manifest?.outputs?.git?.branches === true
      }
    };
  }

  private async readGitKnownHosts(): Promise<Buffer> {
    const candidates = [
      path.join(config.sshSecretsDir, "known_hosts"),
      path.join(os.homedir(), ".ssh", "known_hosts")
    ];
    for (const candidate of candidates) {
      try {
        const stat = await fs.stat(candidate);
        if (!stat.isFile()) throw new Error(`SSH known_hosts is not a regular file: ${candidate}`);
        return await fs.readFile(candidate);
      } catch (error) {
        if (!isMissingFile(error)) throw error;
      }
    }
    throw new Error("SSH known_hosts is required for Git operations in the helper container");
  }

  private async withGitHelper<T>(
    agentId: string,
    workspace: string,
    sshKeyPath: string | undefined,
    knownHosts: Buffer | undefined,
    sshPassphrase: string | undefined,
    operation: (helperId: string) => Promise<T>
  ): Promise<T> {
    const agentRoot = path.join(config.instanceRoot, agentId);
    const helperFiles = await fs.mkdtemp(path.join(agentRoot, "git-helper-"));
    let helperId: string | undefined;
    let operationFailed = false;
    try {
      const emptyHooks = path.join(helperFiles, "empty-hooks");
      await fs.mkdir(emptyHooks, { mode: 0o555 });
      if (process.platform !== "win32") await fs.chmod(emptyHooks, 0o555);

      const mounts: BindMount[] = [
        { source: toHostPath(workspace, config.instanceRoot, config.hostInstanceRoot), target: "/workspace" },
        { source: toHostPath(emptyHooks, config.instanceRoot, config.hostInstanceRoot),
          target: "/run/zookeeper/empty-hooks", readOnly: true }
      ];
      if (sshKeyPath) {
        const sshRoot = await fs.realpath(config.sshSecretsDir);
        mounts.push({
          source: toHostPath(sshKeyPath, sshRoot, config.hostSshSecretsDir),
          target: "/run/secrets/git-key",
          readOnly: true
        });
      }
      if (knownHosts) {
        const knownHostsFile = path.join(helperFiles, "known_hosts");
        await fs.writeFile(knownHostsFile, knownHosts, { mode: 0o600 });
        mounts.push({
          source: toHostPath(knownHostsFile, config.instanceRoot, config.hostInstanceRoot),
          target: "/run/secrets/known_hosts",
          readOnly: true
        });
      }

      const startupCommand = sshPassphrase
        ? [
            "cat > /tmp/zookeeper-ssh-askpass <<'EOF'",
            "#!/bin/sh",
            "printf '%s\\n' \"$ZK_SSH_PASSPHRASE\"",
            "EOF",
            "chmod 700 /tmp/zookeeper-ssh-askpass",
            "exec sleep infinity"
          ].join("\n")
        : "exec sleep infinity";
      helperId = await this.runtime.create({
        name: `git-${agentId.slice(0, 8)}-${crypto.randomUUID().slice(0, 8)}`,
        image: config.AGENT_IMAGE,
        env: {},
        mounts,
        workingDirectory: "/workspace",
        command: ["sh", "-lc", startupCommand],
        memory: "512m",
        nanoCpus: 1_000_000_000
      });
      await this.runtime.start(helperId);
      return await operation(helperId);
    } catch (error) {
      operationFailed = true;
      throw error;
    } finally {
      const cleanupErrors: unknown[] = [];
      if (helperId) {
        try { await this.runtime.remove(helperId); }
        catch (error) { cleanupErrors.push(error); }
      }
      try { await fs.rm(helperFiles, { recursive: true, force: true }); }
      catch (error) { cleanupErrors.push(error); }
      if (cleanupErrors.length > 0) {
        logger.error({ errors: cleanupErrors, agentId, helperId }, "Could not fully clean up Git helper");
        if (!operationFailed) throw new AggregateError(cleanupErrors, "Could not fully clean up Git helper");
      }
    }
  }

  async gitRepositoryAction(
    id: string,
    action: GitRepositoryAction,
    requestedDestination: string,
    branch?: string,
    base?: string
  ): Promise<string> {
    const instance = this.registry.get(id);
    if (!instance) throw new Error("Agent not found");
    if (instance.status !== "running" && instance.status !== "idle") {
      throw new Error("Agent must be running to manage repositories");
    }

    const root = path.join(config.instanceRoot, id);
    const snapshot = JSON.parse(await fs.readFile(path.join(root, "identity-snapshot.json"), "utf8")) as {
      manifest?: {
        outputs?: { git?: Partial<Record<GitRepositoryAction, boolean>> };
        repositories?: RepositorySpec[];
        ssh?: { key_ref: string; passphrase_secret?: string };
      };
      repositories?: RepositorySpec[];
    };
    if (snapshot.manifest?.outputs?.git?.[action] !== true) {
      throw new Error(`Git ${action} is not enabled for this agent`);
    }

    const repositories = snapshot.repositories ?? snapshot.manifest.repositories ?? [];
    const repository = repositories.find(candidate => candidate.destination === requestedDestination);
    if (!repository) throw new Error("Repository destination is not configured for this agent");
    if (!requestedDestination || path.isAbsolute(requestedDestination) || /^[\\/]/.test(requestedDestination) ||
      requestedDestination.split(/[\\/]/).includes("..")) {
      throw new Error("Configured repository destination is invalid");
    }
    if (action === "checkout" && (!branch || branch.length > 255 || /[\u0000-\u0020\u007f]/.test(branch))) {
      throw new Error("A valid branch name is required");
    }
    if (action === "create_branch") {
      if (!branch || branch.length > 255 || /[\u0000-\u0020\u007f]/.test(branch)) {
        throw new Error("A valid new branch name is required");
      }
      if (!base || base.length > 255 || /[\u0000-\u0020\u007f]/.test(base)) {
        throw new Error("A valid existing base branch name is required");
      }
    }

    const workspace = await fs.realpath(path.join(root, "workspace"));
    const destinationParts = requestedDestination.split(/[\\/]/).filter(part => part && part !== ".");
    if (destinationParts.length === 0) throw new Error("Configured repository destination is invalid");
    const repositoryPath = path.resolve(workspace, ...destinationParts);
    const relativePath = path.relative(workspace, repositoryPath);
    if (!relativePath || relativePath === ".." || relativePath.startsWith(`..${path.sep}`) || path.isAbsolute(relativePath)) {
      throw new Error("Repository destination must identify a repository inside /workspace");
    }

    let currentPath = workspace;
    for (const part of destinationParts) {
      currentPath = path.join(currentPath, part);
      const stat = await fs.lstat(currentPath);
      if (stat.isSymbolicLink()) throw new Error("Repository destination cannot contain symbolic links");
    }
    if (!(await fs.stat(repositoryPath)).isDirectory()) {
      throw new Error("Configured repository destination is not a directory");
    }

    const containerDirectory = path.posix.join("/workspace", ...destinationParts);
    const usesSsh =
      (repository.url.startsWith("git@") || /^ssh:\/\//i.test(repository.url));
    let sshKeyPath: string | undefined;
    let sshPassphrase: string | undefined;
    let knownHosts: Buffer | undefined;
    if (usesSsh) {
      knownHosts = await this.readGitKnownHosts();
      const ssh = snapshot.manifest?.ssh;
      if (ssh) {
        if (path.basename(ssh.key_ref) !== ssh.key_ref || ssh.key_ref.includes("..")) {
          throw new Error("Invalid SSH key reference in agent identity snapshot");
        }
        const sshRoot = await fs.realpath(config.sshSecretsDir);
        sshKeyPath = await fs.realpath(path.join(sshRoot, ssh.key_ref));
        const relativeKeyPath = path.relative(sshRoot, sshKeyPath);
        if (!relativeKeyPath || relativeKeyPath === ".." ||
          relativeKeyPath.startsWith(`..${path.sep}`) || path.isAbsolute(relativeKeyPath)) {
          throw new Error("SSH key is outside the SSH secrets directory");
        }
        if (!(await fs.stat(sshKeyPath)).isFile()) throw new Error("SSH key is not a regular file");
        if (ssh.passphrase_secret) {
          sshPassphrase = this.environmentSecrets.resolveSecret(ssh.passphrase_secret);
        }
      }
    }

    const configEntries: Array<[string, string]> = [
      ["core.hooksPath", "/run/zookeeper/empty-hooks"],
      ["credential.helper", ""],
      ["protocol.allow", "never"],
      ["protocol.ssh.allow", "always"],
      ["protocol.https.allow", "always"],
      ["protocol.http.allow", "always"],
      ["protocol.file.allow", "always"],
      ["protocol.ext.allow", "never"],
      ["core.fsmonitor", "false"],
      ["safe.directory", containerDirectory],
      ["core.autocrlf", "false"],
      ["core.eol", "lf"]
    ];
    const gitEnvironment = (withSshCredentials: boolean, filterDrivers: string[] = []) => {
      const entries = [...configEntries];
      for (const driver of filterDrivers) {
        entries.push(
          [`filter.${driver}.smudge`, ""],
          [`filter.${driver}.process`, ""],
          [`filter.${driver}.clean`, ""]
        );
      }
      const env: Record<string, string> = {
        GIT_TERMINAL_PROMPT: "0",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_COUNT: String(entries.length)
      };
      entries.forEach(([key, value], index) => {
        env[`GIT_CONFIG_KEY_${index}`] = key;
        env[`GIT_CONFIG_VALUE_${index}`] = value;
      });
      if (withSshCredentials && usesSsh) {
        env.GIT_SSH_COMMAND = sshKeyPath
          ? formatGitSshCommand("/run/secrets/git-key", process.platform, "/run/secrets/known_hosts")
          : "ssh -o StrictHostKeyChecking=yes -o UserKnownHostsFile=/run/secrets/known_hosts";
        if (sshPassphrase) {
          env.SSH_ASKPASS = "/tmp/zookeeper-ssh-askpass";
          env.SSH_ASKPASS_REQUIRE = "force";
          env.DISPLAY = "zookeeper";
          env.ZK_SSH_PASSPHRASE = sshPassphrase;
        }
      }
      return env;
    };
    const runGit = (helperId: string, args: string[], withSshCredentials = false, filterDrivers: string[] = []) =>
      this.runtime.exec(helperId, "git", args, containerDirectory,
        gitEnvironment(withSshCredentials, filterDrivers));
    const assertGitRoot = async (helperId: string) => {
      const result = await runGit(helperId, ["rev-parse", "--show-toplevel"]);
      if (result.exitCode !== 0) {
        throw new Error(result.output.trim() || `Git repository root lookup failed (exit code ${result.exitCode})`);
      }
      const actualRoot = result.output.trim();
      if (actualRoot !== containerDirectory) {
        throw new Error(`Configured destination is not the root of a Git repository (expected ${containerDirectory}, got ${actualRoot || "no root"})`);
      }
    };
    const throwGitError = (result: { output: string; exitCode: number }, operation: string): void => {
      if (result.exitCode !== 0) {
        throw new Error(result.output.trim() || `Git ${operation} failed (exit code ${result.exitCode})`);
      }
    };
    const assertConfiguredUpstream = async (helperId: string, push: boolean): Promise<string> => {
      const upstream = await runGit(helperId, [
        "rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"
      ]);
      let upstreamRef = upstream.output.trim();
      if (upstream.exitCode !== 0 || !upstreamRef.startsWith("origin/") || upstreamRef.length === "origin/".length) {
        const currentBranch = await runGit(helperId, ["symbolic-ref", "--short", "HEAD"]);
        if (currentBranch.exitCode !== 0) throw new Error("Git repository is in detached HEAD state");
        throwGitError(currentBranch, "current branch lookup");
        const branch = currentBranch.output.trim();
        if (!branch) throw new Error("Could not determine the current Git branch");

        const remoteListing = await runGit(helperId, [
          "ls-remote", "--heads", "origin", `refs/heads/${branch}`
        ], true);
        throwGitError(remoteListing, "remote branch lookup");
        if (!remoteListing.output.split(/\r?\n/).some(line =>
          new RegExp(`\\srefs/heads/${branch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`).test(line))) {
          throw new Error(`Remote branch origin/${branch} was not found`);
        }

        const remoteConfig = await runGit(helperId, [
          "config", "--local", `branch.${branch}.remote`, "origin"
        ]);
        throwGitError(remoteConfig, "remote branch upstream setup");
        const mergeConfig = await runGit(helperId, [
          "config", "--local", `branch.${branch}.merge`, `refs/heads/${branch}`
        ]);
        throwGitError(mergeConfig, "remote branch merge setup");
        upstreamRef = `origin/${branch}`;
      }
      const remote = await runGit(helperId, [
        "remote", "get-url", ...(push ? ["--push"] : []), "origin"
      ]);
      throwGitError(remote, "remote lookup");
      if (remote.output.trim() !== repository.url) {
        throw new Error("Git origin does not match the repository URL configured for this identity");
      }
      return upstreamRef.slice("origin/".length);
    };
    const runInHelper = (
      withSshCredentials: boolean,
      operation: (helperId: string) => Promise<string>
    ) => this.withGitHelper(
      id,
      workspace,
      withSshCredentials ? sshKeyPath : undefined,
      withSshCredentials ? knownHosts : undefined,
      withSshCredentials ? sshPassphrase : undefined,
      operation
    );

    if (action === "update") {
      await runInHelper(true, async helperId => {
        await assertGitRoot(helperId);
        const upstreamBranch = await assertConfiguredUpstream(helperId, false);
        const result = await runGit(helperId, [
          "fetch", "--upload-pack=git-upload-pack", "origin", upstreamBranch
        ], true);
        throwGitError(result, "fetch");
        return result.output.trim();
      });
      return runInHelper(false, async helperId => {
        await assertGitRoot(helperId);
        const filters = await runGit(helperId, [
          "config", "--local", "--name-only", "--get-regexp", "^filter\\..*\\.(smudge|process|clean)$"
        ]);
        if (filters.exitCode !== 0 && filters.exitCode !== 1) throwGitError(filters, "filter inspection");
        const filterDrivers = [...new Set(filters.output.split(/\r?\n/)
          .map(line => /^filter\.(.+)\.(?:smudge|process|clean)$/i.exec(line)?.[1])
          .filter((driver): driver is string => Boolean(driver)))];
        const merge = await runGit(helperId, ["merge", "--ff-only", "FETCH_HEAD"], false, filterDrivers);
        throwGitError(merge, "update");
        return merge.output.trim() || `Git update completed for ${requestedDestination}.`;
      });
    }

    return runInHelper(action === "push" || action === "checkout" || action === "create_branch" || action === "branches", async helperId => {
      await assertGitRoot(helperId);
      if (action === "branches") {
        const remote = await runGit(helperId, ["remote", "get-url", "origin"]);
        throwGitError(remote, "remote lookup");
        if (remote.output.trim() !== repository.url) {
          throw new Error("Git origin does not match the repository URL configured for this identity");
        }
        const result = await runGit(helperId, ["ls-remote", "--heads", "origin"], true);
        throwGitError(result, "remote branch listing");
        const branches = result.output.split(/\r?\n/)
          .map(line => /^\S+\s+refs\/heads\/(.+)$/u.exec(line)?.[1])
          .filter((branchName): branchName is string => Boolean(branchName))
          .sort((left, right) => left.localeCompare(right));
        return branches.length > 0
          ? branches.join("\n")
          : "No remote branches found.";
      }
      if (action === "create_branch") {
        const branchCheck = await runGit(helperId, ["check-ref-format", "--branch", branch!]);
        if (branchCheck.exitCode !== 0) throw new Error("Invalid new branch name");
        const baseCheck = await runGit(helperId, ["check-ref-format", "--branch", base!]);
        if (baseCheck.exitCode !== 0) throw new Error("Invalid base branch name");

        const existingBranch = await runGit(helperId, [
          "show-ref", "--verify", "--quiet", `refs/heads/${branch}`
        ]);
        if (existingBranch.exitCode === 0) throw new Error(`Local branch ${branch} already exists`);
        if (existingBranch.exitCode !== 0 && existingBranch.exitCode !== 1) {
          throwGitError(existingBranch, "local branch lookup");
        }

        const remote = await runGit(helperId, ["remote", "get-url", "origin"]);
        throwGitError(remote, "remote lookup");
        if (remote.output.trim() !== repository.url) {
          throw new Error("Git origin does not match the repository URL configured for this identity");
        }

        let baseRef = `refs/heads/${base}`;
        const localBase = await runGit(helperId, [
          "show-ref", "--verify", "--quiet", baseRef
        ]);
        if (localBase.exitCode === 0) {
          baseRef = base!;
        } else if (localBase.exitCode === 1) {
          const fetched = await runGit(helperId, [
            "fetch", "--upload-pack=git-upload-pack", "origin",
            `+refs/heads/${base}:refs/remotes/origin/${base}`
          ], true);
          throwGitError(fetched, "base branch fetch");
          baseRef = `refs/remotes/origin/${base}`;
        } else {
          throwGitError(localBase, "base branch lookup");
        }

        const result = await runGit(helperId, ["switch", "-c", branch!, baseRef]);
        throwGitError(result, "create branch");
        return result.output.trim() || `Git branch ${branch} created from ${base} for ${requestedDestination}.`;
      }
      if (action === "checkout") {
        const branchResult = await runGit(helperId, ["check-ref-format", "--branch", branch!]);
        if (branchResult.exitCode !== 0) throw new Error("Invalid branch name");
        const localBranch = await runGit(helperId, [
          "show-ref", "--verify", "--quiet", `refs/heads/${branch}`
        ]);
        if (localBranch.exitCode === 0) {
          const result = await runGit(helperId, ["switch", branch!]);
          throwGitError(result, "checkout");
          return result.output.trim() || `Git checkout completed for ${requestedDestination}.`;
        }
        if (localBranch.exitCode !== 1) throwGitError(localBranch, "local branch lookup");

        const remote = await runGit(helperId, ["remote", "get-url", "origin"]);
        throwGitError(remote, "remote lookup");
        if (remote.output.trim() !== repository.url) {
          throw new Error("Git origin does not match the repository URL configured for this identity");
        }
        const fetched = await runGit(helperId, [
          "fetch",
          "--upload-pack=git-upload-pack",
          "origin",
          `+refs/heads/${branch}:refs/remotes/origin/${branch}`
        ], true);
        throwGitError(fetched, "remote branch fetch");
        const remoteBranch = await runGit(helperId, [
          "show-ref", "--verify", "--quiet", `refs/remotes/origin/${branch}`
        ]);
        if (remoteBranch.exitCode === 1) {
          throw new Error(`Remote branch origin/${branch} was not found after fetch`);
        }
        if (remoteBranch.exitCode !== 0) throwGitError(remoteBranch, "remote branch lookup");
        const filters = await runGit(helperId, [
          "config", "--local", "--name-only", "--get-regexp", "^filter\\..*\\.(smudge|process|clean)$"
        ]);
        if (filters.exitCode !== 0 && filters.exitCode !== 1) throwGitError(filters, "filter inspection");
        const filterDrivers = [...new Set(filters.output.split(/\r?\n/)
          .map(line => /^filter\.(.+)\.(?:smudge|process|clean)$/i.exec(line)?.[1])
          .filter((driver): driver is string => Boolean(driver)))];
        const result = await runGit(helperId, [
          "switch", "-c", branch!, `refs/remotes/origin/${branch}`
        ], false, filterDrivers);
        throwGitError(result, "remote branch checkout");
        const upstreamRemote = await runGit(helperId, [
          "config", "--local", `branch.${branch}.remote`, "origin"
        ]);
        throwGitError(upstreamRemote, "remote branch upstream setup");
        const upstreamMerge = await runGit(helperId, [
          "config", "--local", `branch.${branch}.merge`, `refs/heads/${branch}`
        ]);
        throwGitError(upstreamMerge, "remote branch merge setup");
        return result.output.trim() || `Git checkout completed for ${requestedDestination} (created branch ${branch} from origin/${branch}).`;
      }
      const upstreamBranch = await assertConfiguredUpstream(helperId, true);
      const result = await runGit(helperId, [
        "push", "--no-verify", "origin", `HEAD:refs/heads/${upstreamBranch}`
      ], true);
      throwGitError(result, "push");
      return result.output.trim() || `Git push completed for ${requestedDestination}.`;
    });
  }
}
