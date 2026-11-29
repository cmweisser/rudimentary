import { z } from "zod";
import type { ReviewResponse } from "./define.ts";

export const reviewAnchorSchema = z.object({
  start: z.number().int().min(1),
  end: z.number().int().min(1),
  quote: z.string(),
});

export const reviewThreadSchema = z.object({
  id: z.string().min(1),
  anchor: reviewAnchorSchema.nullable(),
  body: z.string().min(1),
});

/** What the dashboard sends back for a review item. */
export const reviewAnswerSchema = z.object({
  decision: z.string(),
  comment: z.string().default(""),
  threads: z.array(reviewThreadSchema).default([]),
});

export const threadReplySchema = z.object({
  thread: z.string(),
  status: z.enum(["addressed", "declined", "question"]),
  note: z.string().default(""),
});

/** Schema for an agent's answers to review threads, e.g. as part of a signal's data. */
export const threadRepliesSchema = z.array(threadReplySchema);

/**
 * A review as Markdown an agent can work from: the decision, the overall
 * comment, and each line comment with the lines it is about quoted, in
 * document order. Give it to the agent as a file next to the document.
 */
export function renderReview(review: ReviewResponse, opts: { replyHint?: string } = {}): string {
  const out: string[] = [];
  out.push(`# Review of ${review.document} v${String(review.version)}: ${review.decision}`, "");
  if (review.comment.trim()) out.push(review.comment.trim(), "");
  const anchored = review.threads.filter((t) => t.anchor !== null).sort((a, b) => (a.anchor?.start ?? 0) - (b.anchor?.start ?? 0));
  const general = review.threads.filter((t) => t.anchor === null);
  for (const t of general) out.push(`## ${t.id}: on the whole document`, "", t.body.trim(), "");
  if (anchored.length > 0) {
    out.push("## Comments on lines", "");
    for (const t of anchored) {
      const a = t.anchor;
      if (!a) continue;
      const where = a.start === a.end ? `line ${String(a.start)}` : `lines ${String(a.start)}–${String(a.end)}`;
      out.push(`### ${t.id}: ${where}`, "");
      for (const line of a.quote.split("\n")) out.push(`> ${line}`);
      out.push("", t.body.trim(), "");
    }
  }
  if (review.threads.length > 0) {
    out.push(
      "## Answering",
      "",
      opts.replyHint ??
        "Address every comment above. For each thread id, say whether you addressed it, declined it (and why), or have a question.",
      "",
    );
  }
  return out.join("\n");
}
