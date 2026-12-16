# seat-billing

Seat-based SaaS subscriptions on Stripe: a team buys seats through Checkout, invites people up to the seat limit, adds or removes seats with a prorated price preview, and keeps working for a grace period when a renewal payment fails. The interesting part is the webhook handling, written for how Stripe actually delivers events: signed, at least once, and in no guaranteed order.

**Live demo:** https://seat-billing.vercel.app (runs on the Stripe simulator, not Stripe; see [Public demo](#public-demo))

**Runs fully offline.** No Stripe account or key was used to build or test this. All tests and the demo run against an **offline Stripe simulator** (`src/fakes/fakeStripe.ts`) that imitates Stripe's object shapes, idempotency keys, signed webhooks, renewals and payment retries. Amounts and dates in the screenshots come from that simulator, not from real billing. A real Stripe adapter is included and type-checked, but it has **not** been run against the Stripe API.

![Billing page after a failed renewal: grace banner, plan, members, webhook log and the simulator panel](docs/grace-desktop.png)

## What it does

- **Checkout.** The app creates the Stripe customer first (with the workspace id in metadata), stores it, then opens a Checkout session. Any webhook that arrives later, in any order, can be matched to the workspace.
- **Entitlements** (`src/core/entitlement.ts`). A pure function turns the stored subscription plus the clock into what the workspace may do: `full`, `grace`, `read_only` or `none`, the seat limit, and whether invites and seat changes are allowed.
- **Seats.** Invites stop at the seat limit; the check and the insert happen in one SQLite transaction so two invites can't both take the last seat. Increases are charged right away, prorated by the second, and only applied if that charge succeeds (Stripe's `payment_behavior=pending_if_incomplete`). Decreases take effect immediately with no refund, and can't go below the seats in use.
- **Dunning.** When a renewal fails, the workspace keeps full use for 7 days, counted from the first failure. After that it is read-only. The simulator retries the invoice on days 3, 5 and 7, then marks the subscription `unpaid`. Paying the open invoice restores access.
- **Cancel at period end / resume.**
- **Webhook log** in the UI: every delivery with its outcome (applied, duplicate, ignored, rejected, failed).
- **Simulator panel** for the demo: move the clock, make the card decline, deliver webhooks twice / newest first / held, make the Stripe API unreachable, send a forged webhook, cancel from the "portal".

## Design decisions

1. **Verify the raw body first.** The webhook route reads the body as text and passes it with the `Stripe-Signature` header to the official SDK's `webhooks.constructEvent`. Nothing is parsed or re-serialized before that. Missing signature, wrong secret or a body changed after signing → 400, logged as `rejected`.
2. **Skip what was already handled.** Stripe delivers at least once. Event ids are checked before any work; a unique index on handled event ids is a second line of defense if two copies race.
3. **Don't trust the event's copy of the subscription.** Stripe doesn't guarantee order, so an older `customer.subscription.updated` can arrive after a newer one. Each event is only used as a signal: the handler fetches the subscription fresh and stores that. Any order of any number of copies ends in the same state (there is a property test for this).
4. **A failure means 500 and nothing recorded.** If Stripe can't be reached while handling an event, the handler returns 500 and doesn't mark the event as handled, so Stripe's retry applies it.
5. **Grace can't be extended or restarted by old news.** The grace clock is the earliest failure time seen. A `invoice.payment_failed` redelivered after the invoice was paid doesn't put the workspace back into dunning, because the fresh subscription is `active`.
6. **One subscription per workspace.** Late events about an ended subscription are ignored once the workspace has a new one.
7. **Idempotency-Key on seat changes.** The UI makes one key per intended change, so a double click or retry returns the first response instead of charging twice. The same key with a different body gets a 422. The key is also passed on to Stripe.
8. **Read-your-writes.** After a seat change the app stores the subscription Stripe returned right away; the webhook that follows confirms it.
9. **Current API shape.** Since Stripe API 2025-03-31 the billing period lives on the subscription item, and an invoice's subscription is under `parent.subscription_details`. The mapper reads both from there (older invoices' top-level `subscription` is also accepted).

## Stack

TypeScript on Node 22.18+ (runs `.ts` directly), Hono 5, `node:sqlite`, the official `stripe` SDK (v23, API `2026-11-18`), React 19 + Vite 8. Vitest 5 with fast-check, Playwright with axe-core. In dev the API runs inside the Vite server on one port.

## Run it

```bash
npm install
npm run dev            # http://localhost:5213, offline simulator
npm test               # unit + integration tests
npm run e2e            # Playwright, desktop + Pixel 7
npm run build && npm start   # built UI + API on :8787
```

To use real Stripe (untested here), set `STRIPE_SECRET_KEY` (a `sk_test_` key), `STRIPE_PRICE_ID` (a recurring per-seat price) and `STRIPE_WEBHOOK_SECRET`, then `npm run build && npm start` and forward events with `stripe listen --forward-to localhost:8787/api/webhooks/stripe`. The simulator routes are off in that mode.

## Public demo

https://seat-billing.vercel.app is a static build (`npm run build:demo`) of the same code. The Hono API, the billing and webhook logic, the simulator and SQLite (the official WebAssembly build, standing in for `node:sqlite`) all run inside the visitor's browser tab. Serverless functions have no lasting disk and may run as several instances, so a shared in-memory database would lose or mix state there; this way each visitor gets an isolated workspace.

What that means: reloading the page starts over, nothing is sent to a server, and webhooks are signed and verified with the Stripe SDK but delivered in-process. It shows the billing logic, not a production deployment. Real billing has to run on a server, where the webhook secret stays private; that is what `npm start` does.

## How it was tested

- **61 Vitest tests**: entitlement rules and the grace boundary, seat rules, proration, Stripe-style month arithmetic (Jan 31 → Feb 28 → Mar 31, leap years), the Stripe → app mapper, and HTTP-level flows through the whole app with the simulator: checkout, invites and the last-seat race, seat changes, declines, Idempotency-Key replay and mismatch, renewals, the full dunning timeline, cancel/resume, forged and tampered webhooks, duplicates, newest-first delivery, an API outage with redelivery, stale failures and stale subscriptions. Property tests (fast-check) check that applying a snapshot is idempotent and that a shuffled, duplicated event stream converges.
- **10 Playwright tests** (5 specs × desktop Chrome and Pixel 7) on the real UI, including axe checks in light and dark mode. The same tests run against the demo build (`DEMO=1 npm run e2e`) and passed against the public URL (`DEMO_URL=https://seat-billing.vercel.app npm run e2e`).
- **Mutation check**: 9 deliberate bugs, one at a time (dedupe off, grace off by one, dunning restarting, stale failure restarting dunning, old subscription replacing new, seat limit not checked, signature not verified, trusting the event payload, Idempotency-Key ignored). All 9 make the tests fail. The first run missed "dedupe off" because the unique index still logged the copy as a duplicate; the test now also checks that a copy causes no Stripe read.
- `npm start` was smoke-tested: the built UI loads, `/api/state` answers, and a request with a bad signature gets 400.

## Honest limits

- **Never run against real Stripe.** The simulator follows Stripe's documented behavior as I understand it, but it is a simplification: fixed retry days instead of Smart Retries, no taxes, no coupons, no trials, no 3-D Secure, no renewal while `unpaid`, and its proration is a per-second estimate where Stripe's preview API is the real answer.
- **One demo workspace, no auth.** A real app would take the workspace from the signed-in user and limit billing to owners.
- SQLite in memory for the demo. The schema is plain SQL and would move to Postgres, but that was not done.
- Concurrent requests with the same Idempotency-Key can both reach Stripe before either is stored. Stripe's own idempotency on the same key makes that safe, but the app doesn't lock.
- Read-only mode is only an entitlement value here; there is no product behind it to make read-only.
- Not checked with a screen reader.
