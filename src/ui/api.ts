// Types mirror the server's JSON. Kept separate from src/core so the browser bundle has no Node imports.

export type Access = "full" | "grace" | "read_only" | "none";

export interface Subscription {
  id: string;
  status: string;
  quantity: number;
  unitAmount: number;
  currency: string;
  currentPeriodStart: number;
  currentPeriodEnd: number;
  cancelAtPeriodEnd: boolean;
}

export interface Entitlement {
  access: Access;
  seatLimit: number;
  seatsUsed: number;
  canInvite: boolean;
  canChangeSeats: boolean;
  reason: string;
  graceEndsAt: number | null;
}

export interface Member {
  id: number;
  email: string;
  role: "owner" | "member";
}

export interface WebhookEntry {
  seq: number;
  eventId: string | null;
  type: string;
  receivedAt: number;
  outcome: "applied" | "duplicate" | "ignored" | "rejected" | "failed";
  detail: string;
}

export interface SimState {
  now: number;
  card: "ok" | "decline";
  delivery: "normal" | "duplicate" | "reverse" | "hold";
  apiDown: boolean;
  held: number;
  failed: number;
  untilRenewal: number | null;
  openInvoice: boolean;
  invoices: Array<{ id: string; amount: number; status: string; reason: string; created: number }>;
}

export interface AppState {
  mode: "stripe" | "simulator";
  now: number;
  workspace: { id: string; name: string };
  price: { id: string; unitAmount: number; currency: string };
  subscription: Subscription | null;
  entitlement: Entitlement;
  members: Member[];
  webhooks: WebhookEntry[];
  sim: SimState | null;
}

export interface SeatPreview {
  quantity: number;
  amountDueNow: number;
  nextInvoiceAmount: number;
  nextInvoiceAt: number;
  currency: string;
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, message: string, code: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

type Transport = (path: string, init: RequestInit) => Response | Promise<Response>;
let transport: Transport = (path, init) => fetch(path, init);

/** The public demo answers API calls inside the page instead of over the network (src/demo/start.ts). */
export function setTransport(t: Transport) {
  transport = t;
}

export async function api<T = unknown>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<T> {
  const res = await transport(`/api${path}`, {
    method,
    headers: { "content-type": "application/json", ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const data = (await res.json().catch(() => ({}))) as { error?: string; code?: string };
  if (!res.ok) throw new ApiError(res.status, data.error ?? `Request failed (${res.status})`, data.code ?? "error");
  return data as T;
}

export function money(cents: number, currency = "usd"): string {
  return new Intl.NumberFormat("en-US", { style: "currency", currency: currency.toUpperCase() }).format(cents / 100);
}

export function day(sec: number): string {
  return new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" }).format(sec * 1000);
}

export function dayTime(sec: number): string {
  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZone: "UTC",
  }).format(sec * 1000);
}

/** The banner for a workspace's billing state, or null when there is nothing to say. */
export function bannerFor(e: Entitlement, sub: Subscription | null): { tone: "info" | "warn" | "danger"; title: string; body: string } | null {
  switch (e.reason) {
    case "no_subscription":
      return { tone: "info", title: "No subscription yet", body: "Pick how many seats you need to start." };
    case "cancels_at_period_end":
      return { tone: "info", title: `Your plan ends on ${day(sub!.currentPeriodEnd)}`, body: "Everyone keeps access until then. You can resume any time before." };
    case "payment_failed_grace":
      return {
        tone: "warn",
        title: "Your last payment failed",
        body: `Everything keeps working until ${day(e.graceEndsAt!)}. Update your card before then to avoid read-only mode.`,
      };
    case "payment_failed_locked":
    case "unpaid":
      return { tone: "danger", title: "Read-only: payment overdue", body: "People can view their work but not change it. Pay the open invoice to restore access." };
    case "paused":
      return { tone: "danger", title: "Subscription paused", body: "The workspace is read-only while paused." };
    case "payment_incomplete":
      return { tone: "danger", title: "Payment not completed", body: "The first payment did not go through." };
    case "canceled":
      return { tone: "info", title: "Subscription ended", body: "Start a new one to give your team access again." };
    default:
      return null;
  }
}
