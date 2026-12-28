import { describe, expect, it } from "vitest";
import { z } from "zod";
import type { JsonSchema } from "../ui/src/shapes.ts";
import { choices, convert, initialDraft, toggle } from "../ui/src/formvalues.ts";

/** The JSON schema the dashboard gets for a form, as the server writes it. */
function form(shape: z.ZodRawShape): JsonSchema {
  return z.toJSONSchema(z.object(shape)) as JsonSchema;
}

describe("form list fields", () => {
  const schema = form({
    repos: z.array(z.enum(["api", "web", "docs"])).min(1).describe("Which repos?"),
    checks: z.array(z.union([z.literal("lint").describe("Style only"), z.literal("test")])).default(["test"]),
    tags: z.array(z.string()),
    sizes: z.array(z.union([z.literal(1), z.literal(2)])),
  });
  const p = (k: string) => schema.properties?.[k] ?? {};

  it("offers checkboxes for a list of fixed string values, with each value's description, and a text box for other lists", () => {
    expect(choices(p("repos"))).toEqual([{ value: "api" }, { value: "web" }, { value: "docs" }]);
    expect(choices(p("checks"))).toEqual([{ value: "lint", description: "Style only" }, { value: "test" }]);
    expect(choices(p("tags"))).toBeUndefined();
    expect(choices(p("sizes"))).toBeUndefined();
    expect(choices(form({ one: z.enum(["a", "b"]) }).properties?.["one"] ?? {})).toBeUndefined();
  });

  it("pre-ticks the initial values and the default", () => {
    const draft = initialDraft(schema, { repos: ["web"] });
    expect(draft["repos"]).toBe("web");
    expect(draft["checks"]).toBe("test");
  });

  it("sends the ticked values as an array in the schema's order, and nothing when none is ticked", () => {
    const options = choices(p("repos")) ?? [];
    let repos = toggle("", options, "docs", true);
    repos = toggle(repos, options, "api", true);
    repos = toggle(repos, options, "web", true);
    repos = toggle(repos, options, "web", false);
    expect(convert(schema, { repos, checks: "", tags: "a\n b \n\n", sizes: "" })).toEqual({ repos: ["api", "docs"], tags: ["a", "b"] });
    const none = toggle(toggle(repos, options, "api", false), options, "docs", false);
    expect(none).toBe("");
    expect(convert(schema, { repos: none, checks: "", tags: "", sizes: "" })).toEqual({});
  });
});
