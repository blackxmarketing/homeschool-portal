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

  it("switches early when the kid is done with the first class (from the button, or right after the last check-off)", () => {
    const t0 = 1_000_000;
    const early = applyMia(newTimer(t0), "switch", t0 + 6 * MIN, undefined, { early: true }).state;
    expect(early).toMatchObject({ pause: { type: "switch" }, switchedAt: t0 + 6 * MIN, leftMs: 24 * MIN });
    // Paused on the next-activity card after a check-off: it becomes the switch card, time still stopped.
    const next = applyMia(newTimer(t0), "next", t0 + 8 * MIN).state;
    const sw = applyMia(next, "switch", t0 + 9 * MIN, undefined, { early: true }).state;
    expect(sw).toMatchObject({ pause: { type: "switch" }, leftMs: 22 * MIN, endAt: null });
  });
});
