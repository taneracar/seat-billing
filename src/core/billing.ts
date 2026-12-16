import type { Store } from "../store/store.ts";
import { applySnapshot, entitlementFor } from "./entitlement.ts";
import type { BillingProvider, Clock } from "./ports.ts";
import { MAX_SEATS, MIN_SEATS, planSeatChange } from "./seats.ts";
import { AppError, type Entitlement, type SeatPreview, type SubscriptionSnapshot } from "./types.ts";

/** Thrown by providers when the card is declined (Stripe: card_error, HTTP 402). */
export class CardDeclinedError extends Error {
  constructor(message = "Your card was declined.") {
    super(message);
  }
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Web Crypto rather than node:crypto, so the demo build can run this file in the browser. */
async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** The billing actions a workspace owner can take. Every write goes through the entitlement check. */
export class BillingService {
  private readonly d: { store: Store; provider: BillingProvider; clock: Clock; appUrl: string };
  constructor(d: { store: Store; provider: BillingProvider; clock: Clock; appUrl: string }) {
    this.d = d;
  }

  entitlement(workspaceId: string): Entitlement {
    const rec = this.record(workspaceId);
    return entitlementFor(rec, this.d.store.seatsUsed(workspaceId), this.d.clock.now());
  }

  async startCheckout(workspaceId: string, quantity: unknown): Promise<{ url: string }> {
    const { store, provider } = this.d;
    const rec = this.record(workspaceId);
    const sub = rec.subscription;
    if (sub && sub.status !== "canceled" && sub.status !== "incomplete_expired") {
      throw new AppError(409, "This workspace already has a subscription.", "already_subscribed");
    }
    if (typeof quantity !== "number" || !Number.isInteger(quantity) || quantity < MIN_SEATS || quantity > MAX_SEATS) {
      throw new AppError(400, `Seat count must be a whole number from ${MIN_SEATS} to ${MAX_SEATS}.`, "invalid_quantity");
    }
    const used = store.seatsUsed(workspaceId);
    if (quantity < used) throw new AppError(409, `${used} people are already in this workspace; buy at least ${used} seats.`, "below_used");

    let customerId = rec.customerId;
    if (!customerId) {
      // Create the customer before checkout and store it, so any webhook that arrives (in any
      // order) can be matched to this workspace by customer id.
      const owner = store.members(workspaceId).find((m) => m.role === "owner");
      const customer = await provider.createCustomer(
        { workspaceId, email: owner?.email ?? "", name: store.workspaceName(workspaceId) ?? workspaceId },
        `customer:${workspaceId}`,
      );
      customerId = customer.id;
      store.saveBilling({ ...rec, customerId });
    }
    const session = await provider.createCheckoutSession(
      {
        customerId,
        workspaceId,
        quantity,
        successUrl: `${this.d.appUrl}/?checkout=success`,
        cancelUrl: `${this.d.appUrl}/?checkout=canceled`,
      },
      `checkout:${workspaceId}:${crypto.randomUUID()}`,
    );
    return { url: session.url };
  }

  inviteMember(workspaceId: string, rawEmail: unknown) {
    const email = typeof rawEmail === "string" ? rawEmail.trim().toLowerCase() : "";
    if (!EMAIL.test(email)) throw new AppError(400, "Enter a valid email address.", "invalid_email");
    const ent = this.entitlement(workspaceId);
    if (ent.access === "none" || ent.access === "read_only") {
      throw new AppError(403, "Billing needs attention before you can add people.", ent.reason);
    }
    const out = this.d.store.addMemberWithinLimit(workspaceId, email, ent.seatLimit, this.d.clock.now());
    if (out === "exists") throw new AppError(409, `${email} is already in this workspace.`, "member_exists");
    if (out === "full") throw new AppError(403, `All ${ent.seatLimit} seats are taken. Add a seat first.`, "seats_full");
  }

  removeMember(workspaceId: string, memberId: number) {
    const out = this.d.store.removeMember(workspaceId, memberId);
    if (out === "missing") throw new AppError(404, "No such member.", "not_found");
    if (out === "owner") throw new AppError(409, "The owner cannot be removed.", "owner");
  }

  async previewSeats(workspaceId: string, quantity: unknown): Promise<SeatPreview> {
    const sub = this.activeSub(workspaceId);
    planSeatChange(sub.quantity, this.d.store.seatsUsed(workspaceId), quantity);
    return this.d.provider.previewSeats(sub.id, quantity as number);
  }

  /**
   * Changes the seat count. With an Idempotency-Key, a retried request (double click, flaky
   * network) returns the first response instead of charging twice; the same key with a different
   * body is refused. The key is also passed on to Stripe.
   */
  async changeSeats(workspaceId: string, quantity: unknown, idempotencyKey: string | null): Promise<{ status: number; body: unknown }> {
    const { store } = this.d;
    const hash = await sha256(JSON.stringify({ quantity }));
    if (idempotencyKey) {
      const prior = store.getIdempotent(workspaceId, idempotencyKey);
      if (prior) {
        if (prior.requestHash !== hash) {
          throw new AppError(422, "This Idempotency-Key was already used with a different request.", "idempotency_mismatch");
        }
        return { status: prior.status, body: prior.body };
      }
    }
    let status = 200;
    let body: unknown;
    try {
      body = await this.applySeatChange(workspaceId, quantity, idempotencyKey ?? crypto.randomUUID());
    } catch (err) {
      if (!(err instanceof AppError) || err.status >= 500) throw err;
      status = err.status;
      body = { error: err.message, code: err.code };
    }
    if (idempotencyKey) store.putIdempotent(workspaceId, idempotencyKey, hash, status, body);
    return { status, body };
  }

  private async applySeatChange(workspaceId: string, quantity: unknown, key: string) {
    const ent = this.entitlement(workspaceId);
    if (!ent.canChangeSeats) {
      throw new AppError(403, "Seats can be changed only while the subscription is in good standing.", ent.reason);
    }
    const sub = this.activeSub(workspaceId);
    const change = planSeatChange(sub.quantity, this.d.store.seatsUsed(workspaceId), quantity);
    let snap: SubscriptionSnapshot;
    try {
      snap = await this.d.provider.updateSeats(sub.id, change.to, `seats:${workspaceId}:${key}`);
    } catch (err) {
      if (err instanceof CardDeclinedError) {
        throw new AppError(402, `${err.message} Seats were not changed.`, "card_declined");
      }
      throw err;
    }
    // Read-your-writes: store what Stripe returned now; the webhook that follows confirms it.
    this.save(workspaceId, snap);
    return { change, subscription: snap };
  }

  async setCancelAtPeriodEnd(workspaceId: string, cancel: boolean) {
    const sub = this.activeSub(workspaceId);
    const snap = await this.d.provider.setCancelAtPeriodEnd(sub.id, cancel, `cancel:${workspaceId}:${crypto.randomUUID()}`);
    this.save(workspaceId, snap);
    return snap;
  }

  async portal(workspaceId: string) {
    const rec = this.record(workspaceId);
    if (!rec.customerId) throw new AppError(409, "No billing account yet.", "no_customer");
    return this.d.provider.createPortalSession(rec.customerId, this.d.appUrl);
  }

  private save(workspaceId: string, snap: SubscriptionSnapshot) {
    this.d.store.saveBilling(applySnapshot(this.record(workspaceId), snap, this.d.clock.now()));
  }

  private activeSub(workspaceId: string): SubscriptionSnapshot {
    const sub = this.record(workspaceId).subscription;
    if (!sub || (sub.status !== "active" && sub.status !== "trialing")) {
      throw new AppError(409, "There is no active subscription.", "no_active_subscription");
    }
    return sub;
  }

  private record(workspaceId: string) {
    const rec = this.d.store.getBilling(workspaceId);
    if (!rec) throw new AppError(404, "No such workspace.", "not_found");
    return rec;
  }
}
