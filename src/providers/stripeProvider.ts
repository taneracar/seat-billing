// The real Stripe adapter. Compiled and type-checked in CI, but NOT exercised against the Stripe API
// in this repo (no account or key was used). Needs STRIPE_SECRET_KEY (sk_test_...), STRIPE_PRICE_ID
// and STRIPE_WEBHOOK_SECRET; see the README.
import Stripe from "stripe";
import { CardDeclinedError } from "../core/billing.ts";
import type { BillingProvider, StripeEventLike, WebhookVerifier } from "../core/ports.ts";
import { snapshotFromStripe, type StripeSubscriptionJson } from "../core/stripeMapping.ts";
import type { SeatPreview, SubscriptionSnapshot } from "../core/types.ts";

export class StripeProvider implements BillingProvider {
  readonly mode = "stripe" as const;
  private readonly stripe: Stripe;

  private readonly priceId: string;
  constructor(secretKey: string, priceId: string) {
    this.priceId = priceId;
    this.stripe = new Stripe(secretKey, { maxNetworkRetries: 2 });
  }

  async createCustomer(p: { workspaceId: string; email: string; name: string }, idempotencyKey: string) {
    const c = await this.stripe.customers.create(
      { email: p.email || undefined, name: p.name, metadata: { workspace_id: p.workspaceId } },
      { idempotencyKey },
    );
    return { id: c.id };
  }

  async createCheckoutSession(
    p: { customerId: string; workspaceId: string; quantity: number; successUrl: string; cancelUrl: string },
    idempotencyKey: string,
  ) {
    const s = await this.stripe.checkout.sessions.create(
      {
        mode: "subscription",
        customer: p.customerId,
        client_reference_id: p.workspaceId,
        line_items: [{ price: this.priceId, quantity: p.quantity }],
        subscription_data: { metadata: { workspace_id: p.workspaceId } },
        success_url: p.successUrl,
        cancel_url: p.cancelUrl,
      },
      { idempotencyKey },
    );
    if (!s.url) throw new Error("Stripe returned a checkout session without a URL");
    return { id: s.id, url: s.url };
  }

  async getSubscription(id: string): Promise<SubscriptionSnapshot> {
    const sub = await this.stripe.subscriptions.retrieve(id);
    return snapshotFromStripe(sub as unknown as StripeSubscriptionJson);
  }

  async updateSeats(subscriptionId: string, quantity: number, idempotencyKey: string): Promise<SubscriptionSnapshot> {
    const current = await this.stripe.subscriptions.retrieve(subscriptionId);
    const item = current.items.data[0];
    if (!item) throw new Error(`Subscription ${subscriptionId} has no items`);
    const increase = quantity > (item.quantity ?? 1);
    try {
      const sub = await this.stripe.subscriptions.update(
        subscriptionId,
        {
          items: [{ id: item.id, quantity }],
          // Charge the difference now and keep the old quantity if that charge fails;
          // decreases take effect without a credit.
          proration_behavior: increase ? "always_invoice" : "none",
          ...(increase ? { payment_behavior: "pending_if_incomplete" as const } : {}),
        },
        { idempotencyKey },
      );
      return snapshotFromStripe(sub as unknown as StripeSubscriptionJson);
    } catch (err) {
      if (err instanceof Stripe.errors.StripeCardError) throw new CardDeclinedError(err.message);
      throw err;
    }
  }

  async previewSeats(subscriptionId: string, quantity: number): Promise<SeatPreview> {
    const current = await this.stripe.subscriptions.retrieve(subscriptionId);
    const item = current.items.data[0];
    if (!item) throw new Error(`Subscription ${subscriptionId} has no items`);
    const increase = quantity > (item.quantity ?? 1);
    const preview = await this.stripe.invoices.createPreview({
      subscription: subscriptionId,
      subscription_details: {
        items: [{ id: item.id, quantity }],
        proration_behavior: increase ? "always_invoice" : "none",
      },
    });
    const unit = item.price.unit_amount ?? 0;
    return {
      quantity,
      amountDueNow: increase ? preview.amount_due : 0,
      nextInvoiceAmount: unit * quantity,
      nextInvoiceAt: item.current_period_end,
      currency: item.price.currency,
    };
  }

  async setCancelAtPeriodEnd(subscriptionId: string, cancel: boolean, idempotencyKey: string) {
    const sub = await this.stripe.subscriptions.update(subscriptionId, { cancel_at_period_end: cancel }, { idempotencyKey });
    return snapshotFromStripe(sub as unknown as StripeSubscriptionJson);
  }

  async createPortalSession(customerId: string, returnUrl: string) {
    const s = await this.stripe.billingPortal.sessions.create({ customer: customerId, return_url: returnUrl });
    return { url: s.url };
  }
}

/** Verifies webhooks with the official SDK (HMAC-SHA256 over the raw body, 5-minute tolerance). */
export function stripeVerifier(webhookSecret: string): WebhookVerifier {
  // The key is never used for a request here: verification is local.
  const stripe = new Stripe("sk_test_verification_only");
  // The async variant uses Web Crypto, so the same check runs in Node and in the browser demo.
  return async (rawBody, signature) =>
    (await stripe.webhooks.constructEventAsync(rawBody, signature, webhookSecret)) as unknown as StripeEventLike;
}
