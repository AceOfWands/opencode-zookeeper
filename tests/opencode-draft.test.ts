import { expect, it, vi } from "vitest";
import { AgentInteractionService } from "../src/agents/interactions.js";

type DraftListener = {
  sessionId: string;
  onText: (text: string, kind?: "reasoning") => void | Promise<void>;
  resolve: (text: string) => void;
  reject: (error: Error) => void;
  text: string;
  textParts: Map<string, string>;
  reasoningParts: Map<string, string>;
  activeReasoningPartId: string | undefined;
  partTypes: Map<string, "text" | "reasoning">;
  pendingDeltas: Map<string, string>;
  assistantMessageIds: Set<string>;
  waitingForInteractions: Set<string>;
  pendingSessionIdle: boolean;
  client: never;
};

function createDraftHarness() {
  const onText = vi.fn(async (_text: string, _kind?: "reasoning") => undefined);
  const service = new AgentInteractionService(
    {} as never,
    {} as never,
    {} as never,
    async () => undefined
  );
  const listener: DraftListener = {
    sessionId: "session-1",
    onText,
    resolve: vi.fn(),
    reject: vi.fn(),
    text: "",
    textParts: new Map(),
    reasoningParts: new Map(),
    activeReasoningPartId: undefined,
    partTypes: new Map(),
    pendingDeltas: new Map(),
    assistantMessageIds: new Set(),
    waitingForInteractions: new Set(),
    pendingSessionIdle: false,
    client: {} as never
  };
  (service as unknown as { draftListeners: Map<string, DraftListener> })
    .draftListeners.set("agent-1", listener);
  const handleDraftEvent = (service as unknown as {
    handleDraftEvent(
      id: string,
      sessionId: string,
      client: never,
      event: { type: string; properties: Record<string, unknown> }
    ): Promise<void>;
  }).handleDraftEvent.bind(service);
  return { listener, onText, handleDraftEvent };
}

it("streams reasoning and text by part ID without including the user message", async () => {
  const { listener, onText, handleDraftEvent } = createDraftHarness();

  await handleDraftEvent("agent-1", "session-1", {} as never, {
    type: "message.part.updated",
    properties: {
      sessionID: "session-1",
      part: {
        id: "user-part",
        messageID: "user-message",
        sessionID: "session-1",
        type: "text",
        text: "Parlami di Laon"
      }
    }
  });
  expect(listener.text).toBe("");

  await handleDraftEvent("agent-1", "session-1", {} as never, {
    type: "message.part.updated",
    properties: {
      sessionID: "session-1",
      part: {
        id: "step",
        messageID: "assistant-message",
        sessionID: "session-1",
        type: "step-start"
      }
    }
  });
  await handleDraftEvent("agent-1", "session-1", {} as never, {
    type: "message.part.updated",
    properties: {
      sessionID: "session-1",
      part: {
        id: "reasoning-part",
        messageID: "assistant-message",
        sessionID: "session-1",
        type: "reasoning",
        text: ""
      }
    }
  });
  await handleDraftEvent("agent-1", "session-1", {} as never, {
    type: "message.part.delta",
    properties: {
      sessionID: "session-1",
      messageID: "assistant-message",
      partID: "reasoning-part",
      field: "text",
      delta: "Sto ragionando."
    }
  });
  expect(onText.mock.calls.at(-1)?.[0]).toBe("Sto ragionando.");
  expect(onText.mock.calls.at(-1)?.[1]).toBe("reasoning");

  await handleDraftEvent("agent-1", "session-1", {} as never, {
    type: "message.part.updated",
    properties: {
      sessionID: "session-1",
      part: {
        id: "text-part",
        messageID: "assistant-message",
        sessionID: "session-1",
        type: "text",
        text: ""
      }
    }
  });
  await handleDraftEvent("agent-1", "session-1", {} as never, {
    type: "message.part.delta",
    properties: {
      sessionID: "session-1",
      messageID: "assistant-message",
      partID: "text-part",
      field: "text",
      delta: "La "
    }
  });
  await handleDraftEvent("agent-1", "session-1", {} as never, {
    type: "message.part.delta",
    properties: {
      sessionID: "session-1",
      messageID: "assistant-message",
      partID: "text-part",
      field: "text",
      delta: "Battaglia"
    }
  });

  expect(listener.text).toBe("La Battaglia");
  expect(onText.mock.calls.at(-1)?.[0]).toBe("La Battaglia");
  expect(onText.mock.calls.at(-1)?.[1]).toBeUndefined();
});

it("ignores deltas from other sessions and non-text fields", async () => {
  const { listener, onText, handleDraftEvent } = createDraftHarness();
  listener.assistantMessageIds.add("assistant-message");
  listener.partTypes.set("text-part", "text");

  await handleDraftEvent("agent-1", "session-1", {} as never, {
    type: "message.part.delta",
    properties: {
      sessionID: "other-session",
      messageID: "assistant-message",
      partID: "text-part",
      field: "text",
      delta: "ignored"
    }
  });
  await handleDraftEvent("agent-1", "session-1", {} as never, {
    type: "message.part.delta",
    properties: {
      sessionID: "session-1",
      messageID: "assistant-message",
      partID: "text-part",
      field: "metadata",
      delta: "ignored"
    }
  });

  expect(listener.text).toBe("");
  expect(onText).not.toHaveBeenCalled();
});

it("shows reasoning and thinking snapshots even when step-start is missing", async () => {
  const { listener, onText, handleDraftEvent } = createDraftHarness();

  await handleDraftEvent("agent-1", "session-1", {} as never, {
    type: "message.part.updated",
    properties: {
      sessionID: "session-1",
      part: {
        id: "reasoning-part",
        messageID: "assistant-message",
        sessionID: "session-1",
        type: "reasoning",
        text: ""
      }
    }
  });
  await handleDraftEvent("agent-1", "session-1", {} as never, {
    type: "message.part.delta",
    properties: {
      sessionID: "session-1",
      messageID: "assistant-message",
      partID: "reasoning-part",
      field: "text",
      delta: "Reasoning visibile"
    }
  });

  expect(listener.reasoningParts.get("reasoning-part")).toBe("Reasoning visibile");
  expect(onText.mock.calls.at(-1)?.[0]).toBe("Reasoning visibile");
  expect(onText.mock.calls.at(-1)?.[1]).toBe("reasoning");

  await handleDraftEvent("agent-1", "session-1", {} as never, {
    type: "message.part.updated",
    properties: {
      sessionID: "session-1",
      part: {
        id: "thinking-part",
        messageID: "assistant-message",
        sessionID: "session-1",
        type: "thinking",
        text: "Thinking visibile"
      }
    }
  });

  expect(onText.mock.calls.at(-1)?.[0]).toContain("Thinking visibile");
  expect(onText.mock.calls.at(-1)?.[1]).toBe("reasoning");
});

it("replaces an older reasoning part with the latest reasoning part", async () => {
  const { onText, handleDraftEvent } = createDraftHarness();

  await handleDraftEvent("agent-1", "session-1", {} as never, {
    type: "message.part.updated",
    properties: {
      sessionID: "session-1",
      part: {
        id: "reasoning-1",
        messageID: "assistant-message",
        sessionID: "session-1",
        type: "reasoning",
        text: "Primo ragionamento"
      }
    }
  });
  expect(onText.mock.calls.at(-1)?.[0]).toBe("Primo ragionamento");
  expect(onText.mock.calls.at(-1)?.[1]).toBe("reasoning");

  await handleDraftEvent("agent-1", "session-1", {} as never, {
    type: "message.part.updated",
    properties: {
      sessionID: "session-1",
      part: {
        id: "reasoning-2",
        messageID: "assistant-message",
        sessionID: "session-1",
        type: "reasoning",
        text: "Nuovo ragionamento"
      }
    }
  });

  expect(onText.mock.calls.at(-1)?.[0]).toBe("Nuovo ragionamento");
  expect(onText.mock.calls.at(-1)?.[1]).toBe("reasoning");
});
