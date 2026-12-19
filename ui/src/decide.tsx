import { useState } from "react";
import { api } from "./api.ts";
import type { DecisionCard } from "./decisions.ts";
import { EvidenceList } from "./evidence.tsx";
import { Md } from "./rich.tsx";
import { useAction } from "./ui.tsx";

/**
 * A decision card (`wait.decision`, the `decision` block): what went wrong,
 * the evidence as links, the comment box, and one button per option with
 * what it does beside it. Documents, transcripts and source files open in place.
 */
export function DecisionView({ card, itemId, routineId }: { card: DecisionCard; itemId: string; routineId: string | null }) {
  const [comment, setComment] = useState("");
  const [run, error, busy] = useAction();
  return (
    <div className="flex flex-col gap-3">
      <div className="markdown">
        <Md>{card.reason}</Md>
      </div>
      <EvidenceList items={card.evidence} routineId={routineId} title="Evidence" />
      <textarea placeholder="Comment (optional): passed back to the workflow" value={comment} onChange={(e) => setComment(e.target.value)} rows={2} />
      <div className="flex flex-col gap-2">
        {card.options.map((o, i) => (
          <div key={o.name} className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
            <button
              disabled={busy}
              className={`shrink-0 ${i === 0 ? "primary" : ""}`}
              onClick={() => run(() => api(`/api/attention/${itemId}/resolve`, { decision: o.name, comment }))}
            >
              {o.label}
            </button>
            <span className="min-w-0 flex-1 basis-60 text-sm text-muted">{o.consequence}</span>
          </div>
        ))}
        {error && <span className="error">{error}</span>}
      </div>
    </div>
  );
}
