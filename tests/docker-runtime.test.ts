import { beforeEach, describe, expect, it, vi } from "vitest";

const { createContainer } = vi.hoisted(() => ({ createContainer: vi.fn() }));

vi.mock("dockerode", () => ({
  default: class DockerMock {
    createContainer = createContainer;
  }
}));

import { DockerRuntime } from "../src/runtime/docker-runtime.js";

describe("DockerRuntime", () => {
  beforeEach(() => {
    createContainer.mockReset().mockResolvedValue({ id: "container-id" });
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
});
