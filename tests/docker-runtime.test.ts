import { beforeEach, describe, expect, it, vi } from "vitest";
import { PassThrough } from "node:stream";

const { createContainer, getEvents } = vi.hoisted(() => ({
  createContainer: vi.fn(),
  getEvents: vi.fn()
}));

vi.mock("dockerode", () => ({
  default: class DockerMock {
    createContainer = createContainer;
    getEvents = getEvents;
  }
}));

import { DockerRuntime } from "../src/runtime/docker-runtime.js";

describe("DockerRuntime", () => {
  beforeEach(() => {
    createContainer.mockReset().mockResolvedValue({ id: "container-id" });
    getEvents.mockReset();
  });

  it("uses the configured working directory for the container", async () => {
    const runtime = new DockerRuntime();

    await runtime.create({
      name: "agent-test",
      image: "test-image",
      env: {},
      mounts: [],
      workingDirectory: "/workspace/project"
    });

    expect(createContainer).toHaveBeenCalledWith(expect.objectContaining({
      WorkingDir: "/workspace/project"
    }));
  });

  it("defaults the working directory to /workspace", async () => {
    const runtime = new DockerRuntime();

    await runtime.create({ name: "agent-test", image: "test-image", env: {}, mounts: [] });

    expect(createContainer).toHaveBeenCalledWith(expect.objectContaining({
      WorkingDir: "/workspace"
    }));
  });

  it("translates Docker lifecycle events into container status updates", async () => {
    const stream = new PassThrough();
    getEvents.mockResolvedValue(stream);
    const runtime = new DockerRuntime();
    const updates: Array<{ containerId: string; status: string }> = [];
    const stopWatching = runtime.watchEvents(update => updates.push(update));
    await new Promise(resolve => setImmediate(resolve));

    stream.write(`${JSON.stringify({ Action: "start", Actor: { ID: "container-id" } })}\n`);
    stream.write(`${JSON.stringify({ Action: "die", Actor: { ID: "container-id", Attributes: { exitCode: "1" } } })}\n`);
    await vi.waitFor(() => expect(updates).toEqual([
      { containerId: "container-id", status: "running" },
      { containerId: "container-id", status: "error" }
    ]));

    stopWatching();
  });
});
