import type { SeatPreview, SubscriptionSnapshot } from "./types.ts";

/**
 * The slice of Stripe this app calls. Two implementations:
 * - providers/stripeProvider.ts talks to the real Stripe API (needs STRIPE_SECRET_KEY, not run in tests);
 * - fakes/fakeStripe.ts is an offline simulator used by the tests and the demo.
 */
export interface BillingProvider {
  readonly mode: "stripe" | "simulator";
  createCustomer(p: { workspaceId: string; email: string; name: string }, idempotencyKey: string): Promise<{ id: string }>;
  createCheckoutSession(
    p: { customerId: string; workspaceId: string; quantity: number; successUrl: string; cancelUrl: string },
    idempotencyKey: string,
  ): Promise<{ id: string; url: string }>;
  getSubscription(id: string): Promise<SubscriptionSnapshot>;
  /**
   * Changes the seat count. Increases are invoiced now and only applied if that invoice is paid
   * (Stripe's payment_behavior=pending_if_incomplete); decreases are applied with no proration.
   */
  updateSeats(subscriptionId: string, quantity: number, idempotencyKey: string): Promise<SubscriptionSnapshot>;
  previewSeats(subscriptionId: string, quantity: number): Promise<SeatPreview>;
  setCancelAtPeriodEnd(subscriptionId: string, cancel: boolean, idempotencyKey: string): Promise<SubscriptionSnapshot>;
  createPortalSession(customerId: string, returnUrl: string): Promise<{ url: string }>;
}

/** Verifies a webhook body against its Stripe-Signature header and returns the parsed event; rejects if it doesn't match. */
export type WebhookVerifier = (rawBody: string, signatureHeader: string) => Promise<StripeEventLike>;

/** The fields of a Stripe event this app reads. */
export interface StripeEventLike {
  id: string;
  type: string;
  created: number;
  data: { object: Record<string, unknown> };
}

export interface Clock {
  /** Unix seconds. */
  now(): number;
}

export class SystemClock implements Clock {
  now() {
    return Math.floor(Date.now() / 1000);
  }
}
