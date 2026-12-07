import { afterEach, describe, expect, it } from "vitest";
import { defineConfig, defineModule, defineWorkflow, z, type ArtifactRef } from "../src/sdk/index.ts";
import { runtime, until } from "./helpers.ts";

type Rt = ReturnType<typeof runtime>;
const open: Rt[] = [];
afterEach(async () => {
  for (const rt of open.splice(0)) await rt.stop().catch(() => undefined);
});

const files = new Map<string, string>([["/work/critique.md", "fix the tests"]]);

const wf = defineWorkflow({
  name: "arts",
  input: z.object({}),
  data: z.object({ refs: z.array(z.unknown()).default([]), seen: z.string().default(""), missing: z.string().default("") }),
  initial: "write",
  states: {
    write: {
      next: ["read"],
      async run(ctx) {
        const a = await ctx.artifacts.put("loop/critique", "first", { round: 1 });
        const b = await ctx.artifacts.put("loop/critique", "first", { round: 2 }); // same body: still a new version
        const c = await ctx.artifacts.putFile("loop/critique", "/work/critique.md", { round: 3 });
        await ctx.artifacts.put("other", "x");
        await ctx.patch({ refs: [a, b, c] });
        return "read";
      },
    },
    read: {
      next: ["done"],
      async run(ctx) {
        const v1 = await ctx.artifacts.get("loop/critique", 1);
        const latest = await ctx.artifacts.get("loop/critique");
        const listed = await ctx.artifacts.list({ prefix: "loop/" });
        const none = await ctx.artifacts.get("nothing");
        await ctx.patch({ seen: `${v1?.body ?? ""}|${latest?.body ?? ""}|${JSON.stringify(latest?.meta["round"])}|${listed.map((r) => r.version).join(",")}`, missing: none === null ? "null" : "found" });
        return "done";
      },
    },
    done: { terminal: true },
  },
});

describe("artifacts", () => {
  it("adds immutable versions with their writer and meta; files become artifacts; reads are journaled", async () => {
    const rt = runtime(defineConfig({ modules: [defineModule({ name: "t", workflows: [wf] })] }), {
      adapters: {
        fs: {
          exists: (p) => Promise.resolve(files.has(p)),
          readText: (p) => Promise.resolve(files.get(p) ?? ""),
          writeText: () => Promise.resolve(),
        },
      },
    });
    open.push(rt);
    rt.start();
    const { routine } = rt.engine.start("arts", { input: {} }, "test");
    const r = await until(() => (rt.store.routines.get(routine.id)?.status === "done" ? rt.store.routines.get(routine.id) : undefined), "done");
    const [a, b, c] = (r.data as unknown as { refs: ArtifactRef[] }).refs;
    expect([a?.version, b?.version, c?.version]).toEqual([1, 2, 3]);
    expect(a).toMatchObject({ state: "write", visit: 1, meta: { round: 1 } });
    expect(c?.meta).toMatchObject({ round: 3, file: "/work/critique.md" });
    expect(a?.sha256).toBe(b?.sha256);
    expect(a?.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(r.data).toMatchObject({ seen: "first|fix the tests|3|1,2,3", missing: "null" });
    // The store adds versions; the first one is as it was written.
    expect(rt.store.documents.get(routine.id, "loop/critique", 1)?.body).toBe("first");
  });
});
