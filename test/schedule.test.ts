import { describe, expect, test } from "vitest";
import { nextAfter } from "../src/core/scheduler.ts";

describe("nextAfter", () => {
  test("an interval adds to the start", () => {
    expect(nextAfter({ every: "1h" }, Date.UTC(2026, 0, 1, 12))).toBe(Date.UTC(2026, 0, 1, 13));
  });

  test("a cron with a timezone reads its hours there", () => {
    // 06:00–22:00 São Paulo (UTC-3) is 09:00–01:00 UTC.
    const s = { cron: "0 6-22 * * *", timezone: "America/Sao_Paulo" };
    expect(new Date(nextAfter(s, Date.UTC(2026, 0, 1, 2, 30))).toISOString()).toBe("2026-01-01T09:00:00.000Z");
    expect(new Date(nextAfter(s, Date.UTC(2026, 0, 1, 0, 30))).toISOString()).toBe("2026-01-01T01:00:00.000Z");
    expect(new Date(nextAfter(s, Date.UTC(2026, 0, 1, 1, 0))).toISOString()).toBe("2026-01-01T09:00:00.000Z");
  });
});
