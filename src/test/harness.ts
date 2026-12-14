import { type Ctx, WORKSPACE, createApi, createCtx } from "../server/app.ts";

/** The whole app (HTTP API + offline Stripe simulator) in one process, driven over HTTP. */
export function harness() {
  let current!: Ctx;
  const api = createApi(() => (current = createCtx()));

  async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
    const res = await api.request(`/api${path}`, {
      method,
      headers: { "content-type": "application/json", ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    return { status: res.status, body: text ? (JSON.parse(text) as Record<string, any>) : {} };
  }

  return {
    api,
    call,
    get ctx() {
      return current;
    },
    get sim() {
      return current.sim!;
    },
    record: () => current.store.getBilling(WORKSPACE)!,
    entitlement: () => current.billing.entitlement(WORKSPACE),
    state: async () => (await call("GET", "/state")).body,
    /** Runs checkout for `seats` and pays it with the simulator. */
    async subscribe(seats = 5) {
      const start = await call("POST", "/checkout", { seats });
      if (start.status !== 200) throw new Error(`checkout failed: ${JSON.stringify(start.body)}`);
      const id = new URL(start.body.url, "http://x").searchParams.get("sim_checkout")!;
      const paid = await call("POST", `/sim/checkout/${id}`, { outcome: "pay" });
      if (paid.status !== 200) throw new Error(`pay failed: ${JSON.stringify(paid.body)}`);
      return id;
    },
    async invite(email: string) {
      return call("POST", "/members", { email });
    },
    async advanceDays(days: number) {
      return call("POST", "/sim/advance", { days });
    },
    async card(mode: "ok" | "decline") {
      return call("POST", "/sim/card", { mode });
    },
  };
}

export const DAY = 86_400;
