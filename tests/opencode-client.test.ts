import { expect, it, vi } from "vitest";
import { OpenCodeClient } from "../src/opencode/client.js";

it("keeps polling for health until the configured timeout", async () => {
  const client = new OpenCodeClient("http://localhost", "password");
  const health = vi.spyOn(client, "health");
  for (let i = 0; i < 45; i++) {
    health.mockResolvedValueOnce({ healthy: false, version: "test" });
  }
  health.mockResolvedValueOnce({ healthy: true, version: "test" });

  await expect(client.waitForHealth(60_000, 0)).resolves.toBeUndefined();
  expect(health).toHaveBeenCalledTimes(46);
});

it("reports when OpenCode does not become healthy before the timeout", async () => {
  const client = new OpenCodeClient("http://localhost", "password");
  const health = vi.spyOn(client, "health").mockResolvedValue({ healthy: false, version: "test" });

  await expect(client.waitForHealth(0, 0)).rejects.toThrow("OpenCode did not become healthy within 0ms");
  expect(health).toHaveBeenCalledOnce();
});
