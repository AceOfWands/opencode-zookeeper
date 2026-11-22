import { afterEach, describe, expect, it, vi } from "vitest";
import Fastify from "fastify";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { registerAgentMcpServer } from "../src/mcp/server.js";

const agentId = "550e8400-e29b-41d4-a716-446655440000";
let app: ReturnType<typeof Fastify> | undefined;

afterEach(async () => {
  if (app) await app.close();
  app = undefined;
});

describe("agent MCP server", () => {
  it("authenticates with the agent ID and exposes its Telegram file tool", async () => {
    const sendTelegramFile = vi.fn().mockResolvedValue(undefined);
    const gitRepositoryAction = vi.fn().mockResolvedValue("Git checkout completed.");
    const registry = {
      get: vi.fn((id: string) => id === agentId ? { id, status: "running" } : undefined)
    };
    app = Fastify();
    registerAgentMcpServer(app, {
      sendTelegramFile,
      gitRepositoryAction,
      toolCapabilities: vi.fn().mockResolvedValue({
        files: true,
        git: { update: true, push: true, checkout: true, create_branch: true, branches: true }
      })
    } as never, registry as never);
    const address = await app.listen({ host: "127.0.0.1", port: 0 });

    const transport = new StreamableHTTPClientTransport(new URL(`${address}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${agentId}` } }
    });
    const client = new Client({ name: "test-client", version: "1.0.0" });
    try {
      await client.connect(transport);
      const tools = await client.listTools();
      expect(tools.tools.map(tool => tool.name)).toContain("zookeeper-send-file");
      expect(tools.tools.map(tool => tool.name)).toEqual(expect.arrayContaining([
        "zookeeper-git-update",
        "zookeeper-git-push",
        "zookeeper-git-checkout",
        "zookeeper-git-create-branch",
        "zookeeper-git-list-branches"
      ]));

      const result = await client.callTool({
        name: "zookeeper-send-file",
        arguments: { path: "reports/result.txt", comment: "Done" }
      });
      expect(result.isError).not.toBe(true);
      expect(sendTelegramFile).toHaveBeenCalledWith(agentId, "reports/result.txt", "Done");
      await client.callTool({
        name: "zookeeper-git-checkout",
        arguments: { repository: "service", branch: "feature/fix" }
      });
      expect(gitRepositoryAction).toHaveBeenCalledWith(agentId, "checkout", "service", "feature/fix");
      await client.callTool({
        name: "zookeeper-git-create-branch",
        arguments: { repository: "service", base: "main", branch: "feature/login" }
      });
      expect(gitRepositoryAction).toHaveBeenCalledWith(agentId, "create_branch", "service", "feature/login", "main");
      await client.callTool({
        name: "zookeeper-git-list-branches",
        arguments: { repository: "service" }
      });
      expect(gitRepositoryAction).toHaveBeenCalledWith(agentId, "branches", "service", undefined);
    } finally {
      await client.close();
    }
  });

  it("rejects unknown agent IDs before serving MCP requests", async () => {
    const registry = { get: vi.fn().mockReturnValue(undefined) };
    app = Fastify();
    registerAgentMcpServer(app, { sendTelegramFile: vi.fn() } as never, registry as never);
    const response = await app.inject({
      method: "POST",
      url: "/mcp",
      headers: { authorization: "Bearer 550e8400-e29b-41d4-a716-446655440001" },
      payload: { jsonrpc: "2.0", id: 1, method: "initialize", params: {} }
    });

    expect(response.statusCode).toBe(401);
  });

  it("only exposes Git tools enabled by the identity", async () => {
    const registry = { get: vi.fn(() => ({ id: agentId })) };
    app = Fastify();
    registerAgentMcpServer(app, {
      toolCapabilities: vi.fn().mockResolvedValue({
        files: false,
        git: { update: true, push: false, checkout: false }
      })
    } as never, registry as never);
    const address = await app.listen({ host: "127.0.0.1", port: 0 });
    const transport = new StreamableHTTPClientTransport(new URL(`${address}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${agentId}` } }
    });
    const client = new Client({ name: "test-client", version: "1.0.0" });
    try {
      await client.connect(transport);
      const tools = await client.listTools();
      expect(tools.tools.map(tool => tool.name)).toEqual(["zookeeper-git-update"]);
    } finally {
      await client.close();
    }
  });
});
