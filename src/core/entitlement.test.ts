import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { DAY, GRACE_DAYS, applySnapshot, entitlementFor, markPaymentFailed } from "./entitlement.ts";
import type { BillingRecord, SubStatus, SubscriptionSnapshot } from "./types.ts";

const NOW = 1_800_000_000;

function snap(over: Partial<SubscriptionSnapshot> = {}): SubscriptionSnapshot {
  return {
    id: "sub_1",
    customerId: "cus_1",
    status: "active",
    quantity: 5,
    priceId: "price_x",
    unitAmount: 1200,
    currency: "usd",
    currentPeriodStart: NOW - 10 * DAY,
    currentPeriodEnd: NOW + 20 * DAY,
    cancelAtPeriodEnd: false,
    workspaceId: "ws",
    ...over,
  };
}
function rec(sub: SubscriptionSnapshot | null, dunningStartedAt: number | null = null): BillingRecord {
  return { workspaceId: "ws", customerId: sub?.customerId ?? null, subscription: sub, dunningStartedAt };
}

describe("entitlementFor", () => {
  it("gives nothing without a subscription", () => {
    const e = entitlementFor(rec(null), 1, NOW);
    expect(e).toMatchObject({ access: "none", seatLimit: 0, canInvite: false, reason: "no_subscription" });
  });

  it.each<[SubStatus, string, string]>([
    ["active", "full", "active"],
    ["trialing", "full", "active"],
    ["unpaid", "read_only", "unpaid"],
    ["paused", "read_only", "paused"],
    ["incomplete", "none", "payment_incomplete"],
    ["incomplete_expired", "none", "payment_incomplete"],
    ["canceled", "none", "canceled"],
  ])("%s -> %s", (status, access, reason) => {
    expect(entitlementFor(rec(snap({ status })), 2, NOW)).toMatchObject({ access, reason });
  });

  it("allows invites only while a seat is free", () => {
    expect(entitlementFor(rec(snap({ quantity: 3 })), 2, NOW).canInvite).toBe(true);
    expect(entitlementFor(rec(snap({ quantity: 3 })), 3, NOW).canInvite).toBe(false);
  });

  it("flags a scheduled cancellation but keeps full access", () => {
    expect(entitlementFor(rec(snap({ cancelAtPeriodEnd: true })), 1, NOW)).toMatchObject({
      access: "full",
      reason: "cancels_at_period_end",
    });
  });

  it("keeps full use for the grace period after a failed payment, then locks to read-only", () => {
    const failedAt = NOW;
    const r = rec(snap({ status: "past_due" }), failedAt);
    const graceEndsAt = failedAt + GRACE_DAYS * DAY;
    expect(entitlementFor(r, 2, graceEndsAt - 1)).toMatchObject({ access: "grace", graceEndsAt, canInvite: true, canChangeSeats: false });
    expect(entitlementFor(r, 2, graceEndsAt)).toMatchObject({ access: "read_only", reason: "payment_failed_locked", canInvite: false });
  });

  it("counts grace from the stored failure time, never from now", () => {
    const r = rec(snap({ status: "past_due" }), NOW - 30 * DAY);
    expect(entitlementFor(r, 1, NOW).access).toBe("read_only");
  });
});

describe("applySnapshot / markPaymentFailed", () => {
  it("starts dunning when a subscription goes past_due and clears it when paid", () => {
    const pastDue = applySnapshot(rec(snap()), snap({ status: "past_due" }), NOW);
    expect(pastDue.dunningStartedAt).toBe(NOW);
    const later = applySnapshot(pastDue, snap({ status: "past_due" }), NOW + 3 * DAY);
    expect(later.dunningStartedAt).toBe(NOW);
    expect(applySnapshot(later, snap({ status: "active" }), NOW + 4 * DAY).dunningStartedAt).toBeNull();
  });

  it("keeps the earliest failure time", () => {
    const r = markPaymentFailed(rec(snap({ status: "past_due" }), NOW), NOW + DAY);
    expect(r.dunningStartedAt).toBe(NOW);
    expect(markPaymentFailed(r, NOW - DAY).dunningStartedAt).toBe(NOW - DAY);
  });

  const statusArb = fc.constantFrom<SubStatus>("active", "trialing", "past_due", "unpaid", "canceled", "incomplete", "paused");
  it("is idempotent: applying the same snapshot twice equals applying it once", () => {
    fc.assert(
      fc.property(statusArb, statusArb, fc.integer({ min: 0, max: 60 }), fc.option(fc.integer({ min: 0, max: 60 })), (a, b, t, d) => {
        const start = rec(snap({ status: a }), d === null ? null : NOW + d * DAY);
        const once = applySnapshot(start, snap({ status: b }), NOW + t * DAY);
        const twice = applySnapshot(once, snap({ status: b }), NOW + t * DAY + 5);
        expect(twice).toEqual(once);
      }),
    );
  });
});
