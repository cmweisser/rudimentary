import { describe, expect, it } from "vitest";
import { z } from "zod";
import type { JsonSchema } from "../ui/src/shapes.ts";
import { choices, convert, initialDraft, radioGrid, toggle } from "../ui/src/formvalues.ts";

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

describe("form radio grids", () => {
  const all = ["fix now", "file as ticket", "ignore"] as const;
  const schema = form({
    items: z
      .object({
        "1": z.enum(all).default("file as ticket").describe("1. Follow-up: retry the upload"),
        "2": z.enum(["file as ticket", "ignore"]).default("file as ticket").describe("2. Prevention: lint the config"),
        "3": z.enum(all),
      })
      .describe("What to do with each"),
    labelled: z.object({ a: z.union([z.literal("y").describe("Yes"), z.literal("n")]), b: z.enum(["n", "y"]) }),
  });
  const p = (k: string) => schema.properties?.[k] ?? {};

  it("is a row per property, labelled by its description or key, and a column per value, with each row's allowed subset", () => {
    expect(radioGrid(p("items"))).toEqual({
      columns: [
        { value: "fix now", label: "fix now" },
        { value: "file as ticket", label: "file as ticket" },
        { value: "ignore", label: "ignore" },
      ],
      rows: [
        { key: "1", label: "1. Follow-up: retry the upload", allowed: [...all] },
        { key: "2", label: "2. Prevention: lint the config", allowed: ["file as ticket", "ignore"] },
        { key: "3", label: "3", allowed: [...all] },
      ],
    });
  });

  it("takes the columns' order from the row with the most values, whatever the property order", () => {
    const grid = radioGrid(form({ g: z.object({ a: z.enum(["b", "c"]), b: z.enum(["a", "b", "c"]), c: z.enum(["d"]) }) }).properties?.["g"] ?? {});
    expect(grid?.columns.map((c) => c.value)).toEqual(["a", "b", "c", "d"]);
  });

  it("labels a column by a literal's description, wherever it is described", () => {
    expect(radioGrid(p("labelled"))?.columns).toEqual([
      { value: "y", label: "Yes" },
      { value: "n", label: "n" },
    ]);
  });

  it("is not a grid when any property is something else, or there is none", () => {
    const g = (shape: z.ZodRawShape) => radioGrid(form({ g: z.object(shape) }).properties?.["g"] ?? {});
    expect(g({ a: z.enum(["x"]), b: z.string() })).toBeUndefined();
    expect(g({ a: z.enum(["x"]), b: z.array(z.enum(["x"])) })).toBeUndefined();
    expect(g({ a: z.enum(["x"]), b: z.union([z.literal(1), z.literal(2)]) })).toBeUndefined();
    expect(g({})).toBeUndefined();
    expect(radioGrid(p("items").properties?.["1"] ?? {})).toBeUndefined();
  });

  it("starts each row at the initial value, else the property's default, and sends the object of chosen values", () => {
    const draft = initialDraft(schema, { items: { "2": "ignore" } });
    expect(draft["items"]).toEqual({ "1": "file as ticket", "2": "ignore", "3": "" });
    expect(convert(schema, { ...draft, labelled: { a: "y", b: "n" } })).toEqual({ items: { "1": "file as ticket", "2": "ignore" }, labelled: { a: "y", b: "n" } });
    expect(convert(schema, { items: { "1": "fix now", "2": "ignore", "3": "ignore" }, labelled: { a: "", b: "" } })).toEqual({
      items: { "1": "fix now", "2": "ignore", "3": "ignore" },
      labelled: {},
    });
  });
});
