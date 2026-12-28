// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import type { Json } from "./api.ts";
import { Rich } from "./rich.tsx";

export type ToolItem = { kind: "call"; name: string; input: Json } | { kind: "result"; text: string; error: boolean };
export type Item = { kind: "text"; text: string } | ToolItem;
export type Turn = { who: "you" | "agent"; at: string | null; items: Item[] };
export type Transcript = { text: string | null; turns?: Turn[] | null };

export type ToolStep = { kind: "call" | "result"; head: string; body: unknown; error?: boolean; cut?: boolean };
const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

export function toolStep(item: ToolItem): ToolStep {
  if (item.kind === "result") return { kind: "result", head: oneLine(item.text) || "(no output)", body: item.text, error: item.error };
  const { name, input } = item;
  const fields = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  const detail = ["command", "file_path", "path", "pattern", "url", "query", "description", "prompt"].map((k) => fields[k]).find((v) => typeof v === "string");
  const body = Object.keys(fields).length === 1 && typeof fields["command"] === "string" ? fields["command"] : input;
  return { kind: "call", head: `${name} ${oneLine(detail ?? JSON.stringify(input))}`, body };
}

/** A compact, expandable tool event shared by the chat and the session inspector. */
export function SessionStep({ step }: { step: ToolStep }) {
  return (
    <details className={`${step.kind === "call" ? "tx-call" : "tx-result"} ${step.error ? "tx-error" : ""}`}>
      <summary>
        <span className="tx-arrow" aria-hidden>{step.kind === "call" ? "→" : step.error ? "✗" : "←"}</span>{" "}
        {step.error && <span className="sr-only">Error: </span>}{step.head}
      </summary>
      <div className="tx-body">
        {typeof step.body === "string" && step.kind === "call" ? <pre>{step.body}</pre> : <Rich value={step.body} compact startRaw={step.kind === "result"} />}
        {step.cut && <p className="text-xs text-muted">The runner kept only this much of it.</p>}
      </div>
    </details>
  );
}
