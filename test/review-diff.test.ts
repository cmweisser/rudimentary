import { describe, expect, it } from "vitest";
import { pulls } from "../src/modules/github/index.ts";
import { codeAnchor, parseUnifiedDiff } from "../ui/src/unified-diff.ts";

const DIFF = [
  "diff --git a/src/a.ts b/src/a.ts", // 1
  "index 111..222 100644", // 2
  "--- a/src/a.ts", // 3
  "+++ b/src/a.ts", // 4
  "@@ -10,4 +10,4 @@ export function a() {", // 5
  " const x = 1;", // 6  old 10 new 10
  "-const y = 2;", // 7  old 11
  "+const y = 3;", // 8  new 11
  "--- not a header inside a hunk", // 9 old 12 (a removed line starting with "--")
  " return x;", // 10 old 13 new 12
  "diff --git a/docs/new.md b/docs/new.md", // 11
  "new file mode 100644", // 12
  "--- /dev/null", // 13
  "+++ b/docs/new.md", // 14
  "@@ -0,0 +1,2 @@", // 15
  "+# New", // 16 new 1
  "+text", // 17 new 2
  "\\ No newline at end of file", // 18
  "diff --git a/old.txt b/renamed.txt", // 19
  "similarity index 100%", // 20
  "rename from old.txt", // 21
  "rename to renamed.txt", // 22
  "diff --git a/img.png b/img.png", // 23
  "Binary files a/img.png and b/img.png differ", // 24
];

describe("unified diffs in the review page", () => {
  const parsed = parseUnifiedDiff(DIFF);

  it("splits a diff into files with their status, counts and spans", () => {
    expect(parsed.files.map((f) => [f.path, f.status, f.adds, f.dels, f.first, f.last])).toEqual([
      ["src/a.ts", "modified", 1, 2, 1, 10],
      ["docs/new.md", "added", 2, 0, 11, 18],
      ["renamed.txt", "renamed", 0, 0, 19, 22],
      ["img.png", "modified", 0, 0, 23, 24],
    ]);
    expect(parsed.files[2]?.from).toBe("old.txt");
    expect(parsed.files[3]?.binary).toBe(true);
    expect(parsed.info).toHaveLength(DIFF.length);
  });

  it("numbers each code line on its side, and reads ---/+++ inside a hunk as code", () => {
    const at = (n: number) => parsed.info[n - 1];
    expect(at(6)).toMatchObject({ kind: "ctx", old: 10, new: 10 });
    expect(at(7)).toMatchObject({ kind: "del", old: 11, new: null });
    expect(at(8)).toMatchObject({ kind: "add", old: null, new: 11 });
    expect(at(9)).toMatchObject({ kind: "del", old: 12 });
    expect(at(10)).toMatchObject({ kind: "ctx", old: 13, new: 12 });
    expect(at(17)).toMatchObject({ kind: "add", new: 2, file: 1 });
    expect(at(18)?.kind).toBe("note");
  });

  it("anchors a selection to the file and its line numbers", () => {
    expect(codeAnchor(parsed, 8, 8)).toEqual({ file: "src/a.ts", side: "new", line: 11, endLine: 11 });
    expect(codeAnchor(parsed, 7, 7)).toEqual({ file: "src/a.ts", side: "old", line: 11, endLine: 11 });
    // Mixed: the new side, from the first line that has one.
    expect(codeAnchor(parsed, 7, 10)).toEqual({ file: "src/a.ts", side: "new", line: 11, endLine: 12 });
    expect(codeAnchor(parsed, 16, 17)).toEqual({ file: "docs/new.md", side: "new", line: 1, endLine: 2 });
    expect(codeAnchor(parsed, 10, 16)).toBeNull(); // spans two files
    expect(codeAnchor(parsed, 1, 5)).toBeNull(); // headers only
  });
});

describe("pulls.diff", () => {
  const exec = (stdout: string) => ({ exec: () => Promise.resolve({ code: 0, stdout, stderr: "" }) });

  it("returns the whole diff when it fits", async () => {
    const r = await pulls.diff(exec(`${DIFF.join("\n")}\n`), "https://github.com/o/r/pull/1");
    expect(r).toEqual({ diff: DIFF.join("\n"), files: 4, truncated: false });
  });

  it("cuts a long diff at the last whole file that fits", async () => {
    const r = await pulls.diff(exec(DIFF.join("\n")), "https://github.com/o/r/pull/1", { maxLines: 15 });
    expect(r.truncated).toBe(true);
    expect(r.files).toBe(1);
    expect(r.diff.split("\n")).toEqual(DIFF.slice(0, 10));
  });
});
