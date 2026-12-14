// Domain types. Times are Unix seconds (as Stripe sends them); money is integer cents.

/** Stripe subscription statuses (https://docs.stripe.com/api/subscriptions/object#subscription_object-status). */
export type SubStatus =
  | "incomplete"
  | "incomplete_expired"
  | "trialing"
  | "active"
  | "past_due"
  | "canceled"
  | "unpaid"
  | "paused";

/** The part of a Stripe subscription this app relies on, read fresh from the API. */
export interface SubscriptionSnapshot {
  id: string;
  customerId: string;
  status: SubStatus;
  quantity: number;
  priceId: string;
  unitAmount: number;
  currency: string;
  currentPeriodStart: number;
  currentPeriodEnd: number;
  cancelAtPeriodEnd: boolean;
  workspaceId: string | null;
}

/** What the app has stored about one workspace's billing. */
export interface BillingRecord {
  workspaceId: string;
  customerId: string | null;
  subscription: SubscriptionSnapshot | null;
  /** When this workspace first fell behind on payment in the current episode. Cleared once paid. */
  dunningStartedAt: number | null;
}

export type Access = "full" | "grace" | "read_only" | "none";

export interface Entitlement {
  access: Access;
  /** Seats paid for. 0 without a subscription. */
  seatLimit: number;
  seatsUsed: number;
  canInvite: boolean;
  canChangeSeats: boolean;
  /** Short machine-readable reason, also used by the UI to pick a banner. */
  reason:
    | "no_subscription"
    | "payment_incomplete"
    | "active"
    | "cancels_at_period_end"
    | "payment_failed_grace"
    | "payment_failed_locked"
    | "unpaid"
    | "paused"
    | "canceled";
  graceEndsAt: number | null;
}

export interface SeatPreview {
  quantity: number;
  /** Prorated amount charged right away (0 for decreases: no refunds). */
  amountDueNow: number;
  /** The next regular invoice at the new quantity. */
  nextInvoiceAmount: number;
  nextInvoiceAt: number;
  currency: string;
}

export interface Member {
  id: number;
  email: string;
  role: "owner" | "member";
  addedAt: number;
}

export type EventOutcome = "applied" | "duplicate" | "ignored" | "rejected" | "failed";

export interface WebhookLogEntry {
  seq: number;
  eventId: string | null;
  type: string;
  receivedAt: number;
  outcome: EventOutcome;
  detail: string;
}

/** Errors the HTTP layer turns into status codes. */
export class AppError extends Error {
  readonly status: 400 | 402 | 403 | 404 | 409 | 422 | 500 | 502;
  readonly code: string;
  constructor(status: AppError["status"], message: string, code = "error") {
    super(message);
    this.status = status;
    this.code = code;
  }
}
