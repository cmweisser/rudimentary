// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import type { Artifact, ArtifactRef, Artifacts } from "../../define.ts";
import type { Json } from "../../json.ts";
import type { DocumentRecord } from "../../model.ts";
import { changed } from "../kit.ts";
import type { VisitEnv } from "./env.ts";

export function makeArtifacts({ d, record, journal }: VisitEnv): Artifacts {
  const ref = (d: DocumentRecord): ArtifactRef => ({ name: d.name, version: d.version, sha256: d.sha256, state: d.state, visit: d.visit, meta: d.meta, createdAt: d.createdAt });
  const put = (name: string, body: string, meta: Record<string, Json> | undefined) =>
    ref(d.store.documents.put(record.id, name, body, d.clock.now(), { dedupe: false, state: record.state, visit: record.visit, meta: meta ?? {} }));
  return {
    put: (name, body, meta) =>
      journal.typedStep(`artifact:${name}`, () => {
        const a = put(name, body, meta);
        changed(d, record.id);
        return a;
      }),
    putFile: (name, path, meta) =>
      journal.typedStep(`artifact:${name}`, async () => {
        if (!(await d.fs.exists(path))) throw new Error(`artifact ${name}: no file at ${path}`);
        const a = put(name, await d.fs.readText(path), { ...meta, file: path });
        changed(d, record.id);
        return a;
      }),
    get: (name, version) =>
      journal.typedStep(`artifact get:${name}:${version === undefined ? "latest" : String(version)}`, (): Artifact | null => {
        const doc = d.store.documents.get(record.id, name, version);
        return doc ? { ...ref(doc), body: doc.body } : null;
      }),
    list: (filter) => journal.typedStep(`artifact list:${filter?.prefix ?? ""}`, () => d.store.documents.list(record.id, filter ?? {}).map(ref)),
  };
}
