import { AppError } from "./types.ts";

export const MIN_SEATS = 1;
export const MAX_SEATS = 500;

export type SeatChange = { direction: "increase" | "decrease"; from: number; to: number };

/**
 * Checks a requested seat count. Increases are charged right away (prorated); decreases take effect
 * immediately without a refund, and can never go below the seats people already occupy.
 */
export function planSeatChange(current: number, used: number, requested: unknown): SeatChange {
  if (typeof requested !== "number" || !Number.isInteger(requested)) {
    throw new AppError(400, "Seat count must be a whole number.", "invalid_quantity");
  }
  if (requested < MIN_SEATS || requested > MAX_SEATS) {
    throw new AppError(400, `Seat count must be between ${MIN_SEATS} and ${MAX_SEATS}.`, "invalid_quantity");
  }
  if (requested === current) {
    throw new AppError(409, `You already have ${current} seats.`, "no_change");
  }
  if (requested < used) {
    const extra = used - requested;
    throw new AppError(
      409,
      `${used} seats are in use. Remove ${extra} member${extra === 1 ? "" : "s"} before going down to ${requested}.`,
      "below_used",
    );
  }
  return { direction: requested > current ? "increase" : "decrease", from: current, to: requested };
}

/**
 * Stripe-style proration for a quantity change: the price difference for the time left in the
 * period, in whole cents. Stripe prorates by the second; this does the same and rounds half up.
 * Used only by the offline simulator; with real Stripe the preview comes from the API.
 */
export function prorate(unitAmount: number, deltaSeats: number, periodStart: number, periodEnd: number, now: number): number {
  const total = periodEnd - periodStart;
  if (total <= 0) return 0;
  const left = Math.min(Math.max(periodEnd - now, 0), total);
  return Math.round((unitAmount * deltaSeats * left) / total);
}

/**
 * Adds whole months to a Unix time the way Stripe moves a monthly billing anchor: keep the anchor
 * day, and use the last day of the month when that day does not exist (Jan 31 -> Feb 28 -> Mar 31).
 */
export function addMonths(anchor: number, months: number): number {
  const d = new Date(anchor * 1000);
  const day = d.getUTCDate();
  const target = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + months, 1, d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds()));
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(day, lastDay));
  return Math.floor(target.getTime() / 1000);
}
