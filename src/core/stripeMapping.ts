import type { SubStatus, SubscriptionSnapshot } from "./types.ts";

const STATUSES: SubStatus[] = ["incomplete", "incomplete_expired", "trialing", "active", "past_due", "canceled", "unpaid", "paused"];

/** The subset of a Stripe Subscription object (API 2025+ shape) this app reads. */
export interface StripeSubscriptionJson {
  id: string;
  object?: "subscription";
  customer: string | { id: string };
  status: string;
  cancel_at_period_end: boolean;
  metadata?: Record<string, string> | null;
  items: {
    data: Array<{
      quantity?: number | null;
      current_period_start: number;
      current_period_end: number;
      price: { id: string; unit_amount: number | null; currency: string };
    }>;
  };
}

/**
 * Maps a Stripe subscription to the app's snapshot. Since API version 2025-03-31 the billing
 * period lives on the subscription item, not the subscription, so it is read from there.
 * This app sells one price per subscription; anything else is rejected loudly.
 */
export function snapshotFromStripe(sub: StripeSubscriptionJson): SubscriptionSnapshot {
  if (sub.items.data.length !== 1) throw new Error(`Subscription ${sub.id} has ${sub.items.data.length} items; expected 1`);
  const item = sub.items.data[0]!;
  if (!STATUSES.includes(sub.status as SubStatus)) throw new Error(`Unknown subscription status ${sub.status}`);
  return {
    id: sub.id,
    customerId: typeof sub.customer === "string" ? sub.customer : sub.customer.id,
    status: sub.status as SubStatus,
    quantity: item.quantity ?? 1,
    priceId: item.price.id,
    unitAmount: item.price.unit_amount ?? 0,
    currency: item.price.currency,
    currentPeriodStart: item.current_period_start,
    currentPeriodEnd: item.current_period_end,
    cancelAtPeriodEnd: sub.cancel_at_period_end,
    workspaceId: sub.metadata?.workspace_id ?? null,
  };
}
