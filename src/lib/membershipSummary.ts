import type { PrismaClient } from "@prisma/client";
import { prisma } from "./db";
import { appUrl, sendEmail } from "./email";
import { billingPeriodLabel } from "./format";

const HOUR_MS = 60 * 60 * 1000;
const SEND_HOUR = 8;
const MARKER_PREFIX = "MEMBERSHIP_MONTH_SUMMARY:";

type SummaryRow = { id: string; name: string; plan: string; date: string; contact: string };

export type MembershipSummary = {
  upcoming: SummaryRow[];
  overdue: SummaryRow[];
  archived: SummaryRow[];
  punchPasses: SummaryRow[];
};

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

const shortDate = (d: Date) => d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
const monthName = (d: Date) => d.toLocaleDateString("en-US", { month: "long" });

function isLastDayOfMonth(now: Date): boolean {
  const tomorrow = new Date(now);
  tomorrow.setDate(now.getDate() + 1);
  return tomorrow.getDate() === 1;
}

/** Collects memberships that need staff attention: ending through the end of next month, already lapsed, archived this month, or punch passes nearly used up. */
export async function buildMembershipSummary(
  db: PrismaClient = prisma,
  now: Date = new Date(),
  archivedSince: Date = new Date(now.getFullYear(), now.getMonth(), 1)
): Promise<MembershipSummary> {
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const endOfNextMonth = new Date(now.getFullYear(), now.getMonth() + 2, 1);

  const profiles = await db.memberProfile.findMany({
    where: { deactivatedAt: null, membershipType: { in: ["MONTHLY", "TRIAL", "PUNCH_PASS"] } },
    include: { user: true, household: { include: { users: true } } },
    orderBy: [{ membershipRenewsAt: "asc" }, { name: "asc" }],
  });
  const archivedProfiles = await db.memberProfile.findMany({
    where: { deactivatedAt: null, inactiveAt: { gte: archivedSince, lte: now } },
    include: { user: true, household: { include: { users: true } } },
    orderBy: [{ inactiveAt: "asc" }, { name: "asc" }],
  });

  const row = (p: (typeof archivedProfiles)[number], date: string): SummaryRow => {
    const account =
      (p.user && !p.user.deactivatedAt ? p.user : null) ??
      p.household.users.find((u) => u.role === "PARENT" && !u.deactivatedAt);
    const billing = billingPeriodLabel(p);
    const plan =
      p.membershipType === "TRIAL"
        ? "Trial"
        : [p.membershipPlan ?? "Membership", billing?.toLowerCase()].filter(Boolean).join(", ");
    return { id: p.id, name: p.name, plan, date, contact: account?.email ?? "no account" };
  };

  const renewing = profiles.filter((p) => p.membershipType !== "PUNCH_PASS" && p.membershipRenewsAt);
  return {
    upcoming: renewing
      .filter((p) => !p.inactiveAt && p.membershipRenewsAt! >= startOfToday && p.membershipRenewsAt! < endOfNextMonth)
      .map((p) => row(p, shortDate(p.membershipRenewsAt!))),
    overdue: renewing
      .filter((p) => !p.inactiveAt && p.membershipRenewsAt! < startOfToday)
      .map((p) => row(p, shortDate(p.membershipRenewsAt!))),
    archived: archivedProfiles.map((p) => row(p, p.membershipRenewsAt ? shortDate(p.membershipRenewsAt) : "")),
    punchPasses: profiles
      .filter(
        (p) =>
          p.membershipType === "PUNCH_PASS" &&
          !p.inactiveAt &&
          p.punchPassTotal &&
          p.punchPassTotal - p.punchPassUsed <= 1
      )
      .map((p) =>
        row(p, `${Math.max(p.punchPassTotal! - p.punchPassUsed, 0)} of ${p.punchPassTotal} left`)
      ),
  };
}

function section(title: string, dateLabel: string, rows: SummaryRow[], empty: string): string {
  const body =
    rows.length === 0
      ? `<p style="color:#666;margin:4px 0 0">${empty}</p>`
      : `<table style="width:100%;border-collapse:collapse;font-size:14px;margin-top:4px">
          <tr style="text-align:left;color:#666"><th style="padding:4px 6px 4px 0">Member</th><th style="padding:4px 6px">Plan</th><th style="padding:4px 6px">${dateLabel}</th><th style="padding:4px 0 4px 6px">Account</th></tr>
          ${rows
            .map(
              (r) => `<tr style="border-top:1px solid #e7e5e4">
                <td style="padding:6px 6px 6px 0"><a href="${appUrl()}/admin/member/${r.id}" style="color:#0039b7">${escapeHtml(r.name)}</a></td>
                <td style="padding:6px">${escapeHtml(r.plan)}</td>
                <td style="padding:6px;white-space:nowrap">${escapeHtml(r.date)}</td>
                <td style="padding:6px 0 6px 6px">${escapeHtml(r.contact)}</td>
              </tr>`
            )
            .join("")}
        </table>`;
  return `<h3 style="margin:24px 0 0;font-size:16px">${title} (${rows.length})</h3>${body}`;
}

export function membershipSummaryHtml(summary: MembershipSummary, now: Date): string {
  const next = new Date(now.getFullYear(), now.getMonth() + 1, 1);
  return `<div style="font-family:sans-serif;max-width:640px;margin:0 auto">
    <h2 style="color:#0039b7">Atheneum Martial Arts</h2>
    <p>Membership summary for <strong>${monthName(now)}</strong>. Update the renewal date on a member's page once they re-up; members are archived automatically 30 days after their membership ends.</p>
    ${section(`Ending from today through ${monthName(next)}`, "Ends", summary.upcoming, "None.")}
    ${section("Ended and not renewed yet", "Ended", summary.overdue, "None — everyone is up to date.")}
    ${section("Archived since the last summary", "Ended", summary.archived, "None.")}
    ${section("Punch passes on their last class", "Left", summary.punchPasses, "None.")}
    <p style="margin-top:24px"><a href="${appUrl()}/admin">Open the admin page</a></p>
  </div>`;
}

/**
 * Emails admins the membership summary on the last day of each month (from
 * SEND_HOUR local time), at most once per month. `preview` sends it now
 * without recording the monthly marker.
 */
export async function runMembershipSummaryPass(
  db: PrismaClient = prisma,
  now: Date = new Date(),
  opts: { preview?: boolean } = {}
): Promise<MembershipSummary | null> {
  const marker = `${MARKER_PREFIX}${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
  if (!opts.preview) {
    if (!isLastDayOfMonth(now) || now.getHours() < SEND_HOUR) return null;
    const sent = await db.telemetryEvent.findFirst({ where: { type: "AUTOMATED_EMAIL", metadata: marker } });
    if (sent) return null;
  }
  // Archives since the previous summary, so ones made after last month's send aren't missed.
  const previous = await db.telemetryEvent.findFirst({
    where: { type: "AUTOMATED_EMAIL", metadata: { startsWith: MARKER_PREFIX } },
    orderBy: { createdAt: "desc" },
  });
  const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);
  const archivedSince =
    previous && previous.createdAt < startOfMonth ? previous.createdAt : startOfMonth;

  const admins = await db.user.findMany({
    where: { role: "ADMIN", deactivatedAt: null },
    select: { email: true },
  });
  if (admins.length === 0) return null;

  const summary = await buildMembershipSummary(db, now, archivedSince);
  const subject = `${monthName(now)} membership summary: ${summary.upcoming.length} ending soon, ${summary.overdue.length} not renewed`;
  const html = membershipSummaryHtml(summary, now);
  const failures: unknown[] = [];
  for (const admin of admins) {
    try {
      await sendEmail(admin.email, subject, html);
    } catch (err) {
      console.error(`[membership-summary] Send to ${admin.email} failed:`, err);
      failures.push(err);
    }
  }
  if (failures.length === admins.length) throw failures[0];
  if (!opts.preview) {
    await db.telemetryEvent.create({ data: { type: "AUTOMATED_EMAIL", metadata: marker } });
  }
  return summary;
}

export function startMembershipSummarySchedule(): void {
  const globalState = globalThis as unknown as {
    membershipSummaryTimer?: ReturnType<typeof setInterval>;
  };
  if (globalState.membershipSummaryTimer) return;

  const tick = async () => {
    try {
      if (await runMembershipSummaryPass()) console.log("[membership-summary] Monthly summary sent");
    } catch (err) {
      console.error("[membership-summary] Summary pass failed:", err);
    }
  };
  void tick();
  globalState.membershipSummaryTimer = setInterval(tick, HOUR_MS);
}
