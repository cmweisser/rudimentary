import { describe, expect, it } from "vitest";
import { kindOf, looksLikeMarkdown, parseJson } from "../ui/src/sniff.ts";

describe("telling JSON, markdown and plain text apart", () => {
  it("parses a string holding a JSON object or array, and nothing else", () => {
    expect(parseJson(' {"a": 1} ')).toEqual({ a: 1 });
    expect(parseJson("[1, 2]")).toEqual([1, 2]);
    expect(parseJson("42")).toBeUndefined();
    expect(parseJson("{not json}")).toBeUndefined();
    expect(parseJson("{ a sentence in braces }")).toBeUndefined();
  });

  it("calls text markdown by its structure, not by one stray character", () => {
    expect(looksLikeMarkdown("# Plan\n\ndo it")).toBe(true);
    expect(looksLikeMarkdown("| a | b |\n|---|---|\n| 1 | 2 |")).toBe(true);
    expect(looksLikeMarkdown("- one\n- two")).toBe(true);
    expect(looksLikeMarkdown("```ts\nx\n```")).toBe(true);
    expect(looksLikeMarkdown("see **this** and `that`")).toBe(true);
    expect(looksLikeMarkdown("2 * 3 = 6")).toBe(false);
    expect(looksLikeMarkdown("- just one dash")).toBe(false);
    expect(looksLikeMarkdown("plain words")).toBe(false);
  });

  it("treats a value that is not a string as JSON", () => {
    expect(kindOf({ a: 1 }).kind).toBe("json");
    expect(kindOf(null).kind).toBe("json");
    expect(kindOf('{"a":1}')).toEqual({ kind: "json", json: { a: 1 } });
    expect(kindOf("## Heading").kind).toBe("markdown");
    expect(kindOf("hello").kind).toBe("text");
  });
});
