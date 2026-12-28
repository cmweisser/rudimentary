// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
/**
 * Reads a unified diff (`git diff`, `gh pr diff`) line by line, so the review
 * page can show it file by file and anchor comments to code. Every line of
 * the text gets an entry: comments still point at lines of the document, and
 * this says which file and which line of it they are.
 */

export type DiffLineKind = "meta" | "hunk" | "add" | "del" | "ctx" | "note";

export interface DiffLineInfo {
  kind: DiffLineKind;
  /** Index into `files`; -1 before the first file. */
  file: number;
  /** Line numbers in the old and the new version, where the line exists there. */
  old: number | null;
  new: number | null;
}

export interface DiffFile {
  path: string;
  /** The path before a rename. */
  from: string | null;
  status: "added" | "deleted" | "renamed" | "modified";
  /** 1-based lines of the diff text this file's part spans, inclusive. */
  first: number;
  last: number;
  adds: number;
  dels: number;
  binary: boolean;
}

function unquote(p: string): string {
  return p.startsWith('"') && p.endsWith('"') ? p.slice(1, -1).replace(/\\(.)/g, "$1") : p;
}

function strip(p: string, prefix: string): string {
  const u = unquote(p.trim());
  return u.startsWith(prefix) ? u.slice(prefix.length) : u;
}

export function parseUnifiedDiff(lines: string[]): { files: DiffFile[]; info: DiffLineInfo[] } {
  const files: DiffFile[] = [];
  const info: DiffLineInfo[] = [];
  let cur: DiffFile | undefined;
  let inHunk = false;
  let oldN = 0;
  let newN = 0;
  lines.forEach((text, i) => {
    const n = i + 1;
    const fileIx = files.length - 1;
    if (text.startsWith("diff --git ")) {
      const m = /^diff --git (?:"?a\/)(.+?)"? (?:"?b\/)(.+?)"?$/.exec(text);
      cur = { path: m?.[2] ?? text.slice(11), from: null, status: "modified", first: n, last: n, adds: 0, dels: 0, binary: false };
      files.push(cur);
      inHunk = false;
      info.push({ kind: "meta", file: files.length - 1, old: null, new: null });
      return;
    }
    if (cur) cur.last = n;
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(text);
    if (hunk && cur) {
      inHunk = true;
      oldN = Number(hunk[1]);
      newN = Number(hunk[2]);
      info.push({ kind: "hunk", file: fileIx, old: null, new: null });
      return;
    }
    if (!inHunk || !cur) {
      if (cur) {
        if (text.startsWith("new file mode")) cur.status = "added";
        else if (text.startsWith("deleted file mode")) cur.status = "deleted";
        else if (text.startsWith("rename from ")) {
          cur.status = "renamed";
          cur.from = text.slice(12);
        } else if (text.startsWith("rename to ")) cur.path = text.slice(10);
        else if (text.startsWith("+++ ") && !text.startsWith("+++ /dev/null")) cur.path = strip(text.slice(4), "b/");
        else if (text.startsWith("--- ") && cur.status === "deleted") cur.path = strip(text.slice(4), "a/");
        else if (text.startsWith("Binary files ")) cur.binary = true;
      }
      info.push({ kind: "meta", file: fileIx, old: null, new: null });
      return;
    }
    if (text.startsWith("+")) {
      cur.adds++;
      info.push({ kind: "add", file: fileIx, old: null, new: newN++ });
    } else if (text.startsWith("-")) {
      cur.dels++;
      info.push({ kind: "del", file: fileIx, old: oldN++, new: null });
    } else if (text.startsWith("\\")) {
      info.push({ kind: "note", file: fileIx, old: null, new: null });
    } else {
      info.push({ kind: "ctx", file: fileIx, old: oldN++, new: newN++ });
    }
  });
  return { files, info };
}

/**
 * Where lines `start`..`end` of the diff text are in the code: the file, the
 * side (old when every line is a removed one, else new) and that side's first
 * and last line numbers. Null when the range has no code line or spans files.
 */
export function codeAnchor(
  parsed: { files: DiffFile[]; info: DiffLineInfo[] },
  start: number,
  end: number,
): { file: string; side: "old" | "new"; line: number; endLine: number } | null {
  const range = parsed.info.slice(start - 1, end).filter((l) => l.kind === "add" || l.kind === "del" || l.kind === "ctx");
  const first = range[0];
  const file = first ? parsed.files[first.file] : undefined;
  if (!first || !file || range.some((l) => l.file !== first.file)) return null;
  const side = range.every((l) => l.kind === "del") ? "old" : "new";
  const nums = range.map((l) => (side === "old" ? l.old : l.new)).filter((x): x is number => x !== null);
  const line = nums[0];
  const endLine = nums[nums.length - 1];
  if (line === undefined || endLine === undefined) return null;
  return { file: file.path, side, line, endLine };
}
