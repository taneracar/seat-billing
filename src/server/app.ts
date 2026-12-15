import { Hono } from "hono";
import { BillingService } from "../core/billing.ts";
import type { BillingProvider, Clock, WebhookVerifier } from "../core/ports.ts";
import { AppError } from "../core/types.ts";
import { WebhookProcessor } from "../core/webhooks.ts";
import { type CardMode, type DeliveryMode, FakeStripe, PRICE, SimClock } from "../fakes/fakeStripe.ts";
import { stripeVerifier } from "../providers/stripeProvider.ts";
import { Store } from "../store/store.ts";

/** The one demo workspace. A real app would take this from the signed-in user's session. */
export const WORKSPACE = "ws_acme";
const DAY = 86_400;
/** 2026-12-01T17:00:00Z: a fixed start so the demo and tests are reproducible. */
export const SIM_START = Date.UTC(2026, 11, 1, 17) / 1000;
export const SIM_WEBHOOK_SECRET = "whsec_offline_simulator_secret";

export interface Ctx {
  store: Store;
  clock: Clock;
  provider: BillingProvider;
  billing: BillingService;
  webhooks: WebhookProcessor;
  sim: FakeStripe | null;
}

export interface CtxOptions {
  provider?: BillingProvider;
  verify?: WebhookVerifier;
  dbPath?: string;
  appUrl?: string;
  start?: number;
}

/** Simulator mode by default; pass a real StripeProvider + verifier to talk to Stripe. */
export function createCtx(opts: CtxOptions = {}): Ctx {
  const store = new Store(opts.dbPath);
  let sim: FakeStripe | null = null;
  let clock: Clock;
  let provider: BillingProvider;
  if (opts.provider) {
    provider = opts.provider;
    clock = { now: () => Math.floor(Date.now() / 1000) };
  } else {
    const simClock = new SimClock(opts.start ?? SIM_START);
    sim = new FakeStripe(simClock, SIM_WEBHOOK_SECRET);
    provider = sim;
    clock = simClock;
  }
  const verify = opts.verify ?? stripeVerifier(SIM_WEBHOOK_SECRET);
  if (!store.getBilling(WORKSPACE)) {
    store.createWorkspace(WORKSPACE, "Acme Studio", "owner@acme.test", clock.now());
    for (const email of ["maya@acme.test", "leo@acme.test"]) store.addMemberWithinLimit(WORKSPACE, email, Infinity, clock.now());
  }
  const billing = new BillingService({ store, provider, clock, appUrl: opts.appUrl ?? "http://localhost:5213" });
  const webhooks = new WebhookProcessor({ verify, store, provider, clock });
  return { store, clock, provider, billing, webhooks, sim };
}

export function createApi(make: () => Ctx = () => createCtx()) {
  let ctx = make();
  const api = new Hono().basePath("/api");

  if (ctx.sim) wireSim(ctx.sim, api);
  function wireSim(sim: FakeStripe, app: Hono) {
    // The simulator delivers webhooks over the same HTTP route Stripe would use, raw body and all.
    sim.onWebhook(async (raw, signature) => {
      const res = await app.request("/api/webhooks/stripe", {
        method: "POST",
        body: raw,
        headers: { "content-type": "application/json", "stripe-signature": signature },
      });
      return res.status;
    });
  }

  api.onError((err, c) => {
    if (err instanceof AppError) return c.json({ error: err.message, code: err.code }, err.status);
    console.error(err);
    return c.json({ error: err instanceof Error ? err.message : String(err), code: "internal" }, 502);
  });

  api.get("/state", (c) => {
    const rec = ctx.store.getBilling(WORKSPACE)!;
    return c.json({
      mode: ctx.provider.mode,
      now: ctx.clock.now(),
      workspace: { id: WORKSPACE, name: ctx.store.workspaceName(WORKSPACE) },
      price: PRICE,
      subscription: rec.subscription,
      dunningStartedAt: rec.dunningStartedAt,
      entitlement: ctx.billing.entitlement(WORKSPACE),
      members: ctx.store.members(WORKSPACE),
      webhooks: ctx.store.webhookLog(40),
      sim: ctx.sim?.state() ?? null,
    });
  });

  api.post("/checkout", async (c) => {
    const body = await readJson(c.req.raw);
    return c.json(await ctx.billing.startCheckout(WORKSPACE, body.seats));
  });

  api.post("/members", async (c) => {
    const body = await readJson(c.req.raw);
    ctx.billing.inviteMember(WORKSPACE, body.email);
    return c.json({ ok: true }, 201);
  });

  api.delete("/members/:id", (c) => {
    ctx.billing.removeMember(WORKSPACE, Number(c.req.param("id")));
    return c.json({ ok: true });
  });

  api.get("/seats/preview", async (c) => {
    const q = c.req.query("quantity");
    return c.json(await ctx.billing.previewSeats(WORKSPACE, q === undefined || q === "" ? NaN : Number(q)));
  });

  api.post("/seats", async (c) => {
    const body = await readJson(c.req.raw);
    const key = c.req.header("idempotency-key") ?? null;
    if (key !== null && !/^[\w-]{8,100}$/.test(key)) throw new AppError(400, "Idempotency-Key must be 8-100 letters, digits, _ or -.");
    const out = await ctx.billing.changeSeats(WORKSPACE, body.quantity, key);
    return c.json(out.body, out.status as 200);
  });

  api.post("/cancel", async (c) => {
    const body = await readJson(c.req.raw);
    if (typeof body.atPeriodEnd !== "boolean") throw new AppError(400, "atPeriodEnd must be true or false.");
    return c.json(await ctx.billing.setCancelAtPeriodEnd(WORKSPACE, body.atPeriodEnd));
  });

  api.post("/portal", async (c) => c.json(await ctx.billing.portal(WORKSPACE)));

  // Stripe signs the exact bytes it sent, so the body is read as text and never re-serialized.
  api.post("/webhooks/stripe", async (c) => {
    const raw = await c.req.text();
    const out = await ctx.webhooks.handle(raw, c.req.header("stripe-signature") ?? null);
    return c.json({ received: out.status === 200, outcome: out.outcome, detail: out.detail }, out.status);
  });

  // ---- Simulator routes: they stand in for the customer, their bank and the passage of time. ----
  const sim = new Hono();
  sim.use(async (_c, next) => {
    if (!ctx.sim) throw new AppError(404, "The simulator is off (running against real Stripe).");
    await next();
  });
  sim.post("/checkout/:id", async (c) => {
    const body = await readJson(c.req.raw);
    const outcome = body.outcome === "decline" ? "decline" : "pay";
    return c.json(await ctx.sim!.completeCheckout(c.req.param("id"), outcome));
  });
  sim.post("/advance", async (c) => {
    const body = await readJson(c.req.raw);
    let seconds: number;
    if (body.to === "renewal") {
      const left = ctx.sim!.untilRenewal();
      if (left === null) throw new AppError(409, "No active subscription to renew.");
      seconds = left + 60;
    } else if (typeof body.days === "number" && body.days > 0 && body.days <= 400) {
      seconds = Math.round(body.days * DAY);
    } else throw new AppError(400, "Send { days: 1-400 } or { to: 'renewal' }.");
    await ctx.sim!.advance(seconds);
    return c.json({ now: ctx.clock.now() });
  });
  sim.post("/card", async (c) => {
    const body = await readJson(c.req.raw);
    if (body.mode !== "ok" && body.mode !== "decline") throw new AppError(400, "mode must be ok or decline");
    ctx.sim!.card = body.mode as CardMode;
    return c.json({ ok: true });
  });
  sim.post("/delivery", async (c) => {
    const body = await readJson(c.req.raw);
    const modes: DeliveryMode[] = ["normal", "duplicate", "reverse", "hold"];
    if (!modes.includes(body.mode as DeliveryMode)) throw new AppError(400, `mode must be one of ${modes.join(", ")}`);
    ctx.sim!.delivery = body.mode as DeliveryMode;
    return c.json({ ok: true });
  });
  sim.post("/api-down", async (c) => {
    const body = await readJson(c.req.raw);
    ctx.sim!.apiDown = body.down === true;
    return c.json({ ok: true });
  });
  sim.post("/deliver-held", async (c) => {
    await ctx.sim!.deliverHeld();
    return c.json({ ok: true });
  });
  sim.post("/redeliver-failed", async (c) => {
    await ctx.sim!.redeliverFailed();
    return c.json({ ok: true });
  });
  sim.post("/pay-open-invoice", async (c) => {
    await ctx.sim!.payOpenInvoice();
    return c.json({ ok: true });
  });
  sim.post("/cancel-now", async (c) => {
    await ctx.sim!.cancelNow();
    return c.json({ ok: true });
  });
  sim.post("/forged", async (c) => c.json({ status: await ctx.sim!.sendForged() }));
  sim.post("/reset", (c) => {
    ctx = make();
    if (ctx.sim) wireSim(ctx.sim, api);
    return c.json({ ok: true });
  });
  api.route("/sim", sim);

  return api;
}

async function readJson(req: Request): Promise<Record<string, unknown>> {
  const text = await req.text();
  if (!text) return {};
  try {
    const v: unknown = JSON.parse(text);
    if (v && typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>;
  } catch {
    // fall through
  }
  throw new AppError(400, "Request body must be a JSON object.");
}
