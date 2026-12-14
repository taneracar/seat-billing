import fc from "fast-check";
import Stripe from "stripe";
import { describe, expect, it } from "vitest";
import { SIM_WEBHOOK_SECRET } from "../server/app.ts";
import { DAY, harness } from "../test/harness.ts";

const signer = new Stripe("sk_test_offline");
const sign = (raw: string, secret = SIM_WEBHOOK_SECRET) => signer.webhooks.generateTestHeaderString({ payload: raw, secret });

async function post(h: ReturnType<typeof harness>, raw: string, signature: string | null) {
  const res = await h.api.request("/api/webhooks/stripe", {
    method: "POST",
    body: raw,
    headers: { "content-type": "application/json", ...(signature ? { "stripe-signature": signature } : {}) },
  });
  return { status: res.status, body: (await res.json()) as { outcome: string; detail: string } };
}

const outcomes = async (h: ReturnType<typeof harness>) =>
  ((await h.state()).webhooks as Array<{ type: string; outcome: string }>).map((w) => `${w.type}:${w.outcome}`).reverse();

describe("webhook verification", () => {
  it("rejects a missing signature, a wrong secret and a body changed after signing", async () => {
    const h = harness();
    const raw = JSON.stringify({ id: "evt_x", type: "customer.subscription.updated", created: 1, data: { object: { id: "sub_x" } } });
    expect((await post(h, raw, null)).status).toBe(400);
    expect((await post(h, raw, sign(raw, "whsec_wrong"))).status).toBe(400);
    const tampered = raw.replace("sub_x", "sub_y");
    expect((await post(h, tampered, sign(raw))).status).toBe(400);
    expect(await outcomes(h)).toEqual(["unknown:rejected", "unknown:rejected", "unknown:rejected"]);
  });

  it("the simulator's forged event is rejected and changes nothing", async () => {
    const h = harness();
    await h.subscribe(5);
    const before = h.record();
    expect((await h.call("POST", "/sim/forged")).body.status).toBe(400);
    expect(h.record()).toEqual(before);
  });

  it("ignores event types it does not use, but records them as handled", async () => {
    const h = harness();
    await h.subscribe(3);
    expect(await outcomes(h)).toEqual([
      "customer.subscription.created:applied",
      "invoice.created:ignored",
      "invoice.paid:applied",
      "checkout.session.completed:applied",
    ]);
    expect(h.entitlement()).toMatchObject({ access: "full", seatLimit: 3 });
  });
});

describe("at-least-once, unordered delivery", () => {
  it("treats a redelivered event as a no-op", async () => {
    const h = harness();
    await h.call("POST", "/sim/delivery", { mode: "duplicate" });
    let reads = 0;
    const get = h.sim.getSubscription.bind(h.sim);
    h.sim.getSubscription = (id) => {
      reads += 1;
      return get(id);
    };
    await h.subscribe(4);
    const log = await outcomes(h);
    expect(log.filter((l) => l.endsWith(":duplicate"))).toHaveLength(4);
    // Skipped before any work: one Stripe read per distinct event that needs one, none for copies.
    expect(reads).toBe(3);
    const details = ((await h.state()).webhooks as Array<{ outcome: string; detail: string }>).filter((w) => w.outcome === "duplicate");
    expect(details.every((w) => w.detail === "Already handled; skipped")).toBe(true);
    expect(h.record().subscription).toMatchObject({ status: "active", quantity: 4 });
  });

  it("ends on the current state when seat changes arrive newest-first (stale payloads are not trusted)", async () => {
    const h = harness();
    await h.subscribe(3);
    await h.call("POST", "/sim/delivery", { mode: "hold" });
    expect((await h.call("POST", "/seats", { quantity: 6 })).status).toBe(200);
    expect((await h.call("POST", "/seats", { quantity: 4 })).status).toBe(200);
    // Deliver the held events newest first: the last one to arrive carries quantity 6.
    const held = [...h.sim.held].reverse();
    h.sim.held.length = 0;
    const last = JSON.parse(held.at(-1)!.raw);
    expect(last.data.object.items.data[0].quantity).toBe(6);
    for (const e of held) expect((await post(h, e.raw, sign(e.raw))).status).toBe(200);
    expect(h.record().subscription?.quantity).toBe(4);
  });

  it("converges whatever the order and however many duplicates (property)", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 0, max: 2 ** 31 }), fc.integer({ min: 0, max: 3 }), async (seed, dupes) => {
        const h = harness();
        await h.call("POST", "/sim/delivery", { mode: "hold" });
        await h.subscribe(3);
        // The app has seen none of these events yet, so drive the seat change on the Stripe side.
        const created = JSON.parse(h.sim.held.find((e) => e.type === "customer.subscription.created")!.raw);
        await h.sim.updateSeats(created.data.object.id, 7, "prop-seats");
        await h.card("decline");
        await h.call("POST", "/sim/advance", { to: "renewal" });
        const events = [...h.sim.held];
        h.sim.held.length = 0;
        const deliveries = [...events, ...events.slice(0, dupes)];
        // Deterministic shuffle from the seed.
        let s = seed;
        for (let i = deliveries.length - 1; i > 0; i--) {
          s = (s * 1103515245 + 12345) % 2 ** 31;
          const j = s % (i + 1);
          [deliveries[i], deliveries[j]] = [deliveries[j]!, deliveries[i]!];
        }
        for (const e of deliveries) await post(h, e.raw, sign(e.raw));
        expect(h.record().subscription).toMatchObject({ status: "past_due", quantity: 7 });
        expect(h.record().dunningStartedAt).not.toBeNull();
        expect(h.entitlement().access).toBe("grace");
      }),
      { numRuns: 25 },
    );
  });
});

describe("failures and edge cases", () => {
  it("returns 500 while Stripe is unreachable and applies the event on redelivery", async () => {
    const h = harness();
    await h.subscribe(3);
    await h.call("POST", "/sim/api-down", { down: true });
    // Customer cancels in the portal while our reads of the Stripe API fail.
    await h.call("POST", "/sim/cancel-now");
    expect(h.sim.failed).toHaveLength(1);
    expect(h.record().subscription?.status).toBe("active");
    await h.call("POST", "/sim/api-down", { down: false });
    await h.call("POST", "/sim/redeliver-failed");
    expect(h.sim.failed).toHaveLength(0);
    expect(h.record().subscription?.status).toBe("canceled");
    expect((await outcomes(h)).slice(-2)).toEqual(["customer.subscription.deleted:failed", "customer.subscription.deleted:applied"]);
  });

  it("an old payment failure redelivered after recovery does not restart dunning", async () => {
    const h = harness();
    await h.subscribe(3);
    await h.card("decline");
    await h.call("POST", "/sim/advance", { to: "renewal" });
    const failure = h.sim.sent.find((e) => e.type === "invoice.payment_failed")!;
    await h.card("ok");
    await h.advanceDays(3); // first retry succeeds
    expect(h.record()).toMatchObject({ dunningStartedAt: null, subscription: { status: "active" } });
    // Stripe redelivers the old failure under a new delivery attempt; same event id.
    expect(failure).toBeDefined();
    const ev = h.ctx.store.webhookLog(100).find((w) => w.eventId === failure.id)!;
    expect(ev.outcome).toBe("applied");
    // Build the same event again from the sim's record and send it.
    const raw = JSON.stringify({ id: "evt_replayed_failure", object: "event", type: "invoice.payment_failed", created: h.ctx.clock.now() - 3 * DAY, data: { object: { id: "in_x", parent: { subscription_details: { subscription: h.record().subscription!.id } } } } });
    expect((await post(h, raw, sign(raw))).body.outcome).toBe("applied");
    expect(h.record().dunningStartedAt).toBeNull();
    expect(h.entitlement().access).toBe("full");
  });

  it("ignores late events about an ended subscription once a new one exists", async () => {
    const h = harness();
    await h.call("POST", "/sim/delivery", { mode: "hold" });
    await h.subscribe(3);
    await h.call("POST", "/sim/deliver-held");
    const oldSub = h.record().subscription!.id;
    await h.call("POST", "/sim/cancel-now");
    const lateDeleted = h.sim.held.splice(0);
    // The deletion arrived; the workspace subscribes again.
    for (const e of lateDeleted) await post(h, e.raw, sign(e.raw));
    await h.subscribe(4);
    await h.call("POST", "/sim/deliver-held");
    const newSub = h.record().subscription!.id;
    expect(newSub).not.toBe(oldSub);
    // A stray, late update about the old subscription (new event id) must not replace the new one.
    const raw = JSON.stringify({ id: "evt_late_old", object: "event", type: "customer.subscription.updated", created: 1, data: { object: { id: oldSub } } });
    const res = await post(h, raw, sign(raw));
    expect(res.body).toMatchObject({ outcome: "ignored" });
    expect(res.body.detail).toContain("Stale subscription");
    expect(h.record().subscription).toMatchObject({ id: newSub, status: "active", quantity: 4 });
  });

  it("ignores events for customers this app does not know", async () => {
    const h = harness();
    await h.subscribe(3);
    const other = await h.ctx.sim!.createCustomer({ workspaceId: "ws_other", email: "x@y.z" }, "k-other");
    const sess = await h.ctx.sim!.createCheckoutSession({ customerId: other.id, workspaceId: "ws_other", quantity: 1 }, "k-other-cs");
    await h.call("POST", `/sim/checkout/${sess.id}`, { outcome: "pay" });
    const log = await outcomes(h);
    expect(log.at(-1)).toBe("checkout.session.completed:ignored");
    expect(h.record().subscription?.quantity).toBe(3);
  });
});
