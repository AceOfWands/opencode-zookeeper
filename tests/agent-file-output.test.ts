import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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

describe("agent Slack file output", () => {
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
      get: vi.fn().mockReturnValue({ id: agentId, status: "running", slackChannelId: "C-agent" })
    };
    const manager = new AgentManager(
      {} as never,
      {} as never,
      {} as never,
      registry as never,
      { uploadFile } as never,
      {} as never
    );

    await manager.sendSlackFile(agentId, "/workspace/report.txt", "Done");
    expect(uploadFile).toHaveBeenCalledWith("C-agent", "report.txt", Buffer.from("hello"), "Done");
    await expect(manager.sendSlackFile(agentId, "../identity-snapshot.json")).rejects.toThrow("inside /workspace");
    expect(uploadFile).toHaveBeenCalledTimes(1);
    expect(await readFile(path.join(workspace, "report.txt"), "utf8")).toBe("hello");
  });
});
