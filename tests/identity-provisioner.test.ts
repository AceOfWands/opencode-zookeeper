import { afterEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { config } from "../src/config.js";
import { formatGitSshCommand, IdentityProvisioner } from "../src/identity/provisioner.js";
import type { ResolvedIdentity } from "../src/types.js";

let tempRoot: string | undefined;
const originalInstanceRoot = config.instanceRoot;
const originalSshSecretsDir = config.sshSecretsDir;

afterEach(async () => {
  config.instanceRoot = originalInstanceRoot;
  config.sshSecretsDir = originalSshSecretsDir;
  if (tempRoot) await rm(tempRoot, { recursive: true, force: true });
  tempRoot = undefined;
});

describe("identity tool provisioning", () => {
  it("adds the authenticated remote MCP server when file or Git tools are enabled", async () => {
    tempRoot = await mkdtemp(path.join(os.tmpdir(), "identity-mcp-"));
    config.instanceRoot = tempRoot;
    const provisioner = new IdentityProvisioner();
    const baseIdentity: ResolvedIdentity = {
      manifest: {
        id: "test-identity",
        name: "Test identity",
        version: "1.0.0",
        files: { instructions: "AGENTS.md", opencode: "opencode.json" },
        outputs: { text: true, files: true }
      },
      root: tempRoot,
      instructions: "Test instructions",
      opencodeConfig: { mcp: { servers: { existing: { type: "remote", url: "https://example.test/mcp" } } } },
      repositories: [],
      skills: [],
      fingerprint: "test"
    };

    const enabled = await provisioner.prepare(baseIdentity, "agent-enabled");
    const enabledConfig = JSON.parse(await readFile(path.join(enabled.workspace, "opencode.json"), "utf8"));
    expect(enabledConfig.mcp.servers["zookeeper-telegram"]).toEqual({
      type: "remote",
      url: config.AGENT_MCP_URL,
      oauth: false,
      codemode: false,
      headers: { Authorization: "Bearer agent-enabled" }
    });
    expect(enabledConfig.mcp.servers.existing).toEqual({ type: "remote", url: "https://example.test/mcp" });

    const gitEnabledIdentity = {
      ...baseIdentity,
      manifest: {
        ...baseIdentity.manifest,
        outputs: { text: true as const, files: false, git: { update: true, push: false, checkout: false } }
      }
    };
    const gitEnabled = await provisioner.prepare(gitEnabledIdentity, "agent-git-enabled");
    const gitConfig = JSON.parse(await readFile(path.join(gitEnabled.workspace, "opencode.json"), "utf8"));
    expect(gitConfig.mcp.servers["zookeeper-telegram"]).toBeDefined();
    expect(await readFile(path.join(gitEnabled.workspace, "AGENTS.md"), "utf8"))
      .toContain("zookeeper-git-update");

    const disabledIdentity = {
      ...baseIdentity,
      manifest: {
        ...baseIdentity.manifest,
        outputs: { text: true as const, files: false, git: { update: false, push: false, checkout: false } }
      }
    };
    const disabled = await provisioner.prepare(disabledIdentity, "agent-disabled");
    const disabledConfig = JSON.parse(await readFile(path.join(disabled.workspace, "opencode.json"), "utf8"));
    expect(disabledConfig.mcp.servers["zookeeper-telegram"]).toBeUndefined();
  });

  it("never persists an SSH passphrase in an identity snapshot", async () => {
    tempRoot = await mkdtemp(path.join(os.tmpdir(), "identity-ssh-passphrase-"));
    config.instanceRoot = tempRoot;
    config.sshSecretsDir = path.join(tempRoot, "ssh-secrets");
    await mkdir(config.sshSecretsDir, { recursive: true });
    await writeFile(path.join(config.sshSecretsDir, "deploy-key"), "private key fixture");
    const provisioner = new IdentityProvisioner();
    const identity: ResolvedIdentity = {
      manifest: {
        id: "test-identity",
        name: "Test identity",
        version: "1.0.0",
        files: { instructions: "AGENTS.md", opencode: "opencode.json" },
        ssh: { key_ref: "deploy-key", passphrase_secret: "secret://00000000-0000-4000-8000-000000000000" }
      },
      root: tempRoot,
      instructions: "Test instructions",
      opencodeConfig: {},
      repositories: [],
      skills: [],
      fingerprint: "test"
    };

    await provisioner.prepare(identity, "agent-passphrase", "secret passphrase");
    const snapshot = await readFile(path.join(tempRoot, "agent-passphrase", "identity-snapshot.json"), "utf8");
    expect(snapshot).toContain("secret://00000000-0000-4000-8000-000000000000");
    expect(snapshot).not.toContain("secret passphrase");
  });
});

describe("Git SSH command formatting", () => {
  it("preserves Windows path separators and quotes paths containing spaces", () => {
    expect(formatGitSshCommand(String.raw`C:\Users\Andrea\ssh keys\gitlab`, "win32"))
      .toBe("ssh -i 'C:/Users/Andrea/ssh keys/gitlab' -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes");
  });

  it("escapes apostrophes in shell paths", () => {
    expect(formatGitSshCommand("/home/andrea/Andrea's key"))
      .toBe("ssh -i '/home/andrea/Andrea'\\''s key' -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes");
  });
});
