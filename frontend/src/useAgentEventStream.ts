import { useEffect } from "react";
import type { AgentStatus } from "./types";
import { errorMessage } from "./api";

export function useAgentEventStream(
  authenticated: boolean,
  getToken: () => string,
  onUnauthorized: () => void,
  setAgents: (agents: AgentStatus[]) => void,
  setCheckedAt: (checkedAt: Date) => void,
  setError: (error: string | null) => void
) {
  useEffect(() => {
    if (!authenticated) return;
    const controller = new AbortController();

    const connect = async () => {
      while (!controller.signal.aborted) {
        try {
          const token = getToken();
          const response = await fetch("/api/agents/events", {
            headers: token ? { authorization: `Bearer ${token}` } : {},
            signal: controller.signal
          });
          if (response.status === 401) {
            onUnauthorized();
            throw new Error("Authentication required");
          }
          if (!response.ok) throw new Error(`Request failed (${response.status})`);
          if (!response.body) throw new Error("Agent event stream is unavailable");

          const reader = response.body.getReader();
          const decoder = new TextDecoder();
          let buffer = "";
          while (!controller.signal.aborted) {
            const { done, value } = await reader.read();
            if (done) throw new Error("Agent event stream ended");
            buffer += decoder.decode(value, { stream: true });

            let boundary = /\r?\n\r?\n/.exec(buffer);
            while (boundary?.index !== undefined) {
              const frame = buffer.slice(0, boundary.index);
              buffer = buffer.slice(boundary.index + boundary[0].length);
              const data = frame.split(/\r?\n/)
                .filter(line => line.startsWith("data:"))
                .map(line => line.slice(5).replace(/^ /, ""))
                .join("\n");
              if (data) {
                setAgents(JSON.parse(data) as AgentStatus[]);
                setCheckedAt(new Date());
                setError(null);
              }
              boundary = /\r?\n\r?\n/.exec(buffer);
            }
          }
        } catch (error) {
          if (controller.signal.aborted) return;
          const message = errorMessage(error);
          setError(message);
          if (message === "Authentication required") return;
          await new Promise(resolve => window.setTimeout(resolve, 5000));
        }
      }
    };

    void connect();
    return () => controller.abort();
  }, [authenticated, getToken, onUnauthorized, setAgents, setCheckedAt, setError]);
}
