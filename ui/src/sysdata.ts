// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
// No imports: the tests read this file without the DOM types the rest of the dashboard needs.

/**
 * The System pages, as data: jobs that are the same job on different
 * targets grouped, events counted per hour and topic family, and who
 * publishes and listens to each topic as a three-column flow.
 */

interface JobLike {
  name: string;
  job: string;
  description: string;
  schedule: unknown;
  space: string | null;
}

/** Jobs of one kind, description and schedule (the same poll over ten repos) as one group, in first-seen order. */
export function groupJobs<J extends JobLike>(jobs: J[]): J[][] {
  const groups = new Map<string, J[]>();
  for (const j of jobs) {
    const key = `${j.job}|${j.description}|${JSON.stringify(j.schedule)}|${j.space ?? ""}`;
    groups.set(key, [...(groups.get(key) ?? []), j]);
  }
  return [...groups.values()];
}

/** A topic's family: the part before the first dot (`github.ticket` → `github`). */
export function family(topic: string): string {
  return topic.split(".")[0] ?? topic;
}

/** Events per hour for the last `hours` hours (oldest first), per family. */
export function eventBins(events: { topic: string; at: number }[], now: number, hours = 24): Map<string, number[]> {
  const out = new Map<string, number[]>();
  for (const e of events) {
    const back = Math.floor((now - e.at) / 3_600_000);
    if (back < 0 || back >= hours) continue;
    const f = family(e.topic);
    const bins = out.get(f) ?? Array.from({ length: hours }, () => 0);
    bins[hours - 1 - back] = (bins[hours - 1 - back] ?? 0) + 1;
    out.set(f, bins);
  }
  return out;
}

export interface FlowParty {
  kind: string;
  name: string;
}

export interface Flow {
  /** Left: who publishes; several jobs of one kind as one node with a count. */
  sources: { key: string; label: string; count: number }[];
  topics: string[];
  /** Right: workflows and triggers that start or wake on a topic. */
  sinks: { key: string; label: string }[];
  edges: { from: string; to: string }[];
  /** Topics something publishes but nothing starts or wakes on (routine.*, job.failed): named, not drawn. */
  quiet: string[];
}

/**
 * Who publishes and who listens to each topic, as columns and edges. Jobs of
 * the same kind (`jobKind`, name → kind) with three or more members fold into
 * one source ("github-pulls ×10"). Only topics something listens to are
 * drawn; the ones only published are listed in `quiet`, and ones neither
 * published nor listened to are left out.
 */
export function topicFlow(topics: { name: string; emittedBy: FlowParty[]; consumedBy: FlowParty[] }[], jobKind: Map<string, string>): Flow {
  const kindCount = new Map<string, number>();
  for (const k of jobKind.values()) kindCount.set(k, (kindCount.get(k) ?? 0) + 1);
  const sourceOf = (p: FlowParty): { key: string; label: string } => {
    const k = p.kind === "job" ? jobKind.get(p.name) : undefined;
    if (k && (kindCount.get(k) ?? 0) >= 3) return { key: `jobs:${k}`, label: k };
    return { key: `${p.kind}:${p.name}`, label: p.name };
  };
  const sources = new Map<string, { key: string; label: string; count: number; members: Set<string> }>();
  const sinks = new Map<string, { key: string; label: string }>();
  const edges = new Set<string>();
  const shown: string[] = [];
  const quiet: string[] = [];
  for (const t of topics) {
    if (t.consumedBy.length === 0) {
      if (t.emittedBy.length > 0) quiet.push(t.name);
      continue;
    }
    shown.push(t.name);
    for (const p of t.emittedBy) {
      const s = sourceOf(p);
      const node = sources.get(s.key) ?? { ...s, count: 0, members: new Set<string>() };
      node.members.add(`${p.kind}:${p.name}`);
      node.count = node.members.size;
      sources.set(s.key, node);
      edges.add(`${s.key}\u0000topic:${t.name}`);
    }
    for (const p of t.consumedBy) {
      const key = `${p.kind}:${p.name}`;
      sinks.set(key, { key, label: p.name });
      edges.add(`topic:${t.name}\u0000${key}`);
    }
  }
  return {
    sources: [...sources.values()].map(({ key, label, count }) => ({ key, label, count })),
    topics: shown,
    sinks: [...sinks.values()],
    edges: [...edges].map((e) => {
      const [from = "", to = ""] = e.split("\u0000");
      return { from, to };
    }),
    quiet,
  };
}
