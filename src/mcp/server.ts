import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { FastifyInstance } from "fastify";
import { z } from "zod/v3";
import { logger } from "../logger.js";
import type { AgentManager } from "../agents/manager.js";
import type { AgentRegistry } from "../agents/registry.js";

const agentIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function registerAgentMcpServer(
  app: FastifyInstance,
  manager: AgentManager,
  registry: AgentRegistry
): void {
  app.post("/mcp", async (request, reply) => {
    const authorization = request.headers.authorization ?? "";
    const token = /^Bearer (.+)$/.exec(authorization)?.[1];
    if (!token || !agentIdPattern.test(token) || !registry.get(token)) {
      return reply.code(401).send({ error: "Unauthorized" });
    }

    const server = new McpServer({ name: "opencode-zookeeper", version: "0.1.0" });
    server.registerTool("zookeeper-send-file", {
      title: "Send file to Slack",
      description: "Upload a file from this agent's /workspace directory to its own Slack channel.",
      inputSchema: {
        path: z.string().min(1).max(1024)
          .describe("File path relative to /workspace, or an absolute path inside /workspace."),
        comment: z.string().max(3000).optional()
          .describe("Optional message to include with the file.")
      }
    }, async ({ path, comment }) => {
      try {
        await manager.sendSlackFile(token, path, comment);
        return { content: [{ type: "text", text: `Uploaded ${path} to this agent's Slack channel.` }] };
      } catch (error) {
        logger.error({ error, agentId: token, path }, "MCP Slack file upload failed");
        return {
          isError: true,
          content: [{ type: "text", text: error instanceof Error ? error.message : "Slack file upload failed" }]
        };
      }
    });

    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true
    });
    try {
      await server.connect(transport);
      reply.hijack();
      await transport.handleRequest(request.raw, reply.raw, request.body);
    } catch (error) {
      logger.error({ error, agentId: token }, "MCP request failed");
      if (!reply.raw.headersSent) {
        reply.raw.writeHead(500, { "content-type": "application/json" });
        reply.raw.end(JSON.stringify({ error: "MCP request failed" }));
      } else {
        reply.raw.destroy();
      }
    } finally {
      await server.close();
    }
  });
}
