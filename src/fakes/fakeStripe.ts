// OFFLINE STRIPE SIMULATOR. Not Stripe. It imitates the parts of Stripe's behaviour this app
// depends on (object shapes, idempotency keys, signed at-least-once webhooks with no ordering
// guarantee, renewals, failed payments and retries) so the app can be built and tested without an
// account or network. Its numbers are illustrations, not real billing results.
import Stripe from "stripe";
import { CardDeclinedError } from "../core/billing.ts";
import type { BillingProvider, Clock } from "../core/ports.ts";
import { addMonths, prorate } from "../core/seats.ts";
import { snapshotFromStripe, type StripeSubscriptionJson } from "../core/stripeMapping.ts";
import { AppError, type SeatPreview, type SubStatus, type SubscriptionSnapshot } from "../core/types.ts";

export const PRICE = { id: "price_team_monthly", unitAmount: 1200, currency: "usd" } as const;
const DAY = 86_400;
/** Days after the first failure on which a failed invoice is retried (a fixed, simplified schedule). */
export const RETRY_DAYS = [3, 5, 7] as const;

export class SimClock implements Clock {
  private t: number;
  constructor(t: number) {
    this.t = t;
  }
  now() {
    return this.t;
  }
  set(t: number) {
    if (t < this.t) throw new Error("The simulator clock only moves forward");
    this.t = t;
  }
}

export type DeliveryMode = "normal" | "duplicate" | "reverse" | "hold";
export type CardMode = "ok" | "decline";
type Deliver = (rawBody: string, signature: string) => Promise<number>;

interface FakeSub {
  id: string;
  customer: string;
  status: SubStatus;
  quantity: number;
  anchor: number;
  cycle: number;
  periodStart: number;
  periodEnd: number;
  cancelAtPeriodEnd: boolean;
  workspaceId: string;
  openInvoiceId: string | null;
  firstFailedAt: number | null;
  attempts: number;
}

export interface FakeInvoice {
  id: string;
  subscription: string;
  customer: string;
  amount: number;
  status: "paid" | "open";
  reason: "subscription_create" | "subscription_cycle" | "subscription_update";
  created: number;
}

interface PendingEvent {
  id: string;
  type: string;
  raw: string;
}

export class FakeStripe implements BillingProvider {
  readonly mode = "simulator" as const;
  readonly clock: SimClock;
  card: CardMode = "ok";
  delivery: DeliveryMode = "normal";
  /** When true, every API call fails as if Stripe were unreachable. */
  apiDown = false;

  private readonly customers = new Map<string, { id: string; email: string; workspaceId: string }>();
  private readonly sessions = new Map<string, { id: string; customer: string; workspaceId: string; quantity: number; status: "open" | "complete" }>();
  private readonly subs = new Map<string, FakeSub>();
  readonly invoices: FakeInvoice[] = [];
  private readonly idem = new Map<string, unknown>();
  private outbox: PendingEvent[] = [];
  readonly held: PendingEvent[] = [];
  readonly failed: PendingEvent[] = [];
  readonly sent: Array<{ id: string; type: string; status: number }> = [];
  private seq = 0;
  private readonly signer = new Stripe("sk_test_offline_simulator");
  private deliver: Deliver = async () => 200;

  private readonly webhookSecret: string;
  constructor(clock: SimClock, webhookSecret: string) {
    this.clock = clock;
    this.webhookSecret = webhookSecret;
  }

  onWebhook(deliver: Deliver) {
    this.deliver = deliver;
  }

  // ---- BillingProvider (what the app calls) ----

  async createCustomer(p: { workspaceId: string; email: string }, key: string) {
    return this.once(key, () => {
      const c = { id: this.nextId("cus"), email: p.email, workspaceId: p.workspaceId };
      this.customers.set(c.id, c);
      return { id: c.id };
    });
  }

  async createCheckoutSession(p: { customerId: string; workspaceId: string; quantity: number }, key: string) {
    return this.once(key, () => {
      if (!this.customers.has(p.customerId)) throw new AppError(404, `No such customer ${p.customerId}`);
      const s = { id: this.nextId("cs_test"), customer: p.customerId, workspaceId: p.workspaceId, quantity: p.quantity, status: "open" as const };
      this.sessions.set(s.id, s);
      return { id: s.id, url: `/?sim_checkout=${s.id}` };
    });
  }

  async getSubscription(id: string): Promise<SubscriptionSnapshot> {
    this.checkUp();
    return snapshotFromStripe(this.subJson(this.sub(id)));
  }

  async updateSeats(subscriptionId: string, quantity: number, key: string): Promise<SubscriptionSnapshot> {
    return this.once(key, async () => {
      const s = this.sub(subscriptionId);
      const now = this.clock.now();
      if (quantity > s.quantity) {
        // payment_behavior=pending_if_incomplete: the change only lands if the proration is paid.
        if (this.card === "decline") throw new CardDeclinedError();
        const amount = prorate(PRICE.unitAmount, quantity - s.quantity, s.periodStart, s.periodEnd, now);
        s.quantity = quantity;
        const inv = this.invoice(s, amount, "paid", "subscription_update");
        this.emit("customer.subscription.updated", this.subJson(s));
        this.emit("invoice.paid", this.invoiceJson(inv));
      } else {
        // proration_behavior=none: fewer seats right away, no credit.
        s.quantity = quantity;
        this.emit("customer.subscription.updated", this.subJson(s));
      }
      await this.flush();
      return snapshotFromStripe(this.subJson(s));
    });
  }

  async previewSeats(subscriptionId: string, quantity: number): Promise<SeatPreview> {
    this.checkUp();
    const s = this.sub(subscriptionId);
    const delta = quantity - s.quantity;
    return {
      quantity,
      amountDueNow: delta > 0 ? prorate(PRICE.unitAmount, delta, s.periodStart, s.periodEnd, this.clock.now()) : 0,
      nextInvoiceAmount: PRICE.unitAmount * quantity,
      nextInvoiceAt: s.periodEnd,
      currency: PRICE.currency,
    };
  }

  async setCancelAtPeriodEnd(subscriptionId: string, cancel: boolean, key: string): Promise<SubscriptionSnapshot> {
    return this.once(key, async () => {
      const s = this.sub(subscriptionId);
      s.cancelAtPeriodEnd = cancel;
      this.emit("customer.subscription.updated", this.subJson(s));
      await this.flush();
      return snapshotFromStripe(this.subJson(s));
    });
  }

  async createPortalSession(_customerId: string, returnUrl: string) {
    this.checkUp();
    return { url: returnUrl };
  }

  // ---- Simulator controls (what a customer, a bank or time would do) ----

  /** The customer pays (or fails to pay) on the hosted checkout page. */
  async completeCheckout(sessionId: string, outcome: "pay" | "decline") {
    const sess = this.sessions.get(sessionId);
    if (!sess) throw new AppError(404, `No such checkout session ${sessionId}`);
    if (sess.status !== "open") throw new AppError(409, "This checkout session is already complete.");
    if (outcome === "decline") throw new AppError(402, "Your card was declined. Nothing was charged.", "card_declined");
    const now = this.clock.now();
    const s: FakeSub = {
      id: this.nextId("sub"),
      customer: sess.customer,
      status: "active",
      quantity: sess.quantity,
      anchor: now,
      cycle: 0,
      periodStart: now,
      periodEnd: addMonths(now, 1),
      cancelAtPeriodEnd: false,
      workspaceId: sess.workspaceId,
      openInvoiceId: null,
      firstFailedAt: null,
      attempts: 0,
    };
    this.subs.set(s.id, s);
    sess.status = "complete";
    const inv = this.invoice(s, PRICE.unitAmount * s.quantity, "paid", "subscription_create");
    // Roughly the order Stripe sends them in; the app must not depend on it.
    this.emit("customer.subscription.created", this.subJson(s));
    this.emit("invoice.created", this.invoiceJson(inv));
    this.emit("invoice.paid", this.invoiceJson(inv));
    this.emit("checkout.session.completed", {
      id: sess.id,
      object: "checkout.session",
      mode: "subscription",
      status: "complete",
      customer: sess.customer,
      subscription: s.id,
      client_reference_id: sess.workspaceId,
    });
    await this.flush();
    return { subscriptionId: s.id };
  }

  /** Moves time forward, running every renewal and payment retry that falls due on the way. */
  async advance(seconds: number) {
    const target = this.clock.now() + seconds;
    for (;;) {
      const next = this.nextDue();
      if (next === null || next.at > target) break;
      this.clock.set(Math.max(next.at, this.clock.now()));
      this.runDue(next.sub);
    }
    this.clock.set(target);
    await this.flush();
  }

  /** Seconds until the next renewal of the newest live subscription, if any. */
  untilRenewal(): number | null {
    const live = [...this.subs.values()].filter((s) => s.status === "active" || s.status === "trialing");
    if (!live.length) return null;
    return Math.max(0, Math.min(...live.map((s) => s.periodEnd)) - this.clock.now());
  }

  /** Charges the open invoice now with the current card (the customer fixed their card). */
  async payOpenInvoice() {
    const s = [...this.subs.values()].find((x) => x.openInvoiceId);
    if (!s) throw new AppError(409, "There is no open invoice.");
    this.attempt(s);
    await this.flush();
  }

  /** The customer cancels immediately (as if from the customer portal). */
  async cancelNow() {
    const s = [...this.subs.values()].find((x) => x.status !== "canceled" && x.status !== "incomplete_expired");
    if (!s) throw new AppError(409, "There is no subscription to cancel.");
    s.status = "canceled";
    s.openInvoiceId = null;
    this.emit("customer.subscription.deleted", this.subJson(s));
    await this.flush();
  }

  /** Sends a correctly shaped event signed with the wrong secret, like a forged request would be. */
  async sendForged() {
    const raw = JSON.stringify({ id: "evt_forged", object: "event", type: "customer.subscription.updated", created: this.clock.now(), data: { object: {} } });
    const signature = await this.signer.webhooks.generateTestHeaderStringAsync({ payload: raw, secret: "whsec_not_the_real_secret" });
    const status = await this.deliver(raw, signature);
    this.sent.push({ id: "evt_forged", type: "customer.subscription.updated", status });
    return status;
  }

  async deliverHeld() {
    const batch = this.held.splice(0);
    for (const e of batch) await this.send(e);
  }

  /** Stripe retries failed deliveries for up to three days; this does one retry round now. */
  async redeliverFailed() {
    const batch = this.failed.splice(0);
    for (const e of batch) await this.send(e);
  }

  state() {
    return {
      now: this.clock.now(),
      card: this.card,
      delivery: this.delivery,
      apiDown: this.apiDown,
      held: this.held.length,
      failed: this.failed.length,
      untilRenewal: this.untilRenewal(),
      openInvoice: [...this.subs.values()].some((s) => s.openInvoiceId !== null),
      invoices: this.invoices.slice(-8).reverse(),
    };
  }

  // ---- internals ----

  private nextDue(): { at: number; sub: FakeSub } | null {
    let best: { at: number; sub: FakeSub } | null = null;
    for (const s of this.subs.values()) {
      let at: number | null = null;
      if (s.status === "active" || s.status === "trialing") at = s.periodEnd;
      else if (s.status === "past_due" && s.firstFailedAt !== null) {
        const day = RETRY_DAYS[s.attempts - 1];
        at = day === undefined ? null : s.firstFailedAt + day * DAY;
      }
      if (at !== null && (!best || at < best.at)) best = { at, sub: s };
    }
    return best;
  }

  private runDue(s: FakeSub) {
    if (s.status === "past_due") {
      this.attempt(s);
      return;
    }
    if (s.cancelAtPeriodEnd) {
      s.status = "canceled";
      this.emit("customer.subscription.deleted", this.subJson(s));
      return;
    }
    s.cycle += 1;
    s.periodStart = s.periodEnd;
    s.periodEnd = addMonths(s.anchor, s.cycle + 1);
    const inv = this.invoice(s, PRICE.unitAmount * s.quantity, "open", "subscription_cycle");
    s.openInvoiceId = inv.id;
    this.emit("invoice.created", this.invoiceJson(inv));
    this.attempt(s);
  }

  private attempt(s: FakeSub) {
    const inv = this.invoices.find((i) => i.id === s.openInvoiceId);
    if (!inv) return;
    const now = this.clock.now();
    s.attempts += 1;
    if (this.card === "ok") {
      inv.status = "paid";
      s.openInvoiceId = null;
      s.firstFailedAt = null;
      s.attempts = 0;
      s.status = "active";
      this.emit("invoice.paid", this.invoiceJson(inv));
      this.emit("customer.subscription.updated", this.subJson(s));
      return;
    }
    s.firstFailedAt ??= now;
    s.status = s.attempts > RETRY_DAYS.length ? "unpaid" : "past_due";
    this.emit("invoice.payment_failed", this.invoiceJson(inv));
    this.emit("customer.subscription.updated", this.subJson(s));
  }

  private invoice(s: FakeSub, amount: number, status: FakeInvoice["status"], reason: FakeInvoice["reason"]): FakeInvoice {
    const inv: FakeInvoice = { id: this.nextId("in"), subscription: s.id, customer: s.customer, amount, status, reason, created: this.clock.now() };
    this.invoices.push(inv);
    return inv;
  }

  private subJson(s: FakeSub): StripeSubscriptionJson {
    return {
      id: s.id,
      object: "subscription",
      customer: s.customer,
      status: s.status,
      cancel_at_period_end: s.cancelAtPeriodEnd,
      metadata: { workspace_id: s.workspaceId },
      items: {
        data: [
          {
            quantity: s.quantity,
            current_period_start: s.periodStart,
            current_period_end: s.periodEnd,
            price: { id: PRICE.id, unit_amount: PRICE.unitAmount, currency: PRICE.currency },
          },
        ],
      },
    };
  }

  private invoiceJson(inv: FakeInvoice) {
    return {
      id: inv.id,
      object: "invoice",
      customer: inv.customer,
      status: inv.status,
      amount_due: inv.amount,
      billing_reason: inv.reason,
      parent: { type: "subscription_details", subscription_details: { subscription: inv.subscription } },
    };
  }

  /** Queues an event with a deep copy of the object as it is right now (as Stripe does). */
  private emit(type: string, object: unknown) {
    const id = this.nextId("evt");
    const raw = JSON.stringify({ id, object: "event", type, created: this.clock.now(), data: { object: structuredClone(object) } });
    this.outbox.push({ id, type, raw });
  }

  private async flush() {
    const batch = this.outbox.splice(0);
    if (this.delivery === "hold") {
      this.held.push(...batch);
      return;
    }
    const ordered = this.delivery === "reverse" ? batch.reverse() : batch;
    for (const e of ordered) {
      await this.send(e);
      if (this.delivery === "duplicate") await this.send(e);
    }
  }

  private async send(e: PendingEvent) {
    // Signed with the real wall clock: the signature timestamp guards against replay in transport
    // and is checked against the receiver's clock, not the simulated one.
    const signature = await this.signer.webhooks.generateTestHeaderStringAsync({ payload: e.raw, secret: this.webhookSecret });
    let status: number;
    try {
      status = await this.deliver(e.raw, signature);
    } catch {
      status = 0;
    }
    this.sent.push({ id: e.id, type: e.type, status });
    if (status < 200 || status >= 300) this.failed.push(e);
  }

  private async once<T>(key: string, fn: () => T | Promise<T>): Promise<T> {
    this.checkUp();
    if (this.idem.has(key)) return structuredClone(this.idem.get(key)) as T;
    const out = await fn();
    this.idem.set(key, structuredClone(out));
    return out;
  }

  private checkUp() {
    if (this.apiDown) throw new Error("Stripe API unavailable (simulated outage)");
  }

  private sub(id: string): FakeSub {
    const s = this.subs.get(id);
    if (!s) throw new AppError(404, `No such subscription ${id}`);
    return s;
  }

  private nextId(prefix: string) {
    this.seq += 1;
    return `${prefix}_${String(this.seq).padStart(6, "0")}`;
  }
}
