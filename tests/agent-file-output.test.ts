import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { config } from "../src/config.js";
import { AgentManager } from "../src/agents/manager.js";

let tempRoot: string | undefined;
const originalInstanceRoot = config.instanceRoot;

afterEach(async () => {
  config.instanceRoot = originalInstanceRoot;
  if (tempRoot) await rm(tempRoot, { recursive: true, force: true });
  tempRoot = undefined;
});

describe("agent Telegram file output", () => {
  it("uploads only files contained in the enabled agent workspace", async () => {
    tempRoot = await mkdtemp(path.join(os.tmpdir(), "agent-file-output-"));
    config.instanceRoot = tempRoot;
    const agentId = "550e8400-e29b-41d4-a716-446655440000";
    const agentRoot = path.join(tempRoot, agentId);
    const workspace = path.join(agentRoot, "workspace");
    await mkdir(workspace, { recursive: true });
    await writeFile(path.join(agentRoot, "identity-snapshot.json"), JSON.stringify({
      manifest: { outputs: { text: true, files: true } }
    }));
    await writeFile(path.join(workspace, "report.txt"), "hello");

    const uploadFile = vi.fn().mockResolvedValue(undefined);
    const registry = {
      get: vi.fn().mockReturnValue({ id: agentId, status: "running", telegramTopicId: "123" })
    };
    const manager = new AgentManager(
      {} as never,
      {} as never,
      {} as never,
      registry as never,
      { uploadFile } as never,
      {} as never
    );

    await manager.sendTelegramFile(agentId, "/workspace/report.txt", "Done");
    expect(uploadFile).toHaveBeenCalledWith("123", "report.txt", Buffer.from("hello"), "Done");
    await expect(manager.sendTelegramFile(agentId, "../identity-snapshot.json")).rejects.toThrow("inside /workspace");
    expect(uploadFile).toHaveBeenCalledTimes(1);
    expect(await readFile(path.join(workspace, "report.txt"), "utf8")).toBe("hello");
  });

  it("rejects symbolic links as Telegram file output", async () => {
    tempRoot = await mkdtemp(path.join(os.tmpdir(), "agent-file-output-link-"));
    config.instanceRoot = tempRoot;
    const agentId = "550e8400-e29b-41d4-a716-446655440001";
    const agentRoot = path.join(tempRoot, agentId);
    const workspace = path.join(agentRoot, "workspace");
    await mkdir(workspace, { recursive: true });
    await writeFile(path.join(agentRoot, "identity-snapshot.json"), JSON.stringify({
      manifest: { outputs: { text: true, files: true } }
    }));
    await writeFile(path.join(tempRoot, "outside.txt"), "secret");
    await symlink(path.join(tempRoot, "outside.txt"), path.join(workspace, "report.txt"));

    const uploadFile = vi.fn().mockResolvedValue(undefined);
    const registry = {
      get: vi.fn().mockReturnValue({ id: agentId, status: "running", telegramTopicId: "123" })
    };
    const manager = new AgentManager(
      {} as never,
      {} as never,
      {} as never,
      registry as never,
      { uploadFile } as never,
      {} as never
    );

    await expect(manager.sendTelegramFile(agentId, "/workspace/report.txt")).rejects.toThrow();
    expect(uploadFile).not.toHaveBeenCalled();
  });
});
