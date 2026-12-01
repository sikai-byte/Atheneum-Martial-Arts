import "./env-setup";
import { test, expect } from "@playwright/test";
import { runMembershipSummaryPass } from "../../src/lib/membershipSummary";
import { createMember, db } from "./helpers";

const MARKER = "MEMBERSHIP_MONTH_SUMMARY:2030-01";
const lastDay = new Date(2030, 0, 31, 9);

test.describe("monthly membership summary", () => {
  test("sends once on the last day of the month with ending, lapsed and archived members", async () => {
    await db.telemetryEvent.deleteMany({ where: { metadata: MARKER } });
    const ending = await createMember("summary.ending@test.local", "Summary Ending");
    const lapsed = await createMember("summary.lapsed@test.local", "Summary Lapsed");
    const archived = await createMember("summary.archived@test.local", "Summary Archived");
    const later = await createMember("summary.later@test.local", "Summary Later");
    await db.memberProfile.update({
      where: { id: ending.profile.id },
      data: { membershipType: "MONTHLY", membershipPlan: "Kids Quarterly", billingPeriod: "QUARTERLY", membershipRenewsAt: new Date(2030, 1, 8) },
    });
    await db.memberProfile.update({
      where: { id: lapsed.profile.id },
      data: { membershipType: "MONTHLY", membershipPlan: "Adult Monthly", membershipRenewsAt: new Date(2030, 0, 10) },
    });
    await db.memberProfile.update({
      where: { id: archived.profile.id },
      data: { membershipType: "MONTHLY", membershipPlan: "Adult Monthly", membershipRenewsAt: new Date(2029, 11, 5), inactiveAt: new Date(2030, 0, 5) },
    });
    await db.memberProfile.update({
      where: { id: later.profile.id },
      data: { membershipType: "MONTHLY", membershipPlan: "Adult Monthly", membershipRenewsAt: new Date(2030, 2, 15) },
    });

    try {
      // Not the last day of the month, or before the send hour: nothing goes out.
      expect(await runMembershipSummaryPass(db, new Date(2030, 0, 30, 9))).toBeNull();
      expect(await runMembershipSummaryPass(db, new Date(2030, 0, 31, 6))).toBeNull();

      const summary = await runMembershipSummaryPass(db, lastDay);
      expect(summary).not.toBeNull();
      const names = (rows: { name: string }[]) => rows.map((r) => r.name);
      expect(names(summary!.upcoming)).toContain("Summary Ending");
      expect(summary!.upcoming.find((r) => r.name === "Summary Ending")!.plan).toBe("Kids Quarterly, paid quarterly");
      expect(names(summary!.upcoming)).not.toContain("Summary Later");
      expect(names(summary!.overdue)).toContain("Summary Lapsed");
      expect(names(summary!.archived)).toContain("Summary Archived");
      expect(names(summary!.overdue)).not.toContain("Summary Archived");
      expect(await db.telemetryEvent.count({ where: { metadata: MARKER } })).toBe(1);

      // Only once per month; previews never record the marker.
      expect(await runMembershipSummaryPass(db, new Date(2030, 0, 31, 15))).toBeNull();
      expect(await runMembershipSummaryPass(db, new Date(2030, 0, 31, 15), { preview: true })).not.toBeNull();
      expect(await db.telemetryEvent.count({ where: { metadata: MARKER } })).toBe(1);
    } finally {
      await db.telemetryEvent.deleteMany({ where: { metadata: MARKER } });
      for (const m of [ending, lapsed, archived, later]) {
        await db.memberProfile.delete({ where: { id: m.profile.id } });
        await db.user.delete({ where: { id: m.user.id } });
        await db.household.delete({ where: { id: m.household.id } });
      }
    }
  });
});
