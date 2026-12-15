import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { addMonths, planSeatChange, prorate } from "./seats.ts";
import { snapshotFromStripe } from "./stripeMapping.ts";

const utc = (y: number, m: number, d: number, h = 17) => Date.UTC(y, m - 1, d, h) / 1000;
const iso = (t: number) => new Date(t * 1000).toISOString().slice(0, 10);

describe("planSeatChange", () => {
  it("accepts increases and decreases down to the seats in use", () => {
    expect(planSeatChange(5, 3, 8)).toEqual({ direction: "increase", from: 5, to: 8 });
    expect(planSeatChange(5, 3, 3)).toEqual({ direction: "decrease", from: 5, to: 3 });
  });

  it.each([
    [2.5, 400, "invalid_quantity"],
    ["4", 400, "invalid_quantity"],
    [0, 400, "invalid_quantity"],
    [501, 400, "invalid_quantity"],
    [5, 409, "no_change"],
    [2, 409, "below_used"],
  ])("rejects %j with %i %s", (requested, status, code) => {
    expect(() => planSeatChange(5, 3, requested)).toThrow(expect.objectContaining({ status, code }));
  });

  it("says how many members to remove", () => {
    expect(() => planSeatChange(5, 4, 2)).toThrow("Remove 2 members before going down to 2.");
    expect(() => planSeatChange(5, 4, 3)).toThrow("Remove 1 member before going down to 3.");
  });
});

describe("prorate", () => {
  const start = utc(2026, 12, 1);
  const end = utc(2027, 1, 1);
  it("charges the share of the period that is left", () => {
    const half = start + (end - start) / 2;
    expect(prorate(1200, 2, start, end, half)).toBe(1200);
    expect(prorate(1200, 1, start, end, start)).toBe(1200);
    expect(prorate(1200, 1, start, end, end)).toBe(0);
    expect(prorate(1200, 1, start, end, end + 999)).toBe(0);
  });

  it("stays between nothing and the full price", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 100_000 }), fc.integer({ min: 1, max: 500 }), fc.integer({ min: 0, max: end - start }), (unit, seats, off) => {
        const v = prorate(unit, seats, start, end, start + off);
        expect(Number.isInteger(v)).toBe(true);
        expect(v).toBeGreaterThanOrEqual(0);
        expect(v).toBeLessThanOrEqual(unit * seats);
      }),
    );
  });
});

describe("addMonths", () => {
  it("keeps the anchor day and clamps to the end of short months", () => {
    const jan31 = utc(2027, 1, 31);
    expect([1, 2, 3, 4].map((n) => iso(addMonths(jan31, n)))).toEqual(["2027-02-28", "2027-03-31", "2027-04-30", "2027-05-31"]);
    expect(iso(addMonths(utc(2028, 1, 31), 1))).toBe("2028-02-29");
    expect(iso(addMonths(utc(2026, 12, 1), 1))).toBe("2027-01-01");
  });

  it("keeps the time of day", () => {
    const t = utc(2026, 12, 15, 9);
    expect(addMonths(t, 1) - utc(2027, 1, 15, 9)).toBe(0);
  });
});

describe("snapshotFromStripe", () => {
  const base = {
    id: "sub_1",
    customer: "cus_1",
    status: "active",
    cancel_at_period_end: false,
    metadata: { workspace_id: "ws_1" },
    items: { data: [{ quantity: 4, current_period_start: 10, current_period_end: 20, price: { id: "price_1", unit_amount: 1200, currency: "usd" } }] },
  };
  it("reads the billing period from the subscription item", () => {
    expect(snapshotFromStripe(base)).toEqual({
      id: "sub_1",
      customerId: "cus_1",
      status: "active",
      quantity: 4,
      priceId: "price_1",
      unitAmount: 1200,
      currency: "usd",
      currentPeriodStart: 10,
      currentPeriodEnd: 20,
      cancelAtPeriodEnd: false,
      workspaceId: "ws_1",
    });
    expect(snapshotFromStripe({ ...base, customer: { id: "cus_2" } }).customerId).toBe("cus_2");
  });

  it("refuses shapes it does not understand", () => {
    expect(() => snapshotFromStripe({ ...base, items: { data: [] } })).toThrow("expected 1");
    expect(() => snapshotFromStripe({ ...base, status: "frozen" })).toThrow("Unknown subscription status");
  });
});
