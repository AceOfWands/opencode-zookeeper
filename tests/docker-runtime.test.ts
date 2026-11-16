import { beforeEach, describe, expect, it, vi } from "vitest";
import { PassThrough } from "node:stream";

const {
  createContainer,
  getEvents,
  getImage,
  pull,
  followProgress,
  demuxStream,
  getNetwork,
  createNetwork,
  getContainer,
  containerExec
} = vi.hoisted(() => ({
  createContainer: vi.fn(),
  getEvents: vi.fn(),
  getImage: vi.fn(),
  pull: vi.fn(),
  followProgress: vi.fn(),
  demuxStream: vi.fn(),
  getNetwork: vi.fn(),
  createNetwork: vi.fn(),
  getContainer: vi.fn(),
  containerExec: vi.fn()
}));

vi.mock("dockerode", () => ({
  default: class DockerMock {
    createContainer = createContainer;
    getEvents = getEvents;
    getImage = getImage;
    pull = pull;
    modem = { followProgress, demuxStream };
    getNetwork = getNetwork;
    createNetwork = createNetwork;
    getContainer = getContainer;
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
    demuxStream.mockReset();
    getNetwork.mockReset().mockReturnValue({ inspect: vi.fn().mockResolvedValue({}), connect: vi.fn() });
    createNetwork.mockReset();
    containerExec.mockReset();
    getContainer.mockReset().mockReturnValue({
      inspect: vi.fn().mockRejectedValue(Object.assign(new Error("No such container"), { statusCode: 404 })),
      exec: containerExec
    });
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
      WorkingDir: "/workspace/project",
      User: "agent"
    }));
  });

  it("defaults the working directory to /workspace", async () => {
    const runtime = new DockerRuntime();

    await runtime.create({ name: "agent-test", image: "test-image", env: {}, mounts: [] });

    expect(createContainer).toHaveBeenCalledWith(expect.objectContaining({
      WorkingDir: "/workspace"
    }));
  });

  it("executes commands in the agent container as its unprivileged user", async () => {
    const stream = new PassThrough();
    const output = Buffer.from("Already up to date.\n");
    const frame = Buffer.alloc(8 + output.length);
    frame[0] = 1;
    frame.writeUInt32BE(output.length, 4);
    output.copy(frame, 8);
    containerExec.mockResolvedValue({
      start: vi.fn().mockImplementation(async () => {
        queueMicrotask(() => stream.end(frame));
        return stream;
      }),
      inspect: vi.fn().mockResolvedValue({ ExitCode: 0 })
    });
    demuxStream.mockImplementation((source, stdout, stderr) => {
      source.on("data", chunk => stdout.write(Buffer.from(chunk).subarray(8)));
      source.once("end", () => {
        stdout.end();
        stderr.end();
      });
    });
    const runtime = new DockerRuntime();

    await expect(runtime.exec("container-id", "git", ["pull", "--ff-only"], "/workspace/service", {
      GIT_TERMINAL_PROMPT: "0"
    })).resolves.toEqual({ output: "Already up to date.\n", exitCode: 0 });
    expect(containerExec).toHaveBeenCalledWith({
      Cmd: ["git", "pull", "--ff-only"],
      AttachStdout: true,
      AttachStderr: true,
      Tty: false,
      User: "agent",
      WorkingDir: "/workspace/service",
      Env: ["GIT_TERMINAL_PROMPT=0"]
    });
    expect(demuxStream).toHaveBeenCalledWith(stream, expect.any(PassThrough), expect.any(PassThrough));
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

  it("treats removing an already-missing container as successful", async () => {
    const missingContainerError = Object.assign(new Error("No such container"), { statusCode: 404 });
    getContainer.mockReturnValue({ remove: vi.fn().mockRejectedValue(missingContainerError) });
    const runtime = new DockerRuntime();

    await expect(runtime.remove("missing-container")).resolves.toBeUndefined();
  });

  it("creates a missing network and connects the orchestrator before creating its container", async () => {
    vi.stubEnv("HOSTNAME", "orchestrator-id");
    const missingNetworkError = Object.assign(new Error("No such network"), { statusCode: 404 });
    const calls: string[] = [];
    const connect = vi.fn().mockImplementation(async () => calls.push("connect"));
    getNetwork.mockReturnValue({ inspect: vi.fn().mockRejectedValue(missingNetworkError) });
    createNetwork.mockImplementation(async options => {
      calls.push(`create-network:${options.Name}`);
      return { connect };
    });
    getContainer.mockReturnValue({
      inspect: vi.fn().mockResolvedValue({ Id: "orchestrator-id", NetworkSettings: { Networks: {} } })
    });
    createContainer.mockImplementation(async () => {
      calls.push("create-container");
      return { id: "container-id" };
    });
    const runtime = new DockerRuntime();

    await runtime.create({
      name: "agent-test",
      image: "test-image",
      env: {},
      mounts: [],
      network: "slack-agent-net"
    });

    expect(createNetwork).toHaveBeenCalledWith({
      Name: "slack-agent-net",
      Driver: "bridge",
      CheckDuplicate: true
    });
    expect(connect).toHaveBeenCalledWith({ Container: "orchestrator-id" });
    expect(calls).toEqual(["create-network:slack-agent-net", "connect", "create-container"]);
  });

  it("publishes the agent port only on loopback when the backend runs on the host", async () => {
    vi.stubEnv("HOSTNAME", "host-process");
    const runtime = new DockerRuntime();

    await runtime.create({
      name: "agent-test",
      image: "test-image",
      env: {},
      mounts: [],
      network: "slack-agent-net"
    });

    expect(createContainer).toHaveBeenCalledWith(expect.objectContaining({
      ExposedPorts: { [`${4096}/tcp`]: {} },
      HostConfig: expect.objectContaining({
        PortBindings: { [`${4096}/tcp`]: [{ HostIp: "127.0.0.1", HostPort: "0" }] }
      })
    }));
  });

  it("uses the loopback host port when resolving an agent endpoint from the host", async () => {
    vi.stubEnv("HOSTNAME", "host-process");
    getContainer.mockImplementation(id => ({
      inspect: vi.fn().mockImplementation(async () => {
        if (id === "host-process") throw Object.assign(new Error("No such container"), { statusCode: 404 });
        return {
          NetworkSettings: {
            Ports: { [`${4096}/tcp`]: [{ HostIp: "127.0.0.1", HostPort: "49152" }] }
          }
        };
      })
    }));
    const runtime = new DockerRuntime();

    await expect(runtime.endpointFor("agent-id", 4096)).resolves.toBe("http://127.0.0.1:49152");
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
