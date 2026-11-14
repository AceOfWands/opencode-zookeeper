import { afterEach, describe, expect, it, vi } from "vitest";
import { parseQuestionAnswers } from "../src/agents/question-answers.js";
import { OpenCodeClient } from "../src/opencode/client.js";

afterEach(() => vi.unstubAllGlobals());

describe("OpenCode question flow", () => {
  it("reads question events from the OpenCode SSE stream", async () => {
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(
          'data: {"type":"question.asked","properties":{"id":"q-1","sessionID":"s-1","questions":[]}}\n\n'
        ));
        controller.close();
      }
    });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(stream, { status: 200 })));
    const client = new OpenCodeClient("http://opencode", "password");

    const event = await client.events(new AbortController().signal).next();

    expect(event.value).toEqual({
      type: "question.asked",
      properties: { id: "q-1", sessionID: "s-1", questions: [] }
    });
  });

  it("replies through the OpenCode question API", async () => {
    const fetch = vi.fn().mockResolvedValue(new Response("true", {
      status: 200,
      headers: { "content-type": "application/json" }
    }));
    vi.stubGlobal("fetch", fetch);
    const client = new OpenCodeClient("http://opencode", "password");

    await expect(client.replyQuestion("question/1", [["TypeScript"]])).resolves.toBe(true);

    expect(fetch).toHaveBeenCalledWith(
      "http://opencode/question/question%2F1/reply",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ answers: [["TypeScript"]] })
      })
    );
  });

  it("maps numbered and semicolon-separated Slack replies to option labels", () => {
    const request = {
      id: "q-1",
      sessionID: "s-1",
      questions: [
        {
          question: "Language?",
          options: [{ label: "TypeScript" }, { label: "Python" }]
        },
        {
          question: "Tools?",
          multiple: true,
          options: [{ label: "Git" }, { label: "Docker" }]
        }
      ]
    };

    expect(parseQuestionAnswers(request, "1. 2\n2. Git; Docker")).toEqual([
      ["Python"],
      ["Git", "Docker"]
    ]);
  });

  it("rejects unknown options and incomplete multi-question replies", () => {
    const request = {
      id: "q-1",
      sessionID: "s-1",
      questions: [
        { question: "Language?", options: [{ label: "TypeScript" }] },
        { question: "Platform?", options: [{ label: "Linux" }] }
      ]
    };

    expect(() => parseQuestionAnswers(request, "Rust\nLinux")).toThrow("Choose one of the listed options");
    expect(() => parseQuestionAnswers(request, "Linux")).toThrow("one line for each");
  });
});
