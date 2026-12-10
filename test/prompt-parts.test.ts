import { describe, expect, it } from "vitest";
import { joinPrompts, promptParts, promptText, renderParts, renderPrompt } from "../src/sdk/index.ts";

describe("prompts with parts", () => {
  const tpl = "Read {{brief}}.{{#extra}} Also {{extra}}.{{/extra}}{{^extra}} Nothing else.{{/extra}}\n";

  it("renders the same text as renderPrompt, the template's text and each value told apart", () => {
    for (const extra of ["the plan", null]) {
      const vars = { brief: "/w/brief.md", extra };
      const p = renderParts("t", tpl, { brief: { value: "/w/brief.md", source: "file brief.md" }, extra });
      expect(promptText(p)).toBe(renderPrompt(tpl, vars));
    }
    expect(renderParts("t", tpl, { brief: { value: "/w/brief.md", source: "file brief.md" }, extra: "the plan" }).parts).toEqual([
      { text: "Read ", template: "t" },
      { text: "/w/brief.md", template: "t", var: "brief", source: "file brief.md" },
      { text: ". Also ", template: "t" },
      { text: "the plan", template: "t", var: "extra" },
      { text: ".\n", template: "t" },
    ]);
  });

  it("throws on a missing value, like renderPrompt", () => {
    expect(() => renderParts("t", "{{a}} and {{b}}", { a: "x" })).toThrow(/no value for \{\{b\}\}/);
    expect(() => renderParts("t", "{{#a}}x{{/a}}", {})).toThrow(/no value for \{\{a\}\}/);
  });

  it("joins prompts and plain text; plain text is one part with no template", () => {
    const p = joinPrompts(renderParts("a", "A {{x}}", { x: 1 }), "\n---\n", renderParts("b", "B", {}));
    expect(promptText(p)).toBe("A 1\n---\nB");
    expect(promptParts(p).map((x) => x.template ?? null)).toEqual(["a", "a", null, "b"]);
    expect(promptParts("hi")).toEqual([{ text: "hi" }]);
  });

  it("is its text where a string is expected, and plain JSON", () => {
    const p = renderParts("t", "Hi {{x}}", { x: "you" });
    // eslint-disable-next-line @typescript-eslint/no-base-to-string, @typescript-eslint/restrict-template-expressions -- what this test is about
    expect(`${p}!`).toBe("Hi you!");
    // eslint-disable-next-line @typescript-eslint/no-base-to-string, @typescript-eslint/restrict-plus-operands -- what this test is about
    expect("> " + p).toBe("> Hi you");
    expect(JSON.parse(JSON.stringify(p))).toEqual({ parts: [{ text: "Hi ", template: "t" }, { text: "you", template: "t", var: "x" }] });
  });
});
