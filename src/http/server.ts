import Fastify from "fastify";
import fastifyStatic from "@fastify/static";
import path from "node:path";
import { z } from "zod";
import { config } from "../config.js";
import { logger } from "../logger.js";
import type { IdentityCatalog } from "../identity/catalog.js";
import { IdentityCatalogWriter } from "../identity/catalog-writer.js";
import { IdentityCatalogEditor } from "../identity/catalog-editor.js";
import { IdentityEnvironmentSecrets } from "../identity/environment-secrets.js";
import type { AgentManager } from "../agents/manager.js";
import type { AgentRegistry } from "../agents/registry.js";
import { registerAgentMcpServer } from "../mcp/server.js";

const frontendRoot = path.resolve(process.cwd(), "frontend", "dist");

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function withEnvironment(body: unknown, environment: Record<string, string>): Record<string, unknown> {
  if (!isRecord(body)) throw new Error("Identity body must be an object");
  return { ...body, environment };
}

export function buildHttpServer(
  catalog: IdentityCatalog,
  manager: AgentManager,
  registry: AgentRegistry,
  environmentSecrets: IdentityEnvironmentSecrets
) {
  const app = Fastify({ logger: false, bodyLimit: 1024 * 1024 });
  const writer = new IdentityCatalogWriter();
  const editor = new IdentityCatalogEditor(catalog, environmentSecrets);
  const persistIdentity = async (
    body: unknown,
    write: (payload: Record<string, unknown>) => Promise<void>
  ): Promise<void> => {
    if (!isRecord(body)) throw new Error("Identity body must be an object");
    const prepared = environmentSecrets.prepare(body.environment);
    try {
      await write(withEnvironment(body, prepared.environment));
    } catch (error) {
      try { environmentSecrets.rollback(prepared.createdSecretIds); }
      catch (cleanupError) { logger.error({ error: cleanupError }, "Could not roll back new identity secrets"); }
      throw error;
    }
  };

  app.addHook("onRequest", async (request, reply) => {
    const pathname = request.url.split("?")[0];
    // The login shell and its bundled assets must load before the user can enter a token.
    if ((pathname && (pathname === "/api/health" || pathname === "/mcp" || pathname === "/" || pathname === "/index.html" || pathname.startsWith("/assets/"))) || !config.ADMIN_PASSWORD) return;
    const authorization = request.headers.authorization ?? "";
    if (authorization !== `Bearer ${config.ADMIN_PASSWORD}`) {
      return reply.code(401).send({ error: "Unauthorized" });
    }
  });

  app.get("/api/health", async () => ({ status: "ok", timestamp: new Date().toISOString() }));
  registerAgentMcpServer(app, manager, registry);

  // Same-origin static UI; all API calls remain protected by the Bearer hook above.
  app.register(fastifyStatic, {
    root: frontendRoot,
    prefix: "/",
    index: ["index.html"],
    decorateReply: false
  });

  app.get("/api/identities", async () => catalog.list());
  app.get("/api/identities/:id", async (request, reply) => {
    try {
      const { id } = request.params as { id: string };
      return await editor.get(id);
    } catch (error) { return reply.code(404).send({ error: String(error) }); }
  });
  app.post("/api/identities", async (request, reply) => {
    try {
      await persistIdentity(request.body, payload => writer.create(payload));
      const id = isRecord(request.body) && typeof request.body.id === "string" ? request.body.id : undefined;
      return reply.code(201).send({ success: true, id });
    } catch (error) { return reply.code(400).send({ error: String(error) }); }
  });
  app.put("/api/identities/:id", async (request, reply) => {
    try {
      const { id } = request.params as { id: string };
      const current = await catalog.resolve(id);
      await persistIdentity(request.body, payload => writer.update(id, payload, current.fingerprint));
      return { success: true, id };
    } catch (error) {
      const message = String(error);
      return reply.code(message.includes("modified by another operation") ? 409 : 400).send({ error: message });
    }
  });
  app.delete("/api/identities/:id", async (request, reply) => {
    try {
      const { id } = request.params as { id: string };
      await catalog.resolve(id);
      await writer.delete(id);
      return { success: true, id };
    } catch (error) { return reply.code(400).send({ error: String(error) }); }
  });

  app.post("/api/identities/:id/validate", async (request, reply) => {
    try {
      const { id } = request.params as { id: string };
      const identity = await catalog.resolve(id);
      environmentSecrets.resolve(identity.manifest.environment ?? {});
      return { valid: true, id, version: identity.manifest.version, fingerprint: identity.fingerprint };
    } catch (error) { return reply.code(400).send({ valid: false, error: String(error) }); }
  });

  app.get("/api/agents", async () => registry.list());
  app.get("/api/agents/events", (request, reply) => {
    reply.hijack();
    const response = reply.raw;
    response.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no"
    });

    const sendAgents = () => {
      if (!response.destroyed) response.write(`event: agents\ndata: ${JSON.stringify(registry.list())}\n\n`);
    };
    const unsubscribe = registry.onChange(sendAgents);
    const heartbeat = setInterval(() => {
      if (!response.destroyed) response.write(": keep-alive\n\n");
    }, 15_000);
    const cleanup = () => {
      clearInterval(heartbeat);
      unsubscribe();
    };
    response.on("close", cleanup);
    sendAgents();
  });
  app.get("/api/agents/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const instance = manager.get(id);
    return instance ?? reply.code(404).send({ error: "Agent not found" });
  });
  app.post("/api/agents", async (request, reply) => {
    const schema = z.object({ identityId: z.string(), displayName: z.string().min(1).max(60) });
    const parsed = schema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.message });
    try { return reply.code(201).send(await manager.create(parsed.data.identityId, parsed.data.displayName)); }
    catch (error) { return reply.code(500).send({ error: String(error) }); }
  });
  app.post("/api/agents/:id/message", async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = z.object({ text: z.string().min(1).max(20_000) }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.message });
    try { return { text: await manager.sendMessage(id, parsed.data.text) }; }
    catch (error) { return reply.code(500).send({ error: String(error) }); }
  });
  for (const action of ["start", "stop", "restart"] as const) {
    app.post(`/api/agents/:id/${action}`, async (request, reply) => {
      const { id } = request.params as { id: string };
      try {
        await manager[action](id);
        return { success: true, agent: manager.get(id) };
      } catch (error) { return reply.code(500).send({ error: String(error) }); }
    });
  }
  app.delete("/api/agents/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    try { await manager.destroy(id); return { success: true }; }
    catch (error) { return reply.code(500).send({ error: String(error) }); }
  });
  return app;
}
