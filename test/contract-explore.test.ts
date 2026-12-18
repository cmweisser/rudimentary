import { describe, expect, it } from "vitest";
import { contractResearch, researchLane } from "../examples/contract-research.ts";
import { clean, exploreWorkflow, formatReport } from "../src/app/explore.ts";
import type { AnyWorkflow } from "../src/core/define.ts";

const wf = (w: unknown) => w as AnyWorkflow;

describe("contract explorer", () => {
  it("explores every state of a flow built from blocks", async () => {
    const t = Date.now();
    const reports = await exploreWorkflow(wf(contractResearch), { children: [wf(researchLane)] });
    console.log(formatReport(reports), `\n${String(Date.now() - t)}ms`);
    expect(clean(reports)).toBe(true);
  }, 120_000);
});
