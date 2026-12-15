import { describe, expect, it } from "vitest";
import { type Entitlement, bannerFor, day, money } from "./api.ts";

const ent = (over: Partial<Entitlement>): Entitlement => ({
  access: "full",
  seatLimit: 5,
  seatsUsed: 3,
  canInvite: true,
  canChangeSeats: true,
  reason: "active",
  graceEndsAt: null,
  ...over,
});

describe("ui helpers", () => {
  it("formats cents and UTC dates", () => {
    expect(money(1200)).toBe("$12.00");
    expect(money(123456, "usd")).toBe("$1,234.56");
    expect(day(Date.UTC(2027, 0, 8, 23, 30) / 1000)).toBe("Jan 8, 2027");
  });

  it("picks a banner per billing state", () => {
    expect(bannerFor(ent({}), null)).toBeNull();
    const grace = bannerFor(ent({ access: "grace", reason: "payment_failed_grace", graceEndsAt: Date.UTC(2027, 0, 8) / 1000 }), null);
    expect(grace).toMatchObject({ tone: "warn", title: "Your last payment failed" });
    expect(grace!.body).toContain("Jan 8, 2027");
    expect(bannerFor(ent({ access: "read_only", reason: "unpaid" }), null)?.tone).toBe("danger");
    expect(bannerFor(ent({ access: "none", reason: "no_subscription" }), null)?.tone).toBe("info");
  });
});
