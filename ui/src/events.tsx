import { useState } from "react";
import type { EventRow, Json, Topic } from "./api.ts";
import { ago, Card, TopicLink, useLive } from "./ui.tsx";

/** One line that says what the event is about: the payload's scalar fields, `key=value`. */
function summary(payload: Json): string {
  if (payload === null || typeof payload !== "object") return JSON.stringify(payload);
  if (Array.isArray(payload)) return `[${String(payload.length)} items]`;
  return Object.entries(payload)
    .filter(([, v]) => v !== null && typeof v !== "object")
    .map(([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`)
    .join("  ");
}

function EventItem({ e, open, toggle }: { e: EventRow; open: boolean; toggle: () => void }) {
  return (
    <li className={`event ${open ? "open" : ""}`}>
      <button className="event-head" onClick={toggle} aria-expanded={open}>
        <span className="caret">{open ? "▾" : "▸"}</span>
        <span className="mono small muted event-seq">#{e.seq}</span>
        <TopicLink name={e.topic} />
        <span className="small muted">{e.source}</span>
        <span className="spacer" />
        <span className="small muted" title={new Date(e.at).toLocaleString()}>
          {ago(e.at)}
        </span>
      </button>
      {!open && <div className="event-summary mono small">{summary(e.payload)}</div>}
      {open && (
        <div className="event-body">
          <div className="small muted">
            {new Date(e.at).toLocaleString()} · seq {e.seq} · from <span className="mono">{e.source}</span>
          </div>
          <pre>{JSON.stringify(e.payload, null, 2)}</pre>
        </div>
      )}
    </li>
  );
}

/** Events newest first; click one for its full payload. */
export function EventList({ events }: { events: EventRow[] }) {
  const [open, setOpen] = useState<Set<number>>(new Set());
  const all = events.length > 0 && events.every((e) => open.has(e.seq));
  if (events.length === 0) return <p className="muted pad">No events.</p>;
  return (
    <>
      <div className="row event-tools">
        <span className="muted small">{events.length} events</span>
        <span className="spacer" />
        <button className="ghost" onClick={() => setOpen(all ? new Set() : new Set(events.map((e) => e.seq)))}>
          {all ? "collapse all" : "expand all"}
        </button>
      </div>
      <ul className="events">
        {events.map((e) => (
          <EventItem
            key={e.seq}
            e={e}
            open={open.has(e.seq)}
            toggle={() => {
              const next = new Set(open);
              if (next.has(e.seq)) next.delete(e.seq);
              else next.add(e.seq);
              setOpen(next);
            }}
          />
        ))}
      </ul>
    </>
  );
}

export function EventsPage() {
  const [topic, setTopic] = useState("");
  const [text, setText] = useState("");
  const [limit, setLimit] = useState(200);
  const topics = useLive<Topic[]>("/api/topics");
  const { data, error } = useLive<EventRow[]>(`/api/events?limit=${String(limit)}${topic ? `&topic=${encodeURIComponent(topic)}` : ""}`);
  const needle = text.trim().toLowerCase();
  const shown = (data ?? []).filter((e) => !needle || `${e.topic} ${e.source} ${JSON.stringify(e.payload)}`.toLowerCase().includes(needle));
  return (
    <Card
      title="Events"
      right={
        <div className="row">
          <select value={topic} onChange={(e) => setTopic(e.target.value)}>
            <option value="">all topics</option>
            {topics.data?.map((t) => (
              <option key={t.name} value={t.name}>
                {t.name}
              </option>
            ))}
          </select>
          <input placeholder="search payloads" value={text} onChange={(e) => setText(e.target.value)} />
          <select value={limit} onChange={(e) => setLimit(Number(e.target.value))}>
            {[50, 200, 1000].map((n) => (
              <option key={n} value={n}>
                last {n}
              </option>
            ))}
          </select>
        </div>
      }
    >
      {error && <p className="error">{error}</p>}
      {data ? <EventList events={shown} /> : <p className="muted pad">Loading…</p>}
    </Card>
  );
}
