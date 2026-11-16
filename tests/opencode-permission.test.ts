import { afterEach, describe, expect, it, vi } from "vitest";
import {
  isOpenCodePermissionRequest,
  OpenCodeClient,
  type OpenCodePermissionRequest
} from "../src/opencode/client.js";

afterEach(() => vi.unstubAllGlobals());

describe("OpenCode permission requests", () => {
  it("recognizes permission events and rejects malformed scopes", () => {
    const request: OpenCodePermissionRequest = {
      id: "per-1",
      sessionID: "session-1",
      permission: "bash",
      patterns: ["npm test"],
      always: ["npm test"],
      metadata: { input: { command: "npm test" } }
    };

    expect(isOpenCodePermissionRequest(request)).toBe(true);
    expect(isOpenCodePermissionRequest({ ...request, patterns: ["npm test", 1] })).toBe(false);
  });

  it("sends the scoped decision to the session permission endpoint", async () => {
    const fetch = vi.fn().mockResolvedValue(new Response("true", {
      status: 200,
      headers: { "content-type": "application/json" }
    }));
    vi.stubGlobal("fetch", fetch);
    const client = new OpenCodeClient("http://opencode", "password");

    await expect(client.replyPermission("session/1", "per/2", "once")).resolves.toBe(true);

    expect(fetch).toHaveBeenCalledWith(
      "http://opencode/session/session%2F1/permissions/per%2F2",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ response: "once" })
      })
    );
  });
});
