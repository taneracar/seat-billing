import { useCallback, useEffect, useId, useRef, useState } from "react";
import {
  type AppState,
  ApiError,
  type SeatPreview,
  type SimState,
  type WebhookEntry,
  api,
  bannerFor,
  day,
  dayTime,
  money,
} from "./api.ts";

type Notice = { tone: "ok" | "error"; text: string } | null;

export function App() {
  const [state, setState] = useState<AppState | null>(null);
  const [notice, setNotice] = useState<Notice>(null);
  const [checkoutId, setCheckoutId] = useState(() => new URLSearchParams(location.search).get("sim_checkout"));

  const refresh = useCallback(async () => setState(await api<AppState>("GET", "/state")), []);
  useEffect(() => {
    void refresh();
  }, [refresh]);

  /** Runs an action, shows its outcome, and always reloads state (webhooks may have changed it). */
  const run = useCallback(
    async (fn: () => Promise<unknown>, ok?: string) => {
      try {
        await fn();
        setNotice(ok ? { tone: "ok", text: ok } : null);
      } catch (err) {
        setNotice({ tone: "error", text: err instanceof ApiError || err instanceof Error ? err.message : String(err) });
      } finally {
        await refresh();
      }
    },
    [refresh],
  );

  const goHome = (query = "") => {
    history.pushState(null, "", `/${query}`);
    setCheckoutId(null);
  };

  if (!state) return <p className="loading">Loading billing…</p>;

  return (
    <div className="shell">
      <header className="top">
        <div>
          <p className="eyebrow">{state.workspace.name}</p>
          <h1>Billing</h1>
        </div>
        {state.mode === "simulator" && (
          <span className="pill pill-test" title="Payments go to an offline simulator, not Stripe">
            Test mode · offline simulator
          </span>
        )}
      </header>

      {import.meta.env.MODE === "demo" && <DemoNote />}

      <p className={`notice ${notice ? `notice-${notice.tone}` : ""}`} role="status" aria-live="polite">
        {notice?.text}
      </p>

      <div className="layout">
        <div className="main-col">
          {checkoutId ? (
            <SimCheckout
              id={checkoutId}
              state={state}
              onDone={(paid) =>
                run(async () => {
                  if (paid !== null) await api("POST", `/sim/checkout/${checkoutId}`, { outcome: paid ? "pay" : "decline" });
                  goHome(paid === null ? "?checkout=canceled" : "?checkout=success");
                }, paid ? "Payment received. Your subscription is active." : paid === null ? "Checkout canceled." : undefined)
              }
            />
          ) : (
            <>
              <Banner state={state} />
              {state.subscription && state.subscription.status !== "canceled" ? (
                <>
                  <PlanCard state={state} run={run} />
                  <SeatEditor state={state} run={run} />
                </>
              ) : (
                <StartPlan
                  state={state}
                  onCheckout={(seats) =>
                    run(async () => {
                      const { url } = await api<{ url: string }>("POST", "/checkout", { seats });
                      if (url.startsWith("/")) {
                        history.pushState(null, "", url);
                        setCheckoutId(new URL(url, location.origin).searchParams.get("sim_checkout"));
                      } else location.assign(url);
                    })
                  }
                />
              )}
              <Members state={state} run={run} />
              <WebhookLog entries={state.webhooks} />
            </>
          )}
        </div>
        {state.sim && <SimPanel sim={state.sim} hasSub={!!state.subscription} run={run} />}
      </div>
    </div>
  );
}

/** Shown only in the public demo build. */
function DemoNote() {
  return (
    <aside className="demo-note" aria-label="About this demo">
      <p>
        <strong>Public demo on a Stripe simulator.</strong> It is not connected to Stripe and no money moves. The billing API, SQLite and the
        simulator all run inside this browser tab, so your changes are only yours and reloading starts over.{" "}
        <a href="https://github.com/taneracar/seat-billing">Source and tests on GitHub</a>
      </p>
      <p>
        <strong>Try it:</strong> check out, then set the card to &ldquo;Declines&rdquo; and press &ldquo;Jump to renewal&rdquo;.
      </p>
    </aside>
  );
}

type Run = (fn: () => Promise<unknown>, ok?: string) => Promise<void>;

function Banner({ state }: { state: AppState }) {
  const b = bannerFor(state.entitlement, state.subscription);
  if (!b) return null;
  return (
    <section className={`banner banner-${b.tone}`} aria-label="Billing status">
      <strong>{b.title}</strong>
      <span>{b.body}</span>
    </section>
  );
}

function StartPlan({ state, onCheckout }: { state: AppState; onCheckout: (seats: number) => void }) {
  const used = state.members.length;
  const [seats, setSeats] = useState(Math.max(used, 5));
  const id = useId();
  return (
    <section className="card" aria-labelledby={`${id}-h`}>
      <h2 id={`${id}-h`}>Team plan</h2>
      <p className="muted">
        {money(state.price.unitAmount, state.price.currency)} per seat per month. {used} people are in this workspace, so you need at least {used} seats.
      </p>
      <div className="row">
        <Stepper label="Seats" value={seats} min={used} onChange={setSeats} />
        <p className="total">
          <span className="muted">Due today</span>
          <strong>{money(seats * state.price.unitAmount, state.price.currency)}</strong>
        </p>
      </div>
      <button className="btn btn-primary" onClick={() => onCheckout(seats)}>
        Continue to checkout
      </button>
    </section>
  );
}

function PlanCard({ state, run }: { state: AppState; run: Run }) {
  const sub = state.subscription!;
  const e = state.entitlement;
  const pct = Math.min(100, Math.round((e.seatsUsed / Math.max(e.seatLimit, 1)) * 100));
  const statusLabel = sub.cancelAtPeriodEnd ? "Ends at period end" : sub.status.replace("_", " ");
  return (
    <section className="card" aria-labelledby="plan-h">
      <div className="card-head">
        <h2 id="plan-h">Team plan</h2>
        <span className={`pill pill-${sub.status}`}>{statusLabel}</span>
      </div>
      <dl className="facts">
        <div>
          <dt>Seats</dt>
          <dd>
            {e.seatsUsed} of {e.seatLimit} used
          </dd>
        </div>
        <div>
          <dt>Monthly</dt>
          <dd>{money(sub.unitAmount * sub.quantity, sub.currency)}</dd>
        </div>
        <div>
          <dt>{sub.cancelAtPeriodEnd ? "Ends" : "Renews"}</dt>
          <dd>{day(sub.currentPeriodEnd)}</dd>
        </div>
      </dl>
      <div className="meter" role="meter" aria-label="Seats used" aria-valuemin={0} aria-valuemax={e.seatLimit} aria-valuenow={e.seatsUsed}>
        <span style={{ width: `${pct}%` }} />
      </div>
      {(sub.status === "active" || sub.status === "trialing") && (
        <button
          className="btn btn-quiet"
          onClick={() =>
            run(
              () => api("POST", "/cancel", { atPeriodEnd: !sub.cancelAtPeriodEnd }),
              sub.cancelAtPeriodEnd ? "Your plan will renew as usual." : `Your plan will end on ${day(sub.currentPeriodEnd)}.`,
            )
          }
        >
          {sub.cancelAtPeriodEnd ? "Resume plan" : "Cancel at period end"}
        </button>
      )}
    </section>
  );
}

function SeatEditor({ state, run }: { state: AppState; run: Run }) {
  const sub = state.subscription!;
  const e = state.entitlement;
  const [qty, setQty] = useState(sub.quantity);
  const [preview, setPreview] = useState<SeatPreview | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // One key per intended change: a double click or retry of the same change reuses it.
  const keyRef = useRef<{ qty: number; key: string } | null>(null);

  useEffect(() => setQty(sub.quantity), [sub.quantity]);
  useEffect(() => {
    setPreview(null);
    setPreviewError(null);
    if (qty === sub.quantity || !e.canChangeSeats) return;
    const ctrl = { stale: false };
    const t = setTimeout(async () => {
      try {
        const p = await api<SeatPreview>("GET", `/seats/preview?quantity=${qty}`);
        if (!ctrl.stale) setPreview(p);
      } catch (err) {
        if (!ctrl.stale) setPreviewError(err instanceof Error ? err.message : String(err));
      }
    }, 200);
    return () => {
      ctrl.stale = true;
      clearTimeout(t);
    };
  }, [qty, sub.quantity, e.canChangeSeats]);

  const submit = async () => {
    if (!keyRef.current || keyRef.current.qty !== qty) keyRef.current = { qty, key: `seats-${crypto.randomUUID()}` };
    setBusy(true);
    await run(() => api("POST", "/seats", { quantity: qty }, { "idempotency-key": keyRef.current!.key }), `Seats updated to ${qty}.`);
    setBusy(false);
  };

  const increase = qty > sub.quantity;
  return (
    <section className="card" aria-labelledby="seats-h">
      <h2 id="seats-h">Change seats</h2>
      {!e.canChangeSeats ? (
        <p className="muted">Seats can be changed once the subscription is in good standing.</p>
      ) : (
        <>
          <div className="row">
            <Stepper label="Seats" value={qty} min={1} onChange={setQty} />
            <div className="preview" aria-live="polite">
              {qty === sub.quantity && <span className="muted">Pick a new number of seats.</span>}
              {previewError && <span className="error-text">{previewError}</span>}
              {preview && (
                <>
                  <span>
                    {increase ? (
                      <>
                        <strong>{money(preview.amountDueNow, preview.currency)}</strong> charged today (prorated)
                      </>
                    ) : (
                      <>No refund for removed seats</>
                    )}
                  </span>
                  <span className="muted">
                    From {day(preview.nextInvoiceAt)}: {money(preview.nextInvoiceAmount, preview.currency)}/month
                  </span>
                </>
              )}
            </div>
          </div>
          <button className="btn btn-primary" disabled={busy || !preview} onClick={submit}>
            {busy ? "Updating…" : increase ? `Add ${qty - sub.quantity} seat${qty - sub.quantity === 1 ? "" : "s"}` : `Update to ${qty} seats`}
          </button>
        </>
      )}
    </section>
  );
}

function Members({ state, run }: { state: AppState; run: Run }) {
  const [email, setEmail] = useState("");
  const e = state.entitlement;
  const blocked = !e.canInvite;
  const why =
    e.access === "none"
      ? "Start a subscription to invite people."
      : e.access === "read_only"
        ? "Invites are paused while the workspace is read-only."
        : e.seatsUsed >= e.seatLimit
          ? `All ${e.seatLimit} seats are taken. Add a seat to invite someone.`
          : "";
  return (
    <section className="card" aria-labelledby="members-h">
      <div className="card-head">
        <h2 id="members-h">Members</h2>
        <span className="muted">{state.members.length} people</span>
      </div>
      <ul className="members">
        {state.members.map((m) => (
          <li key={m.id}>
            <span className="avatar" aria-hidden="true">
              {m.email[0]!.toUpperCase()}
            </span>
            <span className="email">{m.email}</span>
            {m.role === "owner" ? (
              <span className="pill">Owner</span>
            ) : (
              <button className="btn btn-quiet btn-small" onClick={() => run(() => api("DELETE", `/members/${m.id}`), `Removed ${m.email}.`)}>
                Remove<span className="sr-only"> {m.email}</span>
              </button>
            )}
          </li>
        ))}
      </ul>
      <form
        className="invite"
        onSubmit={(ev) => {
          ev.preventDefault();
          void run(async () => {
            await api("POST", "/members", { email });
            setEmail("");
          }, `Invited ${email.trim()}.`);
        }}
      >
        <label htmlFor="invite-email">Invite by email</label>
        <div className="invite-row">
          <input
            id="invite-email"
            type="email"
            required
            value={email}
            placeholder="name@company.com"
            onChange={(ev) => setEmail(ev.target.value)}
            disabled={blocked}
            aria-describedby={why ? "invite-why" : undefined}
          />
          <button className="btn" type="submit" disabled={blocked}>
            Invite
          </button>
        </div>
        {why && (
          <p id="invite-why" className="muted small">
            {why}
          </p>
        )}
      </form>
    </section>
  );
}

const OUTCOME_LABEL: Record<WebhookEntry["outcome"], string> = {
  applied: "Applied",
  duplicate: "Duplicate",
  ignored: "Ignored",
  rejected: "Rejected",
  failed: "Failed",
};

function WebhookLog({ entries }: { entries: WebhookEntry[] }) {
  return (
    <section className="card" aria-labelledby="log-h">
      <h2 id="log-h">Webhook log</h2>
      <p className="muted small">Every delivery from Stripe, newest first. Duplicates and bad signatures are recorded too.</p>
      {entries.length === 0 ? (
        <p className="muted">No webhooks yet.</p>
      ) : (
        <div className="table-wrap" tabIndex={0} aria-label="Webhook log table">
          <table className="log-table">
            <thead>
              <tr>
                <th scope="col">Time (UTC)</th>
                <th scope="col">Event</th>
                <th scope="col">Outcome</th>
                <th scope="col">Detail</th>
              </tr>
            </thead>
            <tbody>
              {entries.map((w) => (
                <tr key={w.seq}>
                  <td className="nowrap">{dayTime(w.receivedAt)}</td>
                  <td>
                    <code>{w.type}</code>
                  </td>
                  <td>
                    <span className={`tag tag-${w.outcome}`}>{OUTCOME_LABEL[w.outcome]}</span>
                  </td>
                  <td className="detail">{w.detail}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function SimCheckout({ id, state, onDone }: { id: string; state: AppState; onDone: (paid: boolean | null) => void }) {
  return (
    <section className="card checkout" aria-labelledby="co-h">
      <p className="pill pill-test">Simulated checkout · no real payment</p>
      <h2 id="co-h">Pay {state.workspace.name}</h2>
      <p className="muted">
        In production this is Stripe&apos;s hosted Checkout page. Session <code>{id}</code>.
      </p>
      <div className="co-actions">
        <button className="btn btn-primary" onClick={() => onDone(true)}>
          Pay with test card
        </button>
        <button className="btn" onClick={() => onDone(false)}>
          Use a card that declines
        </button>
        <button className="btn btn-quiet" onClick={() => onDone(null)}>
          Back
        </button>
      </div>
    </section>
  );
}

function SimPanel({ sim, hasSub, run }: { sim: SimState; hasSub: boolean; run: Run }) {
  const post = (path: string, body?: unknown, ok?: string) => run(() => api("POST", `/sim${path}`, body), ok);
  return (
    <aside className="sim" aria-labelledby="sim-h">
      <h2 id="sim-h">Stripe simulator</h2>
      <p className="small">Offline stand-in for Stripe, the customer&apos;s bank and the passing of time. Not real Stripe.</p>

      <div className="sim-block">
        <p className="sim-label">Clock</p>
        <p className="clock">{dayTime(sim.now)} UTC</p>
        <div className="btn-group">
          <button className="btn btn-small" onClick={() => post("/advance", { days: 1 })}>
            +1 day
          </button>
          <button className="btn btn-small" onClick={() => post("/advance", { days: 7 })}>
            +7 days
          </button>
          <button className="btn btn-small" disabled={sim.untilRenewal === null} onClick={() => post("/advance", { to: "renewal" })}>
            Jump to renewal
          </button>
        </div>
      </div>

      <fieldset className="sim-block">
        <legend className="sim-label">Customer&apos;s card</legend>
        {(["ok", "decline"] as const).map((m) => (
          <label key={m} className="radio">
            <input type="radio" name="card" checked={sim.card === m} onChange={() => post("/card", { mode: m })} />
            {m === "ok" ? "Works" : "Declines"}
          </label>
        ))}
        <button className="btn btn-small" disabled={!sim.openInvoice} onClick={() => post("/pay-open-invoice", undefined, "Retried the open invoice.")}>
          Retry open invoice now
        </button>
      </fieldset>

      <fieldset className="sim-block">
        <legend className="sim-label">Webhook delivery</legend>
        {(
          [
            ["normal", "In order"],
            ["duplicate", "Each twice"],
            ["reverse", "Newest first"],
            ["hold", "Hold"],
          ] as const
        ).map(([m, label]) => (
          <label key={m} className="radio">
            <input type="radio" name="delivery" checked={sim.delivery === m} onChange={() => post("/delivery", { mode: m })} />
            {label}
          </label>
        ))}
        <div className="btn-group">
          <button className="btn btn-small" disabled={sim.held === 0} onClick={() => post("/deliver-held")}>
            Deliver held ({sim.held})
          </button>
          <button className="btn btn-small" disabled={sim.failed === 0} onClick={() => post("/redeliver-failed")}>
            Retry failed ({sim.failed})
          </button>
        </div>
        <label className="check">
          <input type="checkbox" checked={sim.apiDown} onChange={(ev) => post("/api-down", { down: ev.target.checked })} />
          Stripe API unreachable
        </label>
        <button className="btn btn-small" onClick={() => post("/forged", undefined, "Sent a webhook signed with the wrong secret.")}>
          Send forged webhook
        </button>
      </fieldset>

      <div className="sim-block">
        <p className="sim-label">Customer actions</p>
        <button className="btn btn-small" disabled={!hasSub} onClick={() => post("/cancel-now", undefined, "Customer canceled in the portal.")}>
          Cancel now (portal)
        </button>
      </div>

      {sim.invoices.length > 0 && (
        <div className="sim-block">
          <p className="sim-label">Recent invoices</p>
          <ul className="invoices">
            {sim.invoices.map((i) => (
              <li key={i.id}>
                <span>{money(i.amount)}</span>
                <span className="muted">{i.reason.replace("subscription_", "")}</span>
                <span className={`tag tag-${i.status === "paid" ? "applied" : "failed"}`}>{i.status}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      <button className="btn btn-quiet btn-small" onClick={() => post("/reset", undefined, "Demo reset.")}>
        Reset demo
      </button>
    </aside>
  );
}

function Stepper({ label, value, min, onChange }: { label: string; value: number; min: number; onChange: (n: number) => void }) {
  const id = useId();
  const clamp = (n: number) => Math.min(500, Math.max(min, n));
  return (
    <div className="stepper">
      <label htmlFor={id}>{label}</label>
      <div className="stepper-row">
        <button type="button" className="btn btn-icon" aria-label={`Fewer ${label.toLowerCase()}`} disabled={value <= min} onClick={() => onChange(clamp(value - 1))}>
          −
        </button>
        <input
          id={id}
          type="number"
          inputMode="numeric"
          min={min}
          max={500}
          value={value}
          onChange={(ev) => {
            const n = Number.parseInt(ev.target.value, 10);
            if (Number.isFinite(n)) onChange(clamp(n));
          }}
        />
        <button type="button" className="btn btn-icon" aria-label={`More ${label.toLowerCase()}`} disabled={value >= 500} onClick={() => onChange(clamp(value + 1))}>
          +
        </button>
      </div>
    </div>
  );
}
