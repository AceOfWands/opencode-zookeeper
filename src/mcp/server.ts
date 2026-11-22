import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { FastifyInstance } from "fastify";
import { z } from "zod/v3";
import { logger } from "../logger.js";
import type { AgentManager, GitRepositoryAction } from "../agents/manager.js";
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

    const capabilities = await manager.toolCapabilities(token);
    const server = new McpServer({ name: "opencode-zookeeper", version: "0.1.0" });
    if (capabilities.files) {
      server.registerTool("zookeeper-send-file", {
        title: "Send file to Telegram",
        description: "Upload a file from this agent's /workspace directory to its own Telegram topic.",
        inputSchema: {
          path: z.string().min(1).max(1024)
            .describe("File path relative to /workspace, or an absolute path inside /workspace."),
          comment: z.string().max(1024).optional()
            .describe("Optional message to include with the file.")
        }
      }, async ({ path, comment }) => {
        try {
          await manager.sendTelegramFile(token, path, comment);
          return { content: [{ type: "text", text: `Uploaded ${path} to this agent's Telegram topic.` }] };
        } catch (error) {
          logger.error({ err: error, agentId: token, path }, "MCP Telegram file upload failed");
          return {
            isError: true,
            content: [{ type: "text", text: error instanceof Error ? error.message : "Telegram file upload failed" }]
          };
        }
      });
    }
    const registerGitTool = (
      action: GitRepositoryAction,
      title: string,
      description: string,
      inputSchema: { repository: z.ZodString; branch?: z.ZodString },
      toolName?: string
    ) => {
      server.registerTool(toolName ?? `zookeeper-git-${action}`, {
        title,
        description,
        inputSchema
      }, async ({ repository, branch }) => {
        try {
          const result = await manager.gitRepositoryAction(token, action, repository, branch);
          return { content: [{ type: "text", text: result }] };
        } catch (error) {
          logger.error({ err: error, agentId: token, action, repository }, "MCP Git repository operation failed");
          return {
            isError: true,
            content: [{ type: "text", text: error instanceof Error ? error.message : `Git ${action} failed` }]
          };
        }
      });
    };
    if (capabilities.git.update) {
      registerGitTool("update", "Update repository", "Fast-forward-only update of a configured repository from its upstream.", {
        repository: z.string().min(1).max(512).describe("Exact configured repository destination inside /workspace.")
      });
    }
    if (capabilities.git.push) {
      registerGitTool("push", "Push repository", "Push the current branch of a configured repository to its upstream.", {
        repository: z.string().min(1).max(512).describe("Exact configured repository destination inside /workspace.")
      });
    }
    if (capabilities.git.checkout) {
      registerGitTool("checkout", "Checkout branch", "Switch a configured repository to a local branch or fetch and create a branch from origin.", {
        repository: z.string().min(1).max(512).describe("Exact configured repository destination inside /workspace."),
        branch: z.string().min(1).max(255).describe("Local or remote branch name.")
      });
    }
    if (capabilities.git.create_branch) {
      server.registerTool("zookeeper-git-create-branch", {
        title: "Create Git branch",
        description: "Create a new local branch starting from an existing local or remote branch.",
        inputSchema: {
          repository: z.string().min(1).max(512).describe("Exact configured repository destination inside /workspace."),
          base: z.string().min(1).max(255).describe("Existing local or remote base branch name."),
          branch: z.string().min(1).max(255).describe("Name of the new local branch.")
        }
      }, async ({ repository, base, branch }) => {
        try {
          const result = await manager.gitRepositoryAction(token, "create_branch", repository, branch, base);
          return { content: [{ type: "text", text: result }] };
        } catch (error) {
          logger.error({ err: error, agentId: token, action: "create_branch", repository }, "MCP Git branch creation failed");
          return {
            isError: true,
            content: [{ type: "text", text: error instanceof Error ? error.message : "Git branch creation failed" }]
          };
        }
      });
    }
    if (capabilities.git.branches) {
      registerGitTool("branches", "List remote branches", "List branch names available on the configured origin remote.", {
        repository: z.string().min(1).max(512).describe("Exact configured repository destination inside /workspace.")
      }, "zookeeper-git-list-branches");
    }

    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true
    });
    try {
      await server.connect(transport);
      reply.hijack();
      await transport.handleRequest(request.raw, reply.raw, request.body);
    } catch (error) {
      logger.error({ err: error, agentId: token }, "MCP request failed");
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
