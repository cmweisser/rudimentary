import { describe, expect, it } from "vitest";
import { samples } from "../src/app/sample.ts";
import type { Json } from "../src/core/json.ts";
import { z } from "../src/sdk/index.ts";

const of = (s: z.ZodType) => samples(z.toJSONSchema(s, { io: "input" }) as Json, 20);

describe("samples: one value per branch", () => {
  it("every enum value, both booleans, empty and filled arrays", () => {
    expect(of(z.enum(["a", "b"]))).toEqual(["a", "b"]);
    expect(of(z.boolean())).toEqual([true, false]);
    expect(of(z.array(z.string()))).toEqual([[], ["x"]]);
    expect(of(z.array(z.string()).min(2))).toEqual([["x", "x"]]);
  });

  it("object fields vary one at a time around a base, optional ones left out first", () => {
    expect(of(z.object({ v: z.enum(["ok", "no"]), n: z.string().optional() }))).toEqual([{ v: "ok" }, { v: "no" }, { v: "ok", n: "x" }]);
  });

  it("a default comes first, then examples, so code that switches on content is reached", () => {
    expect(of(z.string().default("d").meta({ examples: ["15 items", "12 items"] }))).toEqual(["d", "15 items", "12 items", "x"]);
  });

  it("each branch of a union", () => {
    expect(of(z.union([z.object({ ok: z.literal(true) }), z.object({ error: z.string() })]))).toEqual([{ ok: true }, { error: "x" }]);
  });
});
