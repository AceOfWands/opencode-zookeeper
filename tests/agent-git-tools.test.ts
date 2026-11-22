import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { config } from "../src/config.js";
import { AgentManager } from "../src/agents/manager.js";

let tempRoot: string | undefined;
const originalInstanceRoot = config.instanceRoot;
const originalHostInstanceRoot = config.hostInstanceRoot;
const originalSshSecretsDir = config.sshSecretsDir;
const originalHostSshSecretsDir = config.hostSshSecretsDir;

afterEach(async () => {
  config.instanceRoot = originalInstanceRoot;
  config.hostInstanceRoot = originalHostInstanceRoot;
  config.sshSecretsDir = originalSshSecretsDir;
  config.hostSshSecretsDir = originalHostSshSecretsDir;
  if (tempRoot) await rm(tempRoot, { recursive: true, force: true });
  tempRoot = undefined;
});

describe("agent Git tools", () => {
  it("runs Git operations in temporary helpers over the orchestrator workspace mount", async () => {
    tempRoot = await mkdtemp(path.join(os.tmpdir(), "agent-git-tools-"));
    config.instanceRoot = tempRoot;
    config.hostInstanceRoot = tempRoot;
    const agentId = "550e8400-e29b-41d4-a716-446655440000";
    const agentRoot = path.join(tempRoot, agentId);
    await mkdir(path.join(agentRoot, "workspace", "service"), { recursive: true });
    await writeFile(path.join(agentRoot, "identity-snapshot.json"), JSON.stringify({
      manifest: { outputs: { git: { update: true, push: true, checkout: true, create_branch: true, branches: true } } },
      repositories: [{ url: "https://example.test/service.git", destination: "service" }]
    }));

    const create = vi.fn().mockResolvedValue("git-helper");
    const start = vi.fn().mockResolvedValue(undefined);
    const exec = vi.fn(async (_id: string, _command: string, args: string[]) => {
      if (args[0] === "rev-parse" && args[1] === "--show-toplevel") {
        return { output: "/workspace/service\n", exitCode: 0 };
      }
      if (args[0] === "rev-parse") return { output: "origin/main\n", exitCode: 0 };
      if (args[0] === "show-ref" && args[3] === "refs/heads/feature/remote") {
        return { output: "", exitCode: 1 };
      }
      if (args[0] === "show-ref" && args[3] === "refs/heads/feature/login") {
        return { output: "", exitCode: 1 };
      }
      if (args[0] === "show-ref" && args[3] === "refs/remotes/origin/feature/remote") {
        return { output: "abc123 refs/remotes/origin/feature/remote\n", exitCode: 0 };
      }
      if (args[0] === "ls-remote") {
        return {
          output: "abc123\trefs/heads/main\ndef456\trefs/heads/feature/new-login\n",
          exitCode: 0
        };
      }
      if (args[0] === "remote") return { output: "https://example.test/service.git\n", exitCode: 0 };
      if (args[0] === "config" && args.includes("--name-only")) return { output: "", exitCode: 1 };
      if (args[0] === "config") return { output: "", exitCode: 0 };
      return { output: "", exitCode: 0 };
    });
    const remove = vi.fn().mockResolvedValue(undefined);
    const registry = {
      get: vi.fn().mockReturnValue({ id: agentId, status: "running", containerId: "container-1" })
    };
    const manager = new AgentManager(
      {} as never,
      {} as never,
      { create, start, exec, remove } as never,
      registry as never,
      {} as never,
      {} as never
    );

    await manager.gitRepositoryAction(agentId, "update", "service");
    await manager.gitRepositoryAction(agentId, "push", "service");
    await manager.gitRepositoryAction(agentId, "checkout", "service", "feature/fix");
    await manager.gitRepositoryAction(agentId, "checkout", "service", "feature/remote");
    await manager.gitRepositoryAction(agentId, "create_branch", "service", "feature/login", "main");
    await manager.gitRepositoryAction(agentId, "branches", "service");

    expect(create).toHaveBeenCalledTimes(7);
    expect(start).toHaveBeenCalledTimes(7);
    expect(remove).toHaveBeenCalledTimes(7);
    expect(create.mock.calls[0][0]).toEqual(expect.objectContaining({
      image: config.AGENT_IMAGE,
      env: {},
      workingDirectory: "/workspace",
      mounts: expect.arrayContaining([
        { source: path.join(agentRoot, "workspace"), target: "/workspace" }
      ])
    }));
    expect(exec).toHaveBeenCalledWith("git-helper", "git", [
      "fetch", "--upload-pack=git-upload-pack", "origin", "main"
    ], "/workspace/service", expect.objectContaining({
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_KEY_9: "safe.directory",
      GIT_CONFIG_VALUE_9: "/workspace/service"
    }));
    expect(exec).toHaveBeenCalledWith("git-helper", "git", [
      "merge", "--ff-only", "FETCH_HEAD"
    ], "/workspace/service", expect.objectContaining({ GIT_TERMINAL_PROMPT: "0" }));
    expect(exec).toHaveBeenCalledWith("git-helper", "git", [
      "push", "--no-verify", "origin", "HEAD:refs/heads/main"
    ], "/workspace/service", expect.objectContaining({ GIT_TERMINAL_PROMPT: "0" }));
    expect(exec).toHaveBeenCalledWith("git-helper", "git", ["switch", "feature/fix"],
      "/workspace/service", expect.any(Object));
    expect(exec).toHaveBeenCalledWith("git-helper", "git", [
      "fetch", "--upload-pack=git-upload-pack", "origin",
      "+refs/heads/feature/remote:refs/remotes/origin/feature/remote"
    ], "/workspace/service", expect.any(Object));
    expect(exec).toHaveBeenCalledWith("git-helper", "git", [
      "switch", "-c", "feature/remote", "refs/remotes/origin/feature/remote"
    ], "/workspace/service", expect.any(Object));
    expect(exec).toHaveBeenCalledWith("git-helper", "git", [
      "config", "--local", "branch.feature/remote.remote", "origin"
    ], "/workspace/service", expect.any(Object));
    expect(exec).toHaveBeenCalledWith("git-helper", "git", [
      "config", "--local", "branch.feature/remote.merge", "refs/heads/feature/remote"
    ], "/workspace/service", expect.any(Object));
    expect(exec).toHaveBeenCalledWith("git-helper", "git", [
      "switch", "-c", "feature/login", "main"
    ], "/workspace/service", expect.any(Object));
    expect(exec).toHaveBeenCalledWith("git-helper", "git", [
      "ls-remote", "--heads", "origin"
    ], "/workspace/service", expect.any(Object));

    await expect(manager.gitRepositoryAction(agentId, "push", "unconfigured"))
      .rejects.toThrow("not configured for this agent");

    exec.mockImplementationOnce(async () => ({
      output: "fatal: detected dubious ownership in repository at '/workspace/service'",
      exitCode: 128
    }));
    await expect(manager.gitRepositoryAction(agentId, "update", "service"))
      .rejects.toThrow("detected dubious ownership");
    expect(exec).toHaveBeenLastCalledWith("git-helper", "git", [
      "rev-parse", "--show-toplevel"
    ], "/workspace/service", expect.objectContaining({
      GIT_CONFIG_KEY_9: "safe.directory",
      GIT_CONFIG_VALUE_9: "/workspace/service"
    }));

    exec.mockImplementationOnce(async () => ({ output: "/workspace\n", exitCode: 0 }));
    await expect(manager.gitRepositoryAction(agentId, "update", "service"))
      .rejects.toThrow("expected /workspace/service, got /workspace");
  });

  it("mounts SSH credentials only in the helper and supplies a passphrase only to the SSH operation", async () => {
    tempRoot = await mkdtemp(path.join(os.tmpdir(), "agent-git-ssh-"));
    config.instanceRoot = tempRoot;
    config.hostInstanceRoot = tempRoot;
    config.sshSecretsDir = path.join(tempRoot, "ssh");
    config.hostSshSecretsDir = config.sshSecretsDir;
    await mkdir(config.sshSecretsDir, { recursive: true });
    const keyFile = path.join(config.sshSecretsDir, "deploy-key");
    await writeFile(keyFile, "private key");
    await writeFile(path.join(config.sshSecretsDir, "known_hosts"), "github.com ssh-ed25519 test-key\n");

    const agentId = "550e8400-e29b-41d4-a716-446655440002";
    const agentRoot = path.join(tempRoot, agentId);
    await mkdir(path.join(agentRoot, "workspace", "service"), { recursive: true });
    await writeFile(path.join(agentRoot, "identity-snapshot.json"), JSON.stringify({
      manifest: {
        outputs: { git: { push: true } },
        ssh: { key_ref: "deploy-key", passphrase_secret: "secret://ssh-key-passphrase" }
      },
      repositories: [{ url: "git@github.com:org/service.git", destination: "service" }]
    }));

    const create = vi.fn().mockResolvedValue("ssh-git-helper");
    const exec = vi.fn(async (_id: string, _command: string, args: string[]) => {
      if (args[0] === "rev-parse" && args[1] === "--show-toplevel") {
        return { output: "/workspace/service\n", exitCode: 0 };
      }
      if (args[0] === "rev-parse") return { output: "origin/main\n", exitCode: 0 };
      if (args[0] === "remote") return { output: "git@github.com:org/service.git\n", exitCode: 0 };
      return { output: "", exitCode: 0 };
    });
    const resolveSecret = vi.fn().mockReturnValue("private passphrase");
    const manager = new AgentManager(
      {} as never,
      {} as never,
      { create, start: vi.fn(), exec, remove: vi.fn() } as never,
      { get: vi.fn().mockReturnValue({ id: agentId, status: "running" }) } as never,
      {} as never,
      { resolveSecret } as never
    );

    await manager.gitRepositoryAction(agentId, "push", "service");

    const helperSpec = create.mock.calls[0][0];
    expect(helperSpec.env).toEqual({});
    expect(JSON.stringify(helperSpec)).not.toContain("private passphrase");
    expect(helperSpec.mounts).toEqual(expect.arrayContaining([
      { source: keyFile, target: "/run/secrets/git-key", readOnly: true },
      expect.objectContaining({ target: "/run/secrets/known_hosts", readOnly: true })
    ]));
    expect(exec).toHaveBeenCalledWith("ssh-git-helper", "git", [
      "push", "--no-verify", "origin", "HEAD:refs/heads/main"
    ], "/workspace/service", expect.objectContaining({
      ZK_SSH_PASSPHRASE: "private passphrase",
      SSH_ASKPASS: "/tmp/zookeeper-ssh-askpass",
      GIT_SSH_COMMAND: expect.stringContaining("/run/secrets/git-key")
    }));
    expect(resolveSecret).toHaveBeenCalledWith("secret://ssh-key-passphrase");
  });

  it("rejects disabled actions and unsafe configured destinations", async () => {
    tempRoot = await mkdtemp(path.join(os.tmpdir(), "agent-git-guard-"));
    config.instanceRoot = tempRoot;
    const agentId = "550e8400-e29b-41d4-a716-446655440001";
    const agentRoot = path.join(tempRoot, agentId);
    await mkdir(path.join(agentRoot, "workspace"), { recursive: true });
    const snapshotFile = path.join(agentRoot, "identity-snapshot.json");
    await writeFile(snapshotFile, JSON.stringify({
      manifest: { outputs: { git: { update: false, push: false, checkout: false } } },
      repositories: [{ url: "https://example.test/service.git", destination: "../outside" }]
    }));

    const create = vi.fn();
    const exec = vi.fn();
    const registry = {
      get: vi.fn().mockReturnValue({ id: agentId, status: "running", containerId: "container-1" })
    };
    const manager = new AgentManager(
      {} as never,
      {} as never,
      { create, exec } as never,
      registry as never,
      {} as never,
      {} as never
    );

    await expect(manager.gitRepositoryAction(agentId, "push", "../outside"))
      .rejects.toThrow("not enabled");
    await writeFile(snapshotFile, JSON.stringify({
      manifest: { outputs: { git: { update: true } } },
      repositories: [{ url: "https://example.test/service.git", destination: "../outside" }]
    }));
    await expect(manager.gitRepositoryAction(agentId, "update", "../outside"))
      .rejects.toThrow("destination is invalid");
    expect(create).not.toHaveBeenCalled();
    expect(exec).not.toHaveBeenCalled();
  });
});
