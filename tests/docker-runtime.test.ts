import { beforeEach, describe, expect, it, vi } from "vitest";
import { PassThrough } from "node:stream";

const { createContainer, getEvents, getImage, pull, followProgress } = vi.hoisted(() => ({
  createContainer: vi.fn(),
  getEvents: vi.fn(),
  getImage: vi.fn(),
  pull: vi.fn(),
  followProgress: vi.fn()
}));

vi.mock("dockerode", () => ({
  default: class DockerMock {
    createContainer = createContainer;
    getEvents = getEvents;
    getImage = getImage;
    pull = pull;
    modem = { followProgress };
  }
}));

import { DockerRuntime } from "../src/runtime/docker-runtime.js";

describe("DockerRuntime", () => {
  beforeEach(() => {
    createContainer.mockReset().mockResolvedValue({ id: "container-id" });
    getEvents.mockReset();
    getImage.mockReset().mockReturnValue({ inspect: vi.fn().mockResolvedValue({}) });
    pull.mockReset().mockResolvedValue({});
    followProgress.mockReset().mockImplementation((_stream, callback) => callback(null, []));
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

  it("pulls a missing image before creating its container", async () => {
    const missingImageError = Object.assign(new Error("No such image"), { statusCode: 404 });
    const calls: string[] = [];
    getImage.mockReturnValue({ inspect: vi.fn().mockRejectedValue(missingImageError) });
    pull.mockImplementation(async image => {
      calls.push(`pull:${image}`);
      return "pull-stream";
    });
    followProgress.mockImplementation((_stream, callback) => {
      calls.push("pull:complete");
      callback(null, []);
    });
    createContainer.mockImplementation(async () => {
      calls.push("create");
      return { id: "container-id" };
    });
    const runtime = new DockerRuntime();

    await runtime.create({ name: "agent-test", image: "test-image", env: {}, mounts: [] });

    expect(calls).toEqual(["pull:test-image", "pull:complete", "create"]);
  });

  it("does not pull an image that already exists", async () => {
    const runtime = new DockerRuntime();

    await runtime.create({ name: "agent-test", image: "test-image", env: {}, mounts: [] });

    expect(pull).not.toHaveBeenCalled();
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
