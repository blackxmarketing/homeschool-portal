import { describe, expect, it } from "vitest";
import { applyMia, MiaRuleError, newTimer } from "@/lib/miaTimer";

describe("switching classes halfway (Language Arts)", () => {
  const MIN = 60 * 1000;
  it("stops at 15 minutes once, and Start goes on with the second class", () => {
    const t0 = 1_000_000;
    const s = newTimer(t0);
    expect(() => applyMia(s, "switch", t0 + 10 * MIN)).toThrow(MiaRuleError);
    const stopped = applyMia(s, "switch", t0 + 15 * MIN).state;
    expect(stopped).toMatchObject({ pause: { type: "switch" }, endAt: null, switchedAt: t0 + 15 * MIN });
    expect(stopped.leftMs).toBe(15 * MIN);
    // Start: the second 15 minutes run.
    const going = applyMia(stopped, "start", t0 + 16 * MIN).state;
    expect(going).toMatchObject({ pause: null, endAt: t0 + 31 * MIN });
    // Only once.
    expect(applyMia(going, "switch", t0 + 20 * MIN).state).toBe(going);
  });
});
