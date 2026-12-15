import type { BillingRecord, Entitlement, SubscriptionSnapshot } from "./types.ts";

export const DAY = 86_400;
/** Days a workspace keeps full access after a renewal payment fails. */
export const GRACE_DAYS = 7;

/**
 * What a workspace may do right now. Pure: the same record and clock always give the same answer,
 * so access never depends on which webhook happened to arrive last.
 */
export function entitlementFor(rec: BillingRecord, seatsUsed: number, now: number): Entitlement {
  const sub = rec.subscription;
  const base = { seatsUsed, graceEndsAt: null as number | null };
  if (!sub) {
    return { ...base, access: "none", seatLimit: 0, canInvite: false, canChangeSeats: false, reason: "no_subscription" };
  }
  const seatLimit = sub.quantity;
  const roomLeft = seatsUsed < seatLimit;

  switch (sub.status) {
    case "trialing":
    case "active":
      return {
        ...base,
        access: "full",
        seatLimit,
        canInvite: roomLeft,
        canChangeSeats: true,
        reason: sub.cancelAtPeriodEnd ? "cancels_at_period_end" : "active",
      };
    case "past_due": {
      // Grace is counted from the first failure we saw, not from "now", so a late or
      // repeated webhook can never extend it.
      const started = rec.dunningStartedAt ?? now;
      const graceEndsAt = started + GRACE_DAYS * DAY;
      if (now < graceEndsAt) {
        return {
          ...base,
          access: "grace",
          seatLimit,
          canInvite: roomLeft,
          canChangeSeats: false,
          reason: "payment_failed_grace",
          graceEndsAt,
        };
      }
      return {
        ...base,
        access: "read_only",
        seatLimit,
        canInvite: false,
        canChangeSeats: false,
        reason: "payment_failed_locked",
        graceEndsAt,
      };
    }
    case "unpaid":
      return { ...base, access: "read_only", seatLimit, canInvite: false, canChangeSeats: false, reason: "unpaid" };
    case "paused":
      return { ...base, access: "read_only", seatLimit, canInvite: false, canChangeSeats: false, reason: "paused" };
    case "incomplete":
    case "incomplete_expired":
      return { ...base, access: "none", seatLimit: 0, canInvite: false, canChangeSeats: false, reason: "payment_incomplete" };
    case "canceled":
      return { ...base, access: "none", seatLimit: 0, canInvite: false, canChangeSeats: false, reason: "canceled" };
  }
}

/**
 * Folds a freshly fetched subscription into the stored record. Idempotent: applying the same
 * snapshot twice gives the same record, which is what makes duplicate webhooks harmless.
 */
export function applySnapshot(rec: BillingRecord, snap: SubscriptionSnapshot, observedAt: number): BillingRecord {
  let dunningStartedAt = rec.dunningStartedAt;
  if (snap.status === "active" || snap.status === "trialing" || snap.status === "canceled") dunningStartedAt = null;
  else if (snap.status === "past_due" || snap.status === "unpaid") dunningStartedAt = dunningStartedAt ?? observedAt;
  return { ...rec, customerId: snap.customerId, subscription: snap, dunningStartedAt };
}

/** Records the time of a failed payment. Keeps the earliest one, so redeliveries cannot move it. */
export function markPaymentFailed(rec: BillingRecord, failedAt: number): BillingRecord {
  const dunningStartedAt = rec.dunningStartedAt === null ? failedAt : Math.min(rec.dunningStartedAt, failedAt);
  return { ...rec, dunningStartedAt };
}
