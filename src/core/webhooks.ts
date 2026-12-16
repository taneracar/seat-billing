import type { Store } from "../store/store.ts";
import { applySnapshot, markPaymentFailed } from "./entitlement.ts";
import type { BillingProvider, Clock, StripeEventLike, WebhookVerifier } from "./ports.ts";
import type { BillingRecord, EventOutcome, SubscriptionSnapshot } from "./types.ts";

const SUBSCRIPTION_EVENTS = new Set([
  "customer.subscription.created",
  "customer.subscription.updated",
  "customer.subscription.deleted",
  "customer.subscription.paused",
  "customer.subscription.resumed",
]);
const INVOICE_EVENTS = new Set(["invoice.paid", "invoice.payment_failed"]);

export interface WebhookResult {
  status: 200 | 400 | 500;
  outcome: EventOutcome;
  detail: string;
}

/**
 * Handles Stripe webhooks. Three rules make it safe against how Stripe actually delivers:
 * 1. Verify the signature on the raw body before reading anything (400 otherwise).
 * 2. Skip event ids already handled: Stripe delivers at least once, so duplicates are normal.
 * 3. Never trust the payload's copy of the subscription. Stripe does not guarantee order, so an
 *    older "updated" event can arrive after a newer one; fetching the subscription fresh makes
 *    every event converge on the same, current state whatever order they come in.
 * A failure while applying returns 500 and records nothing as handled, so Stripe retries it.
 */
export class WebhookProcessor {
  private readonly d: { verify: WebhookVerifier; store: Store; provider: BillingProvider; clock: Clock };
  constructor(d: { verify: WebhookVerifier; store: Store; provider: BillingProvider; clock: Clock }) {
    this.d = d;
  }

  async handle(rawBody: string, signature: string | null): Promise<WebhookResult> {
    const { store, clock } = this.d;
    const receivedAt = clock.now();
    if (!signature) {
      return this.done({ eventId: null, type: "unknown", receivedAt }, { status: 400, outcome: "rejected", detail: "Missing Stripe-Signature header" });
    }
    let event: StripeEventLike;
    try {
      event = await this.d.verify(rawBody, signature);
    } catch {
      return this.done({ eventId: null, type: "unknown", receivedAt }, { status: 400, outcome: "rejected", detail: "Signature verification failed" });
    }
    const meta = { eventId: event.id, type: event.type, receivedAt };
    if (store.hasHandled(event.id)) {
      return this.done(meta, { status: 200, outcome: "duplicate", detail: "Already handled; skipped" });
    }
    let result: WebhookResult;
    try {
      result = await this.apply(event);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      return this.done(meta, { status: 500, outcome: "failed", detail: `${detail} (Stripe will retry)` });
    }
    return this.done(meta, result);
  }

  private done(meta: { eventId: string | null; type: string; receivedAt: number }, result: WebhookResult): WebhookResult {
    try {
      this.d.store.logWebhook({ ...meta, outcome: result.outcome, detail: result.detail });
    } catch {
      // A concurrent delivery of the same event got logged first (unique index). Applying twice
      // was harmless because applying is idempotent; record this one as the duplicate.
      this.d.store.logWebhook({ ...meta, outcome: "duplicate", detail: "Handled concurrently; skipped" });
      return { status: 200, outcome: "duplicate", detail: "Handled concurrently; skipped" };
    }
    return result;
  }

  private async apply(event: StripeEventLike): Promise<WebhookResult> {
    const obj = event.data.object;
    let subscriptionId: string | null = null;
    if (event.type === "checkout.session.completed") subscriptionId = str(obj.subscription);
    else if (SUBSCRIPTION_EVENTS.has(event.type)) subscriptionId = str(obj.id);
    else if (INVOICE_EVENTS.has(event.type)) subscriptionId = invoiceSubscriptionId(obj);
    else return { status: 200, outcome: "ignored", detail: "Event type not used" };

    if (!subscriptionId) return { status: 200, outcome: "ignored", detail: "No subscription on this event" };

    const snap = await this.d.provider.getSubscription(subscriptionId);
    const rec = this.d.store.findByCustomer(snap.customerId) ?? (snap.workspaceId ? this.d.store.getBilling(snap.workspaceId) : null);
    if (!rec) return { status: 200, outcome: "ignored", detail: `Unknown customer ${snap.customerId}` };
    if (!replaces(rec, snap)) {
      return { status: 200, outcome: "ignored", detail: `Stale subscription ${snap.id}; workspace is on ${rec.subscription?.id}` };
    }

    let next = applySnapshot(rec, snap, this.d.clock.now());
    // Only a failure that still matters starts the grace clock: a redelivered failure from a
    // period that has since been paid must not put a healthy workspace back into dunning.
    if (event.type === "invoice.payment_failed" && (snap.status === "past_due" || snap.status === "unpaid")) {
      next = markPaymentFailed(next, event.created);
    }
    this.d.store.saveBilling(next);
    return { status: 200, outcome: "applied", detail: `${snap.id} is ${snap.status}, ${snap.quantity} seats` };
  }
}

/** A workspace follows one subscription at a time; events for an older, ended one are ignored. */
function replaces(rec: BillingRecord, snap: SubscriptionSnapshot): boolean {
  const cur = rec.subscription;
  if (!cur || cur.id === snap.id) return true;
  return cur.status === "canceled" || cur.status === "incomplete_expired";
}

function str(v: unknown): string | null {
  if (typeof v === "string") return v;
  if (v && typeof v === "object" && typeof (v as { id?: unknown }).id === "string") return (v as { id: string }).id;
  return null;
}

/** Newer API versions put it under parent.subscription_details; older ones at the top level. */
function invoiceSubscriptionId(invoice: Record<string, unknown>): string | null {
  const parent = invoice.parent as { subscription_details?: { subscription?: unknown } } | null | undefined;
  return str(parent?.subscription_details?.subscription) ?? str(invoice.subscription);
}
