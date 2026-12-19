import { afterEach, describe, expect, it } from "vitest";
import { blocks, defineConfig, defineModule, defineWorkflow, z } from "../src/sdk/index.ts";
import { runtime, until } from "./helpers.ts";

const Input = z.object({ topic: z.string(), secret: z.string() });
const Data = z.object({ seen: z.number().default(0), extra: z.string().optional(), answer: z.string().optional() });
type State = "work" | "ask" | "done";
const b = blocks<State, z.infer<typeof Input>, z.infer<typeof Data>>();

/** Breaks its contract four ways: an undeclared read (twice), an undeclared write, an unkept promise, and a decision without a reason. */
const sloppy = defineWorkflow({
  name: "sloppy", input: Input, data: Data, initial: "work",
  states: {
    work: b.state({
      contract: { reads: ["input.topic"], writes: ["seen"], exits: { worked: { to: "ask", label: "worked", ensures: z.object({ answer: z.string() }) } } },
      async run(ctx) {
        const s = ctx.input.secret + ctx.input.secret;
        await ctx.patch({ seen: s.length, extra: "x" });
        return ctx.exit("worked");
      },
    }),
    ask: b.decision({
      title: "Go on?",
      reason: () => "",
      options: { yes: { to: "done", consequence: "finishes" } },
    }),
    done: { terminal: true },
  },
});

const rts: ReturnType<typeof runtime>[] = [];
afterEach(async () => {
  for (const rt of rts.splice(0)) await rt.stop();
});
function boot(contracts?: "enforce" | "warn") {
  const rt = runtime(defineConfig({ modules: [defineModule({ name: "m", workflows: [sloppy] })] }), contracts ? { contracts } : {});
  rts.push(rt);
  rt.start();
  return rt;
}

describe("contract violations", () => {
  it("fail the state by default (tests, the explorer)", async () => {
    const rt = boot();
    const { id } = rt.engine.start("sloppy", { input: { topic: "t", secret: "s" } }, "test").routine;
    const r = await until(() => {
      const x = rt.store.routines.get(id);
      return x?.status === "failed" && x;
    }, "failed routine");
    expect(r.error).toContain("contract: state work reads input.secret");
  });

  it("in warn mode are recorded once each, and the run goes on", async () => {
    const rt = boot("warn");
    const { id } = rt.engine.start("sloppy", { input: { topic: "t", secret: "s" } }, "test").routine;
    const item = await until(() => rt.store.attention.list({ status: "open" }).find((a) => a.routineId === id), "decision");
    expect(item.body).toContain("gave no reason");
    rt.engine.answer(item.id, { decision: "yes", comment: "" }, "test");
    await until(() => rt.store.routines.get(id)?.status === "done", "done routine");
    expect(rt.store.routines.get(id)?.data).toMatchObject({ seen: 2, extra: "x" });
    const errors = rt.store.history.list(id, 100).filter((h) => h.kind === "error").map((h) => h.message);
    expect(errors).toHaveLength(4);
    expect(errors.join("\n")).toContain("reads input.secret");
    expect(errors.join("\n")).toContain("writes data.extra");
    expect(errors.join("\n")).toContain("leaves through worked, which promises");
    expect(errors.join("\n")).toContain("decision Go on?: the reason is empty");
    expect(errors.every((m) => m.startsWith("contract: ") && m.endsWith("(warn mode: the state went on)"))).toBe(true);
  });
});
