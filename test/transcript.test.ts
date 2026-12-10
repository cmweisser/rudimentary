import { describe, expect, it } from "vitest";
import { parseConversation } from "../src/adapters/ais/transcript.ts";

const lines = (...xs: unknown[]) => xs.map((x) => JSON.stringify(x)).join("\n");
const long = "x".repeat(5000);

describe("reading a conversation file into turns", () => {
  it("keeps claude's tool calls and results whole, the results with the agent's turn", () => {
    const c = parseConversation(
      lines(
        { type: "session-owner" },
        { type: "user", timestamp: "2026-12-10T10:00:00Z", message: { role: "user", content: "# Do it" } },
        { type: "user", isMeta: true, message: { role: "user", content: "meta" } },
        { type: "assistant", timestamp: "2026-12-10T10:00:05Z", message: { role: "assistant", content: [{ type: "thinking", thinking: "hm" }, { type: "text", text: "On it." }] } },
        { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", name: "Bash", input: { command: long } }] } },
        { type: "user", message: { role: "user", content: [{ type: "tool_result", content: [{ type: "text", text: long }], is_error: true }] } },
        "not json",
      ),
    );
    expect(c).toEqual([
      { who: "you", at: "2026-12-10T10:00:00Z", items: [{ kind: "text", text: "# Do it" }] },
      {
        who: "agent",
        at: "2026-12-10T10:00:05Z",
        items: [
          { kind: "text", text: "On it." },
          { kind: "call", name: "Bash", input: { command: long } },
          { kind: "result", text: long, error: true },
        ],
      },
    ]);
  });

  it("reads pi's messages, tool calls and tool results", () => {
    const c = parseConversation(
      lines(
        { type: "thinking_level_change" },
        { type: "message", timestamp: "t1", message: { role: "user", content: [{ type: "text", text: "go" }] } },
        { type: "message", timestamp: "t2", message: { role: "assistant", content: [{ type: "toolCall", name: "read", arguments: { path: "a.md" } }] } },
        { type: "message", timestamp: "t3", message: { role: "toolResult", content: [{ type: "text", text: "| a |\n|---|" }], isError: false } },
      ),
    );
    expect(c).toEqual([
      { who: "you", at: "t1", items: [{ kind: "text", text: "go" }] },
      { who: "agent", at: "t2", items: [{ kind: "call", name: "read", input: { path: "a.md" } }, { kind: "result", text: "| a |\n|---|", error: false }] },
    ]);
  });
});
