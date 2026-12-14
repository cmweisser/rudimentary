import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** docs/api.md must mention everything the sdk exports, so it cannot fall behind silently. */
describe("docs/api.md", () => {
  const sdk = readFileSync(new URL("../src/sdk/index.ts", import.meta.url), "utf8");
  const doc = readFileSync(new URL("../docs/api.md", import.meta.url), "utf8");
  const blocks = [...sdk.matchAll(/export\s+(?:type\s+)?\{([^}]*)\}/g)].map((m) => m[1] ?? "");
  const names = blocks
    .flatMap((b) => b.split(","))
    .map((n) => n.trim().split(/\s+as\s+/).pop() ?? "")
    .filter(Boolean);

  it("finds the sdk's exports", () => {
    expect(names.length).toBeGreaterThan(20);
  });

  it("api.md states the in-flight policy", () => {
    expect(doc).toMatch(/^#+ Changing a workflow with routines in flight$/m);
    expect(doc.split("### Changing a workflow with routines in flight")[1]?.split("\n## ")[0]).toContain("non-deterministic replay");
  });

  it.each(names)("describes %s", (name) => {
    expect(doc).toContain(`\`${name}`);
  });
});
