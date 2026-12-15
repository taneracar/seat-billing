import { describe, expect, it } from "vitest";
import { DAY, harness } from "../test/harness.ts";

describe("checkout", () => {
  it("starts with three members and no access", async () => {
    const h = harness();
    const s = await h.state();
    expect(s.mode).toBe("simulator");
    expect(s.members).toHaveLength(3);
    expect(s.entitlement).toMatchObject({ access: "none", reason: "no_subscription" });
  });

  it("validates the seat count and needs at least the seats in use", async () => {
    const h = harness();
    expect((await h.call("POST", "/checkout", { seats: 0 })).status).toBe(400);
    expect((await h.call("POST", "/checkout", { seats: "5" })).status).toBe(400);
    const r = await h.call("POST", "/checkout", { seats: 2 });
    expect(r).toMatchObject({ status: 409, body: { code: "below_used" } });
  });

  it("creates one customer up front and reuses it", async () => {
    const h = harness();
    await h.call("POST", "/checkout", { seats: 3 });
    const cus = h.record().customerId;
    expect(cus).toMatch(/^cus_/);
    await h.call("POST", "/checkout", { seats: 4 });
    expect(h.record().customerId).toBe(cus);
  });

  it("a declined card at checkout creates nothing", async () => {
    const h = harness();
    const { body } = await h.call("POST", "/checkout", { seats: 3 });
    const id = new URL(body.url, "http://x").searchParams.get("sim_checkout");
    const r = await h.call("POST", `/sim/checkout/${id}`, { outcome: "decline" });
    expect(r.status).toBe(402);
    expect(h.record().subscription).toBeNull();
  });

  it("refuses a second subscription", async () => {
    const h = harness();
    await h.subscribe(3);
    expect((await h.call("POST", "/checkout", { seats: 3 })).body.code).toBe("already_subscribed");
  });
});

describe("members and seats", () => {
  it("lets people in until the seats are used up", async () => {
    const h = harness();
    expect((await h.invite("new@acme.test")).status).toBe(403);
    await h.subscribe(4);
    expect((await h.invite("  New@Acme.test ")).status).toBe(201);
    expect((await h.invite("new@acme.test")).body.code).toBe("member_exists");
    expect((await h.invite("full@acme.test")).body).toMatchObject({ code: "seats_full" });
    expect((await h.invite("not-an-email")).status).toBe(400);
  });

  it("two invites racing for the last seat: exactly one wins", async () => {
    const h = harness();
    await h.subscribe(4);
    const results = await Promise.all([h.invite("a@acme.test"), h.invite("b@acme.test")]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 403]);
    expect(h.ctx.store.seatsUsed("ws_acme")).toBe(4);
  });

  it("the owner cannot be removed; members can", async () => {
    const h = harness();
    const members = (await h.state()).members as Array<{ id: number; role: string }>;
    const owner = members.find((m) => m.role === "owner")!;
    const other = members.find((m) => m.role === "member")!;
    expect((await h.call("DELETE", `/members/${owner.id}`)).status).toBe(409);
    expect((await h.call("DELETE", `/members/${other.id}`)).status).toBe(200);
    expect((await h.call("DELETE", `/members/${other.id}`)).status).toBe(404);
  });

  it("previews a prorated charge for an increase and none for a decrease", async () => {
    const h = harness();
    await h.subscribe(4);
    const sub = h.record().subscription!;
    const half = (sub.currentPeriodEnd - sub.currentPeriodStart) / 2;
    await h.call("POST", "/sim/advance", { days: half / DAY });
    const up = await h.call("GET", "/seats/preview?quantity=6");
    expect(up.body).toMatchObject({ amountDueNow: 1200, nextInvoiceAmount: 7200, currency: "usd" });
    const down = await h.call("GET", "/seats/preview?quantity=3");
    expect(down.body).toMatchObject({ amountDueNow: 0, nextInvoiceAmount: 3600 });
    expect((await h.call("GET", "/seats/preview?quantity=")).status).toBe(400);
  });

  it("an increase is charged and applied; a declined card leaves seats unchanged", async () => {
    const h = harness();
    await h.subscribe(3);
    const r = await h.call("POST", "/seats", { quantity: 5 });
    expect(r.body).toMatchObject({ change: { direction: "increase", from: 3, to: 5 }, subscription: { quantity: 5 } });
    expect(h.sim.invoices.filter((i) => i.reason === "subscription_update")).toHaveLength(1);
    await h.card("decline");
    const declined = await h.call("POST", "/seats", { quantity: 6 });
    expect(declined).toMatchObject({ status: 402, body: { code: "card_declined" } });
    expect(h.record().subscription?.quantity).toBe(5);
  });

  it("cannot go below the seats in use", async () => {
    const h = harness();
    await h.subscribe(5);
    const r = await h.call("POST", "/seats", { quantity: 2 });
    expect(r).toMatchObject({ status: 409, body: { code: "below_used" } });
  });
});

describe("Idempotency-Key on seat changes", () => {
  it("a retried request returns the first answer and charges once", async () => {
    const h = harness();
    await h.subscribe(3);
    const key = { "idempotency-key": "seat-change-0001" };
    const first = await h.call("POST", "/seats", { quantity: 6 }, key);
    const again = await h.call("POST", "/seats", { quantity: 6 }, key);
    expect(again).toEqual(first);
    expect(h.sim.invoices.filter((i) => i.reason === "subscription_update")).toHaveLength(1);
  });

  it("refuses the same key with a different body, and malformed keys", async () => {
    const h = harness();
    await h.subscribe(3);
    await h.call("POST", "/seats", { quantity: 6 }, { "idempotency-key": "seat-change-0002" });
    const clash = await h.call("POST", "/seats", { quantity: 7 }, { "idempotency-key": "seat-change-0002" });
    expect(clash).toMatchObject({ status: 422, body: { code: "idempotency_mismatch" } });
    expect((await h.call("POST", "/seats", { quantity: 7 }, { "idempotency-key": "x" })).status).toBe(400);
  });

  it("a declined attempt replays as declined for the same key", async () => {
    const h = harness();
    await h.subscribe(3);
    await h.card("decline");
    const key = { "idempotency-key": "seat-change-0003" };
    expect((await h.call("POST", "/seats", { quantity: 4 }, key)).status).toBe(402);
    await h.card("ok");
    expect((await h.call("POST", "/seats", { quantity: 4 }, key)).status).toBe(402);
    expect((await h.call("POST", "/seats", { quantity: 4 }, { "idempotency-key": "seat-change-0004" })).status).toBe(200);
  });
});

describe("renewals and dunning", () => {
  it("a paid renewal moves the period forward a month", async () => {
    const h = harness();
    await h.subscribe(3);
    const before = h.record().subscription!;
    await h.call("POST", "/sim/advance", { to: "renewal" });
    const after = h.record().subscription!;
    expect(after.currentPeriodStart).toBe(before.currentPeriodEnd);
    expect(new Date(after.currentPeriodEnd * 1000).toISOString().slice(0, 10)).toBe("2027-02-01");
    expect(h.sim.invoices.at(-1)).toMatchObject({ reason: "subscription_cycle", status: "paid", amount: 3600 });
  });

  it("failed renewal: 7 days of grace, then read-only, retries on days 3/5/7, then unpaid", async () => {
    const h = harness();
    await h.subscribe(4);
    await h.card("decline");
    await h.call("POST", "/sim/advance", { to: "renewal" });
    expect(h.entitlement()).toMatchObject({ access: "grace", canInvite: true, canChangeSeats: false });
    expect((await h.call("POST", "/seats", { quantity: 6 })).status).toBe(403);
    await h.advanceDays(6.9);
    expect(h.entitlement().access).toBe("grace");
    await h.advanceDays(0.2);
    expect(h.record().subscription?.status).toBe("unpaid");
    expect(h.entitlement()).toMatchObject({ access: "read_only", canInvite: false });
    expect((await h.invite("late@acme.test")).status).toBe(403);
    const failures = h.sim.sent.filter((e) => e.type === "invoice.payment_failed");
    expect(failures).toHaveLength(4);
  });

  it("paying the open invoice restores full access and clears dunning", async () => {
    const h = harness();
    await h.subscribe(3);
    await h.card("decline");
    await h.call("POST", "/sim/advance", { to: "renewal" });
    await h.advanceDays(10);
    expect(h.entitlement().access).toBe("read_only");
    await h.card("ok");
    await h.call("POST", "/sim/pay-open-invoice");
    expect(h.record()).toMatchObject({ dunningStartedAt: null, subscription: { status: "active" } });
    expect(h.entitlement().access).toBe("full");
  });

  it("cancel at period end keeps access until renewal, then ends it; resubscribing works", async () => {
    const h = harness();
    await h.subscribe(3);
    const r = await h.call("POST", "/cancel", { atPeriodEnd: true });
    expect(r.body).toMatchObject({ cancelAtPeriodEnd: true });
    expect(h.entitlement()).toMatchObject({ access: "full", reason: "cancels_at_period_end" });
    await h.call("POST", "/sim/advance", { to: "renewal" });
    expect(h.entitlement()).toMatchObject({ access: "none", reason: "canceled" });
    await h.subscribe(3);
    expect(h.entitlement().access).toBe("full");
  });

  it("resuming before the period ends keeps the subscription", async () => {
    const h = harness();
    await h.subscribe(3);
    await h.call("POST", "/cancel", { atPeriodEnd: true });
    await h.call("POST", "/cancel", { atPeriodEnd: false });
    await h.call("POST", "/sim/advance", { to: "renewal" });
    expect(h.record().subscription?.status).toBe("active");
    expect((await h.call("POST", "/cancel", { atPeriodEnd: "yes" })).status).toBe(400);
  });

  it("reset gives a fresh demo", async () => {
    const h = harness();
    await h.subscribe(3);
    await h.call("POST", "/sim/reset");
    expect((await h.state()).subscription).toBeNull();
  });
});
