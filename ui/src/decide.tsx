// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import { useState } from "react";
import { api } from "./api.ts";
import type { DecisionCard } from "./decisions.ts";
import { EvidenceList } from "./evidence.tsx";
import { Md } from "./rich.tsx";
import { useAction } from "./ui.tsx";

/**
 * A decision card (`wait.decision`, the `decision` block): what went wrong,
 * the evidence as links, then the options as cards, each saying what it
 * does, with the comment box under them. Documents, transcripts and source
 * files open in place.
 */
export function DecisionView({ card, itemId, routineId }: { card: DecisionCard; itemId: string; routineId: string | null }) {
  return (
    <div className="flex flex-col gap-3">
      <div className="markdown">
        <Md>{card.reason}</Md>
      </div>
      <EvidenceList items={card.evidence} routineId={routineId} title="Evidence" />
      <OptionCards itemId={itemId} options={card.options} primary={(_, i) => i === 0} />
    </div>
  );
}

/** Words for an option that ends or throws work away: its card is drawn in the failure colour. */
const ENDING = /^(reject|stop|discard|drop|cancel|abandon)\b/i;

/** The options of a decision as cards (a click decides), and an optional comment that goes with the choice. */
export function OptionCards({
  itemId,
  options,
  primary,
}: {
  itemId: string;
  options: { name: string; label: string; consequence: string }[];
  primary: (o: string, i: number) => boolean;
}) {
  const [comment, setComment] = useState("");
  const [run, error, busy] = useAction();
  return (
    <div className="flex flex-col gap-2">
      {/* Above the options: a click on one decides, so the comment has to be written first. */}
      <textarea placeholder="Comment (optional): passed back to the workflow with your choice" value={comment} onChange={(e) => setComment(e.target.value)} rows={2} />
      <div className="opts">
        {options.map((o, i) => (
          <button
            key={o.name}
            type="button"
            disabled={busy}
            className={`opt ${primary(o.name, i) ? "opt-primary" : ENDING.test(o.name) ? "opt-ending" : ""}`}
            onClick={() => run(() => api(`/api/attention/${itemId}/resolve`, { decision: o.name, comment }))}
          >
            <strong>{o.label}</strong>
            {o.consequence && <span>{o.consequence}</span>}
          </button>
        ))}
      </div>
      {error && <span className="error">{error}</span>}
    </div>
  );
}
