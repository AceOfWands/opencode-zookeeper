import { expect, it, vi } from "vitest";
import { config } from "../src/config.js";
import { describeToolEdit, formatDiff, newFileDiff, prepareDiffFile, prepareTextFile } from "../src/agents/tool-diff.js";
import { AgentInteractionService } from "../src/agents/interactions.js";

it("describes a file edit and its available counts", () => {
  expect(describeToolEdit({
    type: "tool",
    tool: "edit",
    callID: "call",
    sessionID: "session",
    state: {
      status: "completed",
      input: { filePath: "fallback.ts" },
      metadata: { filediff: { file: "src/example.ts", additions: 12, deletions: 3 } }
    }
  })).toBe("edit src/example.ts (+12 -3)");
});

it("reports both counts for new writes and multi-file patches without guessing missing counts", () => {
  const write = {
    type: "tool" as const, tool: "write", callID: "call", sessionID: "session",
    state: { status: "completed", input: { filePath: "numbers.txt", content: "1\r\n2\r\n" }, metadata: { exists: false } }
  };
  expect(describeToolEdit(write)).toBe("write numbers.txt (+2 -0)");
  expect(describeToolEdit({ ...write, state: { ...write.state, input: { ...write.state.input, content: "\uFEFF" } } }))
    .toBe("write numbers.txt (+0 -0)");
  expect(describeToolEdit({ ...write, state: { ...write.state, metadata: { exists: true } } })).toBe("write numbers.txt");
  expect(describeToolEdit({
    type: "tool", tool: "apply_patch", callID: "patch", sessionID: "session",
    state: { status: "completed", title: "Success", metadata: { files: [
      { additions: 3, deletions: 1 }, { additions: 0, deletions: 2 }
    ] } }
  })).toBe("apply_patch (+3 -3)");
  expect(describeToolEdit({
    type: "tool", tool: "apply_patch", callID: "patch", sessionID: "session",
    state: { status: "completed", metadata: { files: [{ additions: 3, deletions: 1 }, { additions: 2 }] } }
  })).toBe("apply_patch");
});

it("filters unified diff headers without discarding changed lines resembling headers", () => {
  const diff = [
    "Index: example.ts", "===================================================================",
    "--- example.ts", "+++ example.ts", "@@ -1,2 +1,2 @@",
    " context", "--- removed", "+++ added", "File: other.ts",
    "--- other.ts", "+++ other.ts", "@@ -1 +1 @@", "-old", "+new"
  ].join("\r\n");
  expect(formatDiff(diff)).toBe([
    " context", "- -- removed", "+ ++ added", "File: other.ts", "- old", "+ new"
  ].join("\n"));
});

it("enforces the attachment limit in UTF-8 bytes including the BOM", () => {
  const maxBytes = config.DIFF_FILE_MAX_KB * 1024;
  const withinLimit = prepareDiffFile(`+${"a".repeat(maxBytes - 5)}`, "src/example.ts");
  expect(withinLimit?.filename).toBe("example.ts.diff.txt");
  expect(withinLimit?.buffer.byteLength).toBe(maxBytes);
  expect(withinLimit?.buffer.subarray(0, 3)).toEqual(Buffer.from([0xef, 0xbb, 0xbf]));
  expect(prepareDiffFile(`+${"a".repeat(maxBytes - 4)}`, "example.ts")).toBeNull();
  expect(prepareDiffFile("", "example.ts")).toBeNull();
});

it("formats requested contents of new files without losing header-like lines", () => {
  expect(formatDiff(newFileDiff("-- heading\r\nline\r\n"))).toBe("+ -- heading\n+ line");
  expect(formatDiff(newFileDiff("one"))).toBe("+ one\n\\ No newline at end of file");
  expect(newFileDiff("")).toBe("");
  expect(newFileDiff("\uFEFF")).toBe("");
  expect(prepareTextFile("", "empty.txt")?.buffer.byteLength).toBe(3);
  expect(prepareTextFile("\uFEFF", "empty.txt")?.buffer.byteLength).toBe(3);
  expect(prepareTextFile("a".repeat(config.DIFF_FILE_MAX_KB * 1024), "file.txt")).toBeNull();
});

it("delivers new-file diffs and labels replacement contents without inventing a diff", async () => {
  const telegram = { uploadFile: vi.fn().mockResolvedValue(undefined), postMessage: vi.fn() };
  const service = new AgentInteractionService(
    { get: () => ({ telegramTopicId: "77" }) } as never,
    telegram as never,
    {} as never,
    async () => undefined
  );
  const part = (callID: string, exists: boolean, content: string) => ({
    type: "tool", tool: "write", callID, sessionID: "session",
    state: { status: "completed", input: { filePath: "/workspace/file.txt", content }, metadata: { exists } }
  });
  const events = [part("new", false, "new\n"), part("existing", true, "replacement"), part("empty", false, "")];
  const client = {
    async *events(signal: AbortSignal) {
      for (const item of events) yield { type: "message.part.updated", properties: { part: item } };
      if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
    }
  };
  service.startOpenCodeEventWatcher("agent", client as never, "session");
  try {
    await vi.waitFor(() => expect(telegram.uploadFile).toHaveBeenCalledTimes(3));
    const calls = telegram.uploadFile.mock.calls;
    expect(calls[0]?.[1]).toMatch(/\.diff\.txt$/);
    expect((calls[0]?.[2] as Buffer).toString("utf8")).toBe("\uFEFF+ new");
    expect(calls[0]?.[3]).toContain("New file: requested content");
    expect(calls[0]?.[3]).toContain("write /workspace/file.txt (+1 -0)");
    expect(calls[1]?.[1]).not.toMatch(/\.diff\.txt$/);
    expect((calls[1]?.[2] as Buffer).toString("utf8")).toBe("\uFEFFreplacement");
    expect(calls[1]?.[3]).toContain("previous file content and diff counts unavailable");
    expect(calls[2]?.[3]).toContain("empty requested content");
    expect(calls[2]?.[3]).toContain("(+0 -0)");
    expect(telegram.postMessage).not.toHaveBeenCalled();
  } finally {
    service.stopOpenCodeEventWatcher("agent");
  }
});

it("sends only summaries when file sharing is disabled", async () => {
  const previous = config.DIFF_SHARE_FILE;
  config.DIFF_SHARE_FILE = false;
  const telegram = { uploadFile: vi.fn(), postMessage: vi.fn().mockResolvedValue(undefined) };
  const service = new AgentInteractionService(
    { get: () => ({ telegramTopicId: "77" }) } as never,
    telegram as never,
    {} as never,
    async () => undefined
  );
  const edit = {
    type: "tool", tool: "edit", callID: "edit", sessionID: "session",
    state: { status: "completed", title: "sensitive title", metadata: {
      filediff: { file: "a.txt", additions: 2, deletions: 1 }, diff: "+sensitive change"
    } }
  };
  const write = {
    type: "tool", tool: "write", callID: "write", sessionID: "session",
    state: { status: "completed", input: { filePath: "b.txt", content: "sensitive content" }, metadata: { exists: true } }
  };
  const created = {
    type: "tool", tool: "write", callID: "new", sessionID: "session",
    state: { status: "completed", input: { filePath: "c.txt", content: "sensitive content\n" }, metadata: { exists: false } }
  };
  const patch = {
    type: "tool", tool: "apply_patch", callID: "patch", sessionID: "session",
    state: { status: "completed", title: "sensitive title", metadata: {
      files: [{ filePath: "d.txt", patch: "+sensitive change", additions: 1, deletions: 0 }]
    } }
  };
  const client = {
    async *events(signal: AbortSignal) {
      for (const part of [edit, edit, write, created, patch]) {
        yield { type: "message.part.updated", properties: { part } };
      }
      if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
    }
  };
  service.startOpenCodeEventWatcher("agent", client as never, "session");
  try {
    await vi.waitFor(() => expect(telegram.postMessage).toHaveBeenCalledTimes(4));
    expect(telegram.uploadFile).not.toHaveBeenCalled();
    expect(telegram.postMessage.mock.calls).toEqual([
      ["77", "edit a.txt (+2 -1)"],
      ["77", "write b.txt\nDiff counts unavailable."],
      ["77", "write c.txt (+1 -0)\nCounts are based on requested content; formatting may change them."],
      ["77", "apply_patch (+1 -0)"]
    ]);
  } finally {
    service.stopOpenCodeEventWatcher("agent");
    config.DIFF_SHARE_FILE = previous;
  }
});
