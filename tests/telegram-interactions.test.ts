import { afterEach, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const originalDatabasePath = process.env.DATABASE_PATH;
const originalToken = process.env.TELEGRAM_BOT_TOKEN;
const originalOwner = process.env.TELEGRAM_OWNER_USER_ID;
let root: string | undefined;
let closeDatabase: (() => void) | undefined;
let stopWatcher: (() => void) | undefined;

afterEach(async () => {
  stopWatcher?.();
  await new Promise(resolve => setImmediate(resolve));
  closeDatabase?.();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.resetModules();
  if (originalDatabasePath === undefined) delete process.env.DATABASE_PATH;
  else process.env.DATABASE_PATH = originalDatabasePath;
  if (originalToken === undefined) delete process.env.TELEGRAM_BOT_TOKEN;
  else process.env.TELEGRAM_BOT_TOKEN = originalToken;
  if (originalOwner === undefined) delete process.env.TELEGRAM_OWNER_USER_ID;
  else process.env.TELEGRAM_OWNER_USER_ID = originalOwner;
  if (root) await rm(root, { recursive: true, force: true });
  root = undefined;
  closeDatabase = undefined;
  stopWatcher = undefined;
});

it("persists and resolves Telegram question and permission replies against the agent session", async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "telegram-interactions-"));
  process.env.DATABASE_PATH = path.join(root, "db.sqlite");
  process.env.TELEGRAM_BOT_TOKEN = "test-token";
  process.env.TELEGRAM_OWNER_USER_ID = "123";
  vi.resetModules();
  const [{ config }, { closeDatabase: close }, { AgentRegistry }, { AgentInteractionService }, { AgentActivityCoordinator }] =
    await Promise.all([
      import("../src/config.js"), import("../src/db.js"), import("../src/agents/registry.js"),
      import("../src/agents/interactions.js"), import("../src/agents/activity.js")
    ]);
  closeDatabase = close;
  config.instanceRoot = root;
  const registry = new AgentRegistry();
  registry.registerIdentity({ id: "identity", version: "1", name: "Identity", root, fingerprint: "test" });
  registry.create({
    id: "agent", identityId: "identity", identityVersion: "1", displayName: "Agent",
    containerName: "container", workspacePath: root, statePath: root, topicId: "77"
  });
  registry.update("agent", { status: "running", containerId: "container", opencodeUrl: "http://opencode" });
  await mkdir(path.join(root, "agent"), { recursive: true });
  await writeFile(path.join(root, "agent", "instance-state.json"), JSON.stringify({
    identityFingerprint: "test", sessionId: "session"
  }));
  const telegram = {
    postQuestion: vi.fn().mockResolvedValue("501"),
    postPermission: vi.fn().mockResolvedValue("502")
  };
  const service = new AgentInteractionService(registry, telegram as never, new AgentActivityCoordinator(), vi.fn());
  const observedQuestion = vi.fn();
  const unsubscribe = service.subscribeOpenCodeEvent("agent", "question.asked", observedQuestion);
  const draft = {
    sessionId: "session", onText: vi.fn(), resolve: vi.fn(), reject: vi.fn(), text: "",
    textParts: new Map(), reasoningParts: new Map(), activeReasoningPartId: undefined,
    partTypes: new Map(), pendingDeltas: new Map(), assistantMessageIds: new Set(),
    waitingForInteractions: new Set<string>(), pendingSessionIdle: false,
    client: undefined as never
  };
  (service as unknown as { draftListeners: Map<string, typeof draft> }).draftListeners.set("agent", draft);
  const fetchMock = vi.fn().mockImplementation(async () => new Response("true", { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
  const client = {
    messages: vi.fn().mockResolvedValue([{ info: { role: "assistant" }, parts: [{ type: "text", text: "Final" }] }]),
    async *events(signal: AbortSignal) {
      yield { type: "question.asked", properties: {
        id: "question", sessionID: "session", questions: [{ question: "Continue?", options: [{ label: "Yes" }] }]
      } };
      yield { type: "permission.asked", properties: {
        id: "permission", sessionID: "session", permission: "write", patterns: ["file"], always: ["file"], metadata: {}
      } };
      yield { type: "message.updated", properties: { info: { role: "assistant", id: "assistant" } } };
      yield { type: "message.part.updated", properties: {
        part: { sessionID: "session", id: "part", messageID: "assistant", type: "text", text: "Draft" }
      } };
      yield { type: "session.idle", properties: { sessionID: "other-session" } };
      yield { type: "session.idle", properties: { sessionID: "session" } };
      await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
    }
  };
  draft.client = client as never;
  service.startOpenCodeEventWatcher("agent", client as never, "session");
  stopWatcher = () => service.stopOpenCodeEventWatcher("agent");
  await vi.waitFor(() => expect(service.getPendingPermission("77", "502")).toBeDefined());

  const question = service.getPendingQuestion("77", "501");
  const permission = service.getPendingPermission("77", "502");
  expect(question).toBeDefined();
  expect(permission).toBeDefined();
  expect(draft.onText).toHaveBeenCalledWith("Draft");
  expect(draft.resolve).not.toHaveBeenCalled();
  expect(client.messages).not.toHaveBeenCalled();
  expect(observedQuestion).toHaveBeenCalledOnce();
  expect(observedQuestion).toHaveBeenCalledWith(expect.objectContaining({ type: "question.asked" }));
  unsubscribe();
  expect(service.getPendingQuestion("78", "501")).toBeUndefined();
  await expect(service.replyToQuestion(question!, "456", "1")).rejects.toThrow("Telegram owner");
  await service.replyToQuestion(question!, "123", "1");
  await service.replyToPermission(permission!, "123", "always");
  expect(service.getPendingQuestion("77", "501")).toBeUndefined();
  expect(service.getPendingPermission("77", "502")).toBeUndefined();
  await (service as unknown as {
    handleDraftEvent(id: string, sessionId: string, client: never, event: {
      type: string; properties: Record<string, unknown>;
    }): Promise<void>;
  }).handleDraftEvent("agent", "session", client as never, {
    type: "session.idle",
    properties: { sessionID: "session" }
  });
  expect(draft.resolve).toHaveBeenCalledWith("Final");
  expect(client.messages).toHaveBeenCalled();
  expect(fetchMock).toHaveBeenCalledWith(
    "http://opencode/question/question/reply", expect.objectContaining({ body: JSON.stringify({ answers: [["Yes"]] }) })
  );
  expect(fetchMock).toHaveBeenCalledWith(
    "http://opencode/session/session/permissions/permission", expect.objectContaining({ body: JSON.stringify({ response: "always" }) })
  );
});

it.each(["session.error", "message.updated"])(
  "ends a draft on an OpenCode provider authentication error from %s",
  async type => {
    root = await mkdtemp(path.join(os.tmpdir(), "opencode-auth-error-"));
    process.env.DATABASE_PATH = path.join(root, "db.sqlite");
    vi.resetModules();
    const [{ config }, { closeDatabase: close }, { AgentRegistry }, { AgentInteractionService },
      { AgentActivityCoordinator }, { OpenCodeClient }] = await Promise.all([
      import("../src/config.js"), import("../src/db.js"), import("../src/agents/registry.js"),
      import("../src/agents/interactions.js"), import("../src/agents/activity.js"), import("../src/opencode/client.js")
    ]);
    closeDatabase = close;
    config.instanceRoot = root;
    const registry = new AgentRegistry();
    registry.registerIdentity({ id: "identity", version: "1", name: "Identity", root, fingerprint: "test" });
    registry.create({
      id: "agent", identityId: "identity", identityVersion: "1", displayName: "Agent",
      containerName: "container", workspacePath: root, statePath: root, topicId: "77"
    });
    registry.update("agent", { status: "running", containerId: "container", opencodeUrl: "http://opencode" });
    await mkdir(path.join(root, "agent"), { recursive: true });
    await writeFile(path.join(root, "agent", "instance-state.json"), JSON.stringify({
      identityFingerprint: "test", sessionId: "session"
    }));
    const activity = new AgentActivityCoordinator();
    const service = new AgentInteractionService(registry, {} as never, activity, vi.fn());
    const authError = { name: "ProviderAuthError", data: { providerID: "github-copilot", message: "private details" } };
    const event = (sessionID: string) => type === "session.error"
      ? { type, properties: { sessionID, error: authError } }
      : { type, properties: { info: { sessionID, role: "assistant", id: "assistant", error: authError } } };
    let publish!: () => void;
    const gate = new Promise<void>(resolve => { publish = resolve; });
    let publishMatching!: () => void;
    const matchingGate = new Promise<void>(resolve => { publishMatching = resolve; });
    let releasePrompt!: () => void;
    const prompt = vi.spyOn(OpenCodeClient.prototype, "promptAsync").mockImplementation(() =>
      new Promise<void>(resolve => { releasePrompt = resolve; }));
    const client = {
      async *events(signal: AbortSignal) {
        await gate;
        yield event("other-session");
        await matchingGate;
        yield event("session");
        if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
      }
    };
    const observed = vi.fn();
    service.subscribeOpenCodeEvent("agent", type, observed);
    service.startOpenCodeEventWatcher("agent", client as never, "session");
    stopWatcher = () => service.stopOpenCodeEventWatcher("agent");
    const result = service.sendMessage("agent", "Hello", { onText: vi.fn() });
    const rejected = expect(result).rejects.toThrow(
      "OpenCode could not authenticate the 'github-copilot' provider. Authorize it with /agent_oauth authorize github-copilot"
    );
    await vi.waitFor(() => expect(prompt).toHaveBeenCalledOnce());
    expect(activity.isProcessing("agent")).toBe(true);
    publish();
    await vi.waitFor(() => expect(observed).toHaveBeenCalledOnce());
    expect(activity.isProcessing("agent")).toBe(true);
    publishMatching();
    await rejected;
    expect(activity.isProcessing("agent")).toBe(false);
    releasePrompt();
  }
);

it("reports an OpenCode error returned by a synchronous prompt", async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "opencode-sync-error-"));
  process.env.DATABASE_PATH = path.join(root, "db.sqlite");
  vi.resetModules();
  const [{ config }, { closeDatabase: close }, { AgentRegistry }, { AgentInteractionService },
    { AgentActivityCoordinator }, { OpenCodeClient }] = await Promise.all([
    import("../src/config.js"), import("../src/db.js"), import("../src/agents/registry.js"),
    import("../src/agents/interactions.js"), import("../src/agents/activity.js"), import("../src/opencode/client.js")
  ]);
  closeDatabase = close;
  config.instanceRoot = root;
  const registry = new AgentRegistry();
  registry.registerIdentity({ id: "identity", version: "1", name: "Identity", root, fingerprint: "test" });
  registry.create({
    id: "agent", identityId: "identity", identityVersion: "1", displayName: "Agent",
    containerName: "container", workspacePath: root, statePath: root
  });
  registry.update("agent", { status: "running", containerId: "container", opencodeUrl: "http://opencode" });
  await mkdir(path.join(root, "agent"), { recursive: true });
  await writeFile(path.join(root, "agent", "instance-state.json"), JSON.stringify({
    identityFingerprint: "test", sessionId: "session"
  }));
  vi.spyOn(OpenCodeClient.prototype, "prompt").mockResolvedValue({
    info: { role: "assistant", error: { name: "ProviderAuthError", data: { providerID: "github-copilot" } } }
  });
  const activity = new AgentActivityCoordinator();
  const service = new AgentInteractionService(registry, {} as never, activity, vi.fn());
  await expect(service.sendMessage("agent", "Hello")).rejects.toThrow("/agent_oauth authorize github-copilot");
  expect(activity.isProcessing("agent")).toBe(false);
});

it("reports an assistant error found when the session becomes idle", async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "opencode-idle-error-"));
  process.env.DATABASE_PATH = path.join(root, "db.sqlite");
  vi.resetModules();
  const [{ closeDatabase: close }, { AgentInteractionService }, { AgentActivityCoordinator }] = await Promise.all([
    import("../src/db.js"), import("../src/agents/interactions.js"), import("../src/agents/activity.js")
  ]);
  closeDatabase = close;
  const service = new AgentInteractionService(
    { get: () => undefined } as never, {} as never, new AgentActivityCoordinator(), vi.fn()
  );
  const draft = {
    sessionId: "session", onText: vi.fn(), resolve: vi.fn(), reject: vi.fn(), text: "",
    textParts: new Map(), reasoningParts: new Map(), activeReasoningPartId: undefined,
    partTypes: new Map(), pendingDeltas: new Map(), assistantMessageIds: new Set<string>(),
    waitingForInteractions: new Set<string>(), pendingSessionIdle: false,
    client: undefined as never
  };
  (service as unknown as { draftListeners: Map<string, typeof draft> }).draftListeners.set("agent", draft);
  const client = {
    messages: vi.fn().mockResolvedValue([
      { info: { role: "assistant", id: "old" }, parts: [{ type: "text", text: "Old response" }] },
      { info: { role: "assistant", id: "current", error: { name: "APIError" } } }
    ]),
    async *events(signal: AbortSignal) {
      yield { type: "message.updated", properties: { info: { sessionID: "session", role: "assistant", id: "current" } } };
      yield { type: "session.idle", properties: { sessionID: "session" } };
      if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
    }
  };
  draft.client = client as never;
  service.startOpenCodeEventWatcher("agent", client as never, "session");
  stopWatcher = () => service.stopOpenCodeEventWatcher("agent");
  await vi.waitFor(() => expect(draft.reject).toHaveBeenCalledOnce());
  expect(draft.reject).toHaveBeenCalledWith(expect.objectContaining({
    message: expect.stringContaining("OpenCode reported an error")
  }));
  expect(draft.resolve).not.toHaveBeenCalled();
});

it("dispatches events to the correct agent across watcher restarts and reconnects", async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "opencode-dispatch-"));
  process.env.DATABASE_PATH = path.join(root, "db.sqlite");
  vi.resetModules();
  const [{ closeDatabase: close }, { AgentInteractionService }, { AgentActivityCoordinator }] = await Promise.all([
    import("../src/db.js"), import("../src/agents/interactions.js"), import("../src/agents/activity.js")
  ]);
  closeDatabase = close;
  const service = new AgentInteractionService(
    { get: () => undefined } as never, {} as never, new AgentActivityCoordinator(), vi.fn()
  );
  const first = vi.fn();
  const second = vi.fn();
  const otherAgent = vi.fn();
  const unsubscribe = service.subscribeOpenCodeEvent("agent", "session.status", first);
  service.subscribeOpenCodeEvent("agent", "session.status", second);
  service.subscribeOpenCodeEvent("other", "session.status", otherAgent);
  const diff = vi.fn();
  service.subscribeOpenCodeEvent("agent", "session.diff", diff);
  const events = vi.fn(async function* (signal: AbortSignal) {
    yield { type: "session.status", properties: { sessionID: "session", status: { type: "busy" } } };
    yield { type: "session.diff", properties: { sessionID: "session", diff: [] } };
    if (events.mock.calls.length === 2) return;
    if (!signal.aborted) {
      await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
    }
  });
  const client = { events };
  stopWatcher = () => service.stopOpenCodeEventWatcher("agent");

  service.startOpenCodeEventWatcher("agent", client as never, "session");
  await vi.waitFor(() => expect(diff).toHaveBeenCalledTimes(1));
  expect(events).toHaveBeenCalledTimes(1);
  expect(first).toHaveBeenCalledTimes(1);
  expect(second).toHaveBeenCalledTimes(1);
  expect(otherAgent).not.toHaveBeenCalled();

  unsubscribe();
  service.startOpenCodeEventWatcher("agent", client as never, "new-session");
  await vi.waitFor(() => expect(diff).toHaveBeenCalledTimes(2));
  expect(events).toHaveBeenCalledTimes(2);
  expect(first).toHaveBeenCalledTimes(1);
  expect(second).toHaveBeenCalledTimes(2);
  await vi.waitFor(() => expect(diff).toHaveBeenCalledTimes(3), { timeout: 2500 });
  expect(events).toHaveBeenCalledTimes(3);
  expect(first).toHaveBeenCalledTimes(1);
  expect(second).toHaveBeenCalledTimes(3);
});

it("keeps the stream running when a subscriber fails", async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "opencode-dispatch-error-"));
  process.env.DATABASE_PATH = path.join(root, "db.sqlite");
  vi.resetModules();
  const [{ closeDatabase: close }, { AgentInteractionService }, { AgentActivityCoordinator }] = await Promise.all([
    import("../src/db.js"), import("../src/agents/interactions.js"), import("../src/agents/activity.js")
  ]);
  closeDatabase = close;
  const service = new AgentInteractionService(
    { get: () => undefined } as never, {} as never, new AgentActivityCoordinator(), vi.fn()
  );
  const received = vi.fn();
  const subsequent = vi.fn();
  service.subscribeOpenCodeEvent("agent", "todo.updated", () => { throw new Error("subscriber failure"); });
  service.subscribeOpenCodeEvent("agent", "todo.updated", received);
  service.subscribeOpenCodeEvent("agent", "session.compacted", subsequent);
  const events = vi.fn(async function* (signal: AbortSignal) {
    yield { type: "todo.updated", properties: { sessionID: "session", todos: [] } };
    yield { type: "session.compacted", properties: { sessionID: "session" } };
    if (!signal.aborted) {
      await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
    }
  });
  service.startOpenCodeEventWatcher("agent", { events } as never, "session");
  stopWatcher = () => service.stopOpenCodeEventWatcher("agent");
  await vi.waitFor(() => expect(subsequent).toHaveBeenCalledOnce());
  expect(received).toHaveBeenCalledOnce();
  expect(events).toHaveBeenCalledOnce();
});

it("creates and persists a new selected session", async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "telegram-new-session-"));
  process.env.DATABASE_PATH = path.join(root, "db.sqlite");
  process.env.TELEGRAM_BOT_TOKEN = "test-token";
  process.env.TELEGRAM_OWNER_USER_ID = "123";
  vi.resetModules();
  const [{ config }, { closeDatabase: close }, { AgentRegistry }, { AgentInteractionService }, { AgentActivityCoordinator }] =
    await Promise.all([
      import("../src/config.js"), import("../src/db.js"), import("../src/agents/registry.js"),
      import("../src/agents/interactions.js"), import("../src/agents/activity.js")
    ]);
  closeDatabase = close;
  config.instanceRoot = root;
  const registry = new AgentRegistry();
  registry.registerIdentity({ id: "identity", version: "1", name: "Identity", root, fingerprint: "test" });
  registry.create({
    id: "agent", identityId: "identity", identityVersion: "1", displayName: "Agent",
    containerName: "container", workspacePath: root, statePath: root, topicId: "77"
  });
  registry.update("agent", { status: "running", containerId: "container", opencodeUrl: "http://opencode" });
  await mkdir(path.join(root, "agent"), { recursive: true });
  await writeFile(path.join(root, "agent", "instance-state.json"), JSON.stringify({
    identityFingerprint: "test", sessionId: "old-session"
  }));
  const fetchMock = vi.fn(async (_input: unknown, init?: RequestInit) => {
    if (String(_input).endsWith("/info")) return new Response("Not found", { status: 404 });
    if (String(init?.method) === "POST" && String(_input).endsWith("/session")) {
      return new Response(JSON.stringify({ id: "new-session", title: "Agent - agent" }), { status: 200 });
    }
    return new Response("{}", { status: 200 });
  });
  vi.stubGlobal("fetch", fetchMock);
  const service = new AgentInteractionService(registry, {} as never, new AgentActivityCoordinator(), vi.fn());

  const session = await service.createNewSession("agent");
  const state = JSON.parse(await readFile(path.join(root, "agent", "instance-state.json"), "utf8")) as { sessionId?: string };

  expect(session.id).toBe("new-session");
  expect(state.sessionId).toBe("new-session");
  expect(fetchMock).toHaveBeenCalledWith("http://opencode/session", expect.objectContaining({ method: "POST" }));
});

it("replaces the active session before deletion and leaves other selections unchanged", async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "telegram-delete-session-"));
  const [{ config }, { AgentInteractionService }, { AgentActivityCoordinator }] = await Promise.all([
    import("../src/config.js"), import("../src/agents/interactions.js"), import("../src/agents/activity.js")
  ]);
  config.instanceRoot = root;
  const statePath = path.join(root, "agent", "instance-state.json");
  await mkdir(path.dirname(statePath), { recursive: true });
  await writeFile(statePath, JSON.stringify({
    identityFingerprint: "test", sessionId: "active",
    legacySessionModels: [{ sessionId: "active", model: { providerID: "p", modelID: "m" } }]
  }));
  const registry = {
    get: () => ({ status: "running", containerId: "container", opencodeUrl: "http://opencode", displayName: "Agent" }),
    getOpenCodePassword: () => "password"
  };
  const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/info")) return new Response("Not found", { status: 404 });
    if (init?.method === "POST" && url.endsWith("/session")) return new Response(JSON.stringify({ id: "replacement" }));
    if (init?.method === "DELETE") {
      const state = JSON.parse(await readFile(statePath, "utf8")) as { sessionId: string };
      expect(state.sessionId).toBe("replacement");
      return new Response("true");
    }
    throw new Error(`Unexpected request: ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  const service = new AgentInteractionService(registry as never, {} as never, new AgentActivityCoordinator(), async () => undefined);
  const watch = vi.spyOn(service, "startOpenCodeEventWatcher").mockImplementation(() => undefined);

  await expect(service.deleteSession("agent", "active")).resolves.toEqual({ id: "replacement" });
  expect(watch).toHaveBeenCalledWith("agent", expect.anything(), "replacement");
  const state = JSON.parse(await readFile(statePath, "utf8"));
  expect(state.sessionId).toBe("replacement");
  expect(state.legacySessionModels).toEqual([]);
  await expect(service.deleteSession("agent", "other")).resolves.toBeUndefined();
  expect(watch).toHaveBeenCalledTimes(1);
  expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
});

it("does not delete the active session if creating its replacement fails", async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "telegram-delete-failure-"));
  const [{ config }, { AgentInteractionService }, { AgentActivityCoordinator }] = await Promise.all([
    import("../src/config.js"), import("../src/agents/interactions.js"), import("../src/agents/activity.js")
  ]);
  config.instanceRoot = root;
  const statePath = path.join(root, "agent", "instance-state.json");
  await mkdir(path.dirname(statePath), { recursive: true });
  await writeFile(statePath, JSON.stringify({ identityFingerprint: "test", sessionId: "active" }));
  const registry = {
    get: () => ({ status: "running", containerId: "container", opencodeUrl: "http://opencode", displayName: "Agent" }),
    getOpenCodePassword: () => "password"
  };
  const fetchMock = vi.fn(async (input: unknown) => String(input).endsWith("/info")
    ? new Response("Not found", { status: 404 }) : new Response("error", { status: 500 }));
  vi.stubGlobal("fetch", fetchMock);
  const service = new AgentInteractionService(registry as never, {} as never, new AgentActivityCoordinator(), async () => undefined);
  await expect(service.deleteSession("agent", "active")).rejects.toThrow();
  expect(JSON.parse(await readFile(statePath, "utf8")).sessionId).toBe("active");
  expect(fetchMock.mock.calls.some(([, init]) => (init as RequestInit | undefined)?.method === "DELETE")).toBe(false);
});

it("lists and searches legacy OpenCode sessions", async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "telegram-legacy-sessions-"));
  const [{ config }, { AgentInteractionService }, { AgentActivityCoordinator }] = await Promise.all([
    import("../src/config.js"), import("../src/agents/interactions.js"), import("../src/agents/activity.js")
  ]);
  config.instanceRoot = root;
  const registry = {
    get: () => ({ status: "running", containerId: "container", opencodeUrl: "http://opencode" }),
    getOpenCodePassword: () => "password"
  };
  const sessions = [
    { id: "older", title: "Auth research", time: { created: 100 } },
    { id: "newer", title: "Auth design", time: { created: 200 } },
    { id: "other", title: "Other", time: { created: 300 } }
  ];
  vi.stubGlobal("fetch", vi.fn(async (input: unknown) => {
    if (String(input).endsWith("/info")) return new Response("Not found", { status: 404 });
    return new Response(JSON.stringify(sessions), { status: 200 });
  }));
  const service = new AgentInteractionService(
    registry as never, {} as never, new AgentActivityCoordinator(), async () => undefined
  );

  const all = await service.listSessions("agent");
  expect(all.data?.map(session => session.id)).toEqual(["other", "newer", "older"]);
  const filtered = await service.listSessions("agent", 100, undefined, "auth");
  expect(filtered.data?.map(session => session.id)).toEqual(["newer", "older"]);
});

it("handles legacy session details with no model without failing", async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "telegram-legacy-model-"));
  const [{ config }, { AgentInteractionService }, { AgentActivityCoordinator }] = await Promise.all([
    import("../src/config.js"), import("../src/agents/interactions.js"), import("../src/agents/activity.js")
  ]);
  config.instanceRoot = root;
  const registry = {
    get: () => ({ status: "running", containerId: "container", opencodeUrl: "http://opencode" }),
    getOpenCodePassword: () => "password"
  };
  await mkdir(path.join(root, "agent"), { recursive: true });
  await writeFile(path.join(root, "agent", "instance-state.json"), JSON.stringify({
    identityFingerprint: "test", sessionId: "session"
  }));
  vi.stubGlobal("fetch", vi.fn(async (input: unknown) => {
    if (String(input).endsWith("/info")) return new Response("Not found", { status: 404 });
    return new Response(JSON.stringify({ id: "session", title: "Legacy session" }), { status: 200 });
  }));
  const service = new AgentInteractionService(
    registry as never, {} as never, new AgentActivityCoordinator(), async () => undefined
  );

  await expect(service.getCurrentModel("agent")).resolves.toBeUndefined();
});

it.each(["v1", "v2"] as const)("compacts the selected session with the %s API", async version => {
  root = await mkdtemp(path.join(os.tmpdir(), "telegram-compact-"));
  const [{ config }, { AgentInteractionService }, { AgentActivityCoordinator }] = await Promise.all([
    import("../src/config.js"), import("../src/agents/interactions.js"), import("../src/agents/activity.js")
  ]);
  config.instanceRoot = root;
  const registry = {
    get: () => ({ status: "running", containerId: "container", opencodeUrl: "http://opencode" }),
    getOpenCodePassword: () => "password"
  };
  await mkdir(path.join(root, "agent"), { recursive: true });
  await writeFile(path.join(root, "agent", "instance-state.json"), JSON.stringify({
    identityFingerprint: "test", sessionId: "selected-session"
  }));
  const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/api/info")) return new Response(version === "v2" ? "{}" : "Not found", { status: version === "v2" ? 200 : 404 });
    if (url.endsWith("/info")) return new Response("Not found", { status: 404 });
    if (url.endsWith("/message")) return new Response(JSON.stringify([
      { info: { role: "user", model: { providerID: "old", modelID: "old" } } },
      { info: { role: "user", model: { providerID: "provider", modelID: "model" } } }
    ]));
    if (init?.method === "POST") return new Response(version === "v2" ? '{"data":{}}' : "true");
    throw new Error(`Unexpected request: ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  const service = new AgentInteractionService(
    registry as never, {} as never, new AgentActivityCoordinator(), async () => undefined
  );
  await service.compactSession("agent");
  expect(fetchMock).toHaveBeenCalledWith(
    `http://opencode${version === "v2" ? "/api/session/selected-session/compact" : "/session/selected-session/summarize"}`,
    expect.objectContaining({ body: JSON.stringify(version === "v2" ? {} : { providerID: "provider", modelID: "model" }) })
  );
  if (version === "v1") {
    await writeFile(path.join(root, "agent", "instance-state.json"), JSON.stringify({
      identityFingerprint: "test", sessionId: "selected-session",
      legacySessionModels: [{ sessionId: "selected-session", model: { providerID: "chosen", modelID: "chosen-model" } }]
    }));
    fetchMock.mockClear();
    await service.compactSession("agent");
    expect(fetchMock).toHaveBeenCalledWith("http://opencode/session/selected-session/summarize", expect.objectContaining({
      body: JSON.stringify({ providerID: "chosen", modelID: "chosen-model" })
    }));
    expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith("/message"))).toBe(false);
    await writeFile(path.join(root, "agent", "instance-state.json"), JSON.stringify({
      identityFingerprint: "test", sessionId: "selected-session"
    }));
    fetchMock.mockImplementation(async (input: unknown) => {
      if (String(input).endsWith("/info")) return new Response("Not found", { status: 404 });
      if (String(input).endsWith("/message")) return new Response("[]");
      throw new Error(`Unexpected request: ${String(input)}`);
    });
    await expect(service.compactSession("agent")).rejects.toThrow("No model is available for this session");
  }
});

it("persists legacy model selections per session and sends them with prompts", async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "telegram-legacy-model-selection-"));
  const [{ config }, { AgentInteractionService }, { AgentActivityCoordinator }] = await Promise.all([
    import("../src/config.js"), import("../src/agents/interactions.js"), import("../src/agents/activity.js")
  ]);
  config.instanceRoot = root;
  const registry = {
    get: () => ({ status: "running", containerId: "container", opencodeUrl: "http://opencode" }),
    getOpenCodePassword: () => "password"
  };
  await mkdir(path.join(root, "agent"), { recursive: true });
  await writeFile(path.join(root, "agent", "instance-state.json"), JSON.stringify({
    identityFingerprint: "test", sessionId: "session-a"
  }));
  const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/info")) return new Response("Not found", { status: 404 });
    if (url.endsWith("/provider")) return new Response(JSON.stringify({
      all: [{ id: "provider", name: "Provider", models: { model: { id: "model", name: "Model" } } }],
      connected: ["provider"]
    }), { status: 200 });
    if (init?.method === "POST" && url.endsWith("/message")) {
      return new Response(JSON.stringify({ parts: [{ type: "text", text: "Done" }] }), { status: 200 });
    }
    if (url.endsWith("/session/session-a")) return new Response(JSON.stringify({ id: "session-a" }), { status: 200 });
    if (url.endsWith("/session/session-b")) return new Response(JSON.stringify({ id: "session-b" }), { status: 200 });
    throw new Error(`Unexpected request: ${url}`);
  });

  vi.stubGlobal("fetch", fetchMock);
  const service = new AgentInteractionService(
    registry as never, {} as never, new AgentActivityCoordinator(), async () => undefined
  );
  vi.spyOn(service, "startOpenCodeEventWatcher").mockImplementation(() => undefined);

  await service.setModel("agent", "provider", "model");
  await expect(service.getCurrentModel("agent")).resolves.toEqual({
    providerId: "provider", modelId: "model", modelName: "Model"
  });
  await expect(service.setModel("agent", "provider", "missing")).rejects.toThrow("not available");
  await expect(service.sendMessage("agent", "hello")).resolves.toBe("Done");
  expect(fetchMock).toHaveBeenCalledWith("http://opencode/session/session-a/message", expect.objectContaining({
    body: JSON.stringify({ model: { providerID: "provider", modelID: "model" }, parts: [{ type: "text", text: "hello" }] })
  }));

  await service.selectSession("agent", "session-b");
  await expect(service.getCurrentModel("agent")).resolves.toBeUndefined();
  await service.sendMessage("agent", "other");
  expect(fetchMock).toHaveBeenCalledWith("http://opencode/session/session-b/message", expect.objectContaining({
    body: JSON.stringify({ parts: [{ type: "text", text: "other" }] })
  }));
  await service.selectSession("agent", "session-a");
  const restartedService = new AgentInteractionService(
    registry as never, {} as never, new AgentActivityCoordinator(), async () => undefined
  );
  await expect(restartedService.getCurrentModel("agent")).resolves.toEqual({
    providerId: "provider", modelId: "model", modelName: "Model"
  });
  expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith("/model"))).toBe(false);
});

it("resumes an idle agent and copies its attachment before sending the prompt", async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "telegram-attachment-"));
  const [{ config }, { AgentInteractionService }, { AgentActivityCoordinator }] = await Promise.all([
    import("../src/config.js"), import("../src/agents/interactions.js"), import("../src/agents/activity.js")
  ]);
  config.instanceRoot = root;
  await mkdir(path.join(root, "agent"), { recursive: true });
  await writeFile(path.join(root, "agent", "instance-state.json"), JSON.stringify({
    identityFingerprint: "test", sessionId: "session"
  }));
  let running = false;
  const registry = {
    get: () => running
      ? { status: "running", containerId: "new-container", opencodeUrl: "http://opencode" }
      : { status: "idle" },
    getOpenCodePassword: () => "password"
  };
  const activity = new AgentActivityCoordinator();
  const putTemporaryFile = vi.fn(async () => {
    expect(running).toBe(true);
    expect(activity.isProcessing("agent")).toBe(true);
    return "/workspace/.sessions/session/telegram-test/report.txt";
  });
  const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/info")) return new Response("Not found", { status: 404 });
    if (init?.method === "POST" && url.endsWith("/message")) {
      expect(putTemporaryFile).toHaveBeenCalledOnce();
      return new Response(JSON.stringify({ parts: [{ type: "text", text: "Done" }] }));
    }
    throw new Error(`Unexpected request: ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  const service = new AgentInteractionService(registry as never, {} as never, activity,
    async () => { running = true; }, { putTemporaryFile } as never);
  await expect(service.sendMessage("agent", "Read this", undefined, {
    filename: "report.txt", content: Buffer.from("data")
  })).resolves.toBe("Done");
  expect(putTemporaryFile).toHaveBeenCalledWith("new-container", "session", "report.txt", Buffer.from("data"));
  const prompt = fetchMock.mock.calls.find(([url]) => String(url).endsWith("/message"));
  expect(JSON.parse(String(prompt?.[1]?.body)).parts[0].text).toBe(
    'Read this\n\nTelegram attachment available in the agent container: "/workspace/.sessions/session/telegram-test/report.txt"'
  );
  expect(activity.isProcessing("agent")).toBe(false);
  fetchMock.mockClear();
  putTemporaryFile.mockRejectedValueOnce(new Error("copy failed"));
  await expect(service.sendMessage("agent", "", undefined, {
    filename: "report.txt", content: Buffer.from("data")
  })).rejects.toThrow("copy failed");
  expect(fetchMock).not.toHaveBeenCalled();
  expect(activity.isProcessing("agent")).toBe(false);
});
