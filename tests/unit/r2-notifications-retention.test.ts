// R2 build: notification preferences and daily summary (R1), decide from the email (R2), retention (P4, N6).
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import crypto from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { closeDb, platformDb, schema, withFirm } from "@/lib/db";
import { ownerDb, provisionFirm, seedNationalHolidays } from "@/db/seed/provision";
import type { Ctx } from "@/modules/identity/actor";
import * as hr from "@/modules/hr";
import { retentionReview, setRetention, updatePerson } from "@/modules/admin";
import { dispatchDigests, dispatchDue, enqueue } from "@/modules/notifications";
import { requestLeave } from "@/modules/leave";
import { describeEmailAction, performEmailAction } from "@/modules/leave/email-actions";
import { signToken } from "@/lib/crypto";

const mail = vi.hoisted(() => ({ sent: [] as { to: string; subject: string; text: string }[] }));
vi.mock("@/lib/mail", () => ({ sendMail: vi.fn(async (_f: unknown, m: { to: string; subject: string; text: string }) => { mail.sent.push(m); return { providerMessageId: "x" }; }) }));

vi.useFakeTimers({ toFake: ["Date"] });
vi.setSystemTime(new Date("2026-11-03T08:00:00+02:00"));

let firmId = "";
const ids: Record<string, string> = {};
const firmRow = async () => (await platformDb.select().from(schema.firms).where(eq(schema.firms.id, firmId)))[0];
async function ctxFor(who: string): Promise<Ctx> {
  const person = await withFirm(firmId, async tx => (await tx.select().from(schema.people).where(eq(schema.people.id, ids[who])))[0]);
  return { firm: await firmRow(), person, actor: { firmId, personId: person.id, kind: "person" }, isManager: who === "manager" };
}

beforeAll(async () => {
  const { db, end } = ownerDb();
  await seedNationalHolidays(db, [2026, 2027]);
  const r = await provisionFirm(db, {
    slug: `nr-${crypto.randomBytes(4).toString("hex")}`, legalName: "NR Test", displayName: "NR Test", hosts: [`nr-${crypto.randomUUID()}.test`],
    admin: { firstName: "Hr", lastName: "Admin", email: `hr-${crypto.randomUUID()}@nr.test` },
  });
  firmId = r.firm.id; ids.admin = r.adminId;
  await db.transaction(async tx => {
    await tx.execute(sql`select set_config('app.firm_id', ${firmId}, true)`);
    const mk = async (first: string, reportsToId: string | null, extra: Record<string, unknown> = {}) => (await tx.insert(schema.people).values({
      firmId, firstName: first, lastName: "T", workEmail: `${first.toLowerCase()}-${crypto.randomUUID()}@nr.test`, reportsToId,
      startDate: "2024-02-01", onboardingStatus: "complete", employmentStatus: "active", ...extra,
    }).returning())[0].id;
    ids.manager = await mk("Manager", null, { role: "manager" });
    ids.staff = await mk("Staff", ids.manager);
    ids.other = await mk("Other", ids.manager);
    ids.left = await mk("Left", ids.manager, { deactivatedAt: new Date("2023-06-30T16:00:00Z"), lastWorkingDay: "2023-06-30", employmentStatus: "offboarded" });
    ids.recent = await mk("Recent", ids.manager, { deactivatedAt: new Date("2026-09-30T16:00:00Z"), lastWorkingDay: "2026-09-30", employmentStatus: "offboarded" });
  });
  await end();
});
afterAll(async () => { await closeDb(); vi.useRealTimers(); });

const queue = (key: string, to: string, templateKey = "leave.cancelled") => withFirm(firmId, tx => enqueue(tx, { firmId, recipientId: ids[to], templateKey,
  payload: { requester: key, type: "annual", start: "1 Dec", end: "2 Dec", person: "X", firm: "NR", link: "http://x/" }, dedupeKey: key }));
const row = (key: string) => withFirm(firmId, async tx => (await tx.select().from(schema.notifications).where(eq(schema.notifications.dedupeKey, `${key}:email`)))[0]);

describe("notification preferences and the daily summary (R1)", () => {
  it("holds a person's email for one summary a day when they choose that, except their invitation", async () => {
    await hr.setNotifyMode(await ctxFor("staff"), { mode: "digest" });
    await queue("a", "staff"); await queue("b", "staff"); await queue("invite", "staff", "onboarding.invite"); await queue("c", "other");
    mail.sent.length = 0;
    await dispatchDue(await firmRow());
    const staffEmail = (await ctxFor("staff")).person.workEmail;
    expect(mail.sent.filter(m => m.to === staffEmail).map(m => m.subject)).toEqual([expect.stringMatching(/Welcome|invit/i)]);   // only the invitation went straight out
    expect(mail.sent.filter(m => m.to !== staffEmail).length).toBe(1);                                                              // the other person is unaffected
    expect((await row("a")).status).toBe("queued");
    mail.sent.length = 0;
    expect(await dispatchDigests(await firmRow())).toMatchObject({ summaries: 1, items: 2 });
    expect(mail.sent.length).toBe(1);
    expect(mail.sent[0].subject).toBe("People Portal: 2 updates");
    expect(mail.sent[0].text).toMatch(/1\. Leave cancelled: a[\s\S]*2\. Leave cancelled: b/);
    expect([(await row("a")).status, (await row("b")).status]).toEqual(["sent", "sent"]);
    expect((await dispatchDigests(await firmRow())).summaries).toBe(0);
  });
  it("switching back to immediate releases what was held, and an unknown setting is refused", async () => {
    await queue("held", "staff");
    await hr.setNotifyMode(await ctxFor("staff"), { mode: "immediate" });
    mail.sent.length = 0;
    await dispatchDue(await firmRow());
    expect(mail.sent.map(m => m.subject)).toEqual(["Leave cancelled: held"]);
    await expect(hr.setNotifyMode(await ctxFor("staff"), { mode: "never" })).rejects.toThrow(/Choose how/);
  });
});

describe("deciding leave from the email (R2)", () => {
  const linksFor = async (requestId: string) => {
    const n = await withFirm(firmId, async tx => (await tx.select().from(schema.notifications)).find(x => x.dedupeKey === `leave:${requestId}:submitted:email`)!);
    const p = n.payload as { approveLink: string; declineLink: string };
    return { approve: p.approveLink.split("/a/")[1], decline: p.declineLink.split("/a/")[1], recipient: n.recipientId };
  };
  const stateOf = (requestId: string) => withFirm(firmId, async tx => (await tx.select().from(schema.workflowInstances).where(eq(schema.workflowInstances.subjectId, requestId)))[0].state);
  it("the approver's email carries links; opening one decides nothing, confirming it does", async () => {
    const req = await requestLeave(await ctxFor("staff"), { type: "annual", start: "2026-11-23", end: "2026-11-24" }, "http://portal.test/");
    const t = await linksFor(req.id);
    expect(t.recipient).toBe(ids.manager);
    const firm = await firmRow();
    const d = await describeEmailAction(firm, t.approve);
    expect(d).toMatchObject({ ok: true, action: "approve", requester: "Staff T", approver: "Manager T", waiting: true, days: 2 });
    expect(await stateOf(req.id)).toBe("pending_approval");                        // just looking changes nothing
    expect(await performEmailAction(firm, t.approve, "", "http://portal.test/")).toMatchObject({ action: "approve" });
    expect(await stateOf(req.id)).toBe("approved");
    // The decision is recorded as the approver's, and as made from the email.
    const audit = await withFirm(firmId, async tx => (await tx.select().from(schema.auditEvents)).filter(e => e.subjectId === req.id).map(e => [e.action, e.actorId]));
    expect(audit).toEqual(expect.arrayContaining([["leave.email_decision", ids.manager]]));
    // Used links say so instead of acting again.
    expect(await describeEmailAction(firm, t.decline)).toMatchObject({ ok: true, waiting: false });
    await expect(performEmailAction(firm, t.decline, "Changed my mind", "http://portal.test/")).rejects.toThrow();
    expect(await stateOf(req.id)).toBe("approved");
  });
  it("a decline needs a reason; forged, altered, expired and other-firm links are refused", async () => {
    const req = await requestLeave(await ctxFor("other"), { type: "annual", start: "2026-12-07", end: "2026-12-07" }, "http://portal.test/");
    const t = await linksFor(req.id), firm = await firmRow();
    await expect(performEmailAction(firm, t.decline, "  ", "http://portal.test/")).rejects.toThrow();
    expect(await stateOf(req.id)).toBe("pending_approval");
    const bad = (token: string) => describeEmailAction(firm, token);
    expect((await bad("nonsense")).ok).toBe(false);
    expect((await bad(t.approve.slice(0, -3) + "abc")).ok).toBe(false);
    // A token naming someone who is not the approver verifies but cannot decide.
    const asStaff = signToken(firmId, "leave-decision", { r: req.id, p: ids.staff, a: "approve" }, 600);
    expect(await describeEmailAction(firm, asStaff)).toMatchObject({ ok: true, waiting: false });
    await expect(performEmailAction(firm, asStaff, "", "http://portal.test/")).rejects.toThrow();
    // A token signed for another purpose, or by another firm's key, does not verify.
    expect((await bad(signToken(firmId, "something-else", { r: req.id, p: ids.manager, a: "approve" }, 600))).ok).toBe(false);
    expect((await bad(signToken(crypto.randomUUID(), "leave-decision", { r: req.id, p: ids.manager, a: "approve" }, 600))).ok).toBe(false);
    expect((await bad(signToken(firmId, "leave-decision", { r: req.id, p: ids.manager, a: "approve" }, -10))).ok).toBe(false);
    await expect(performEmailAction(firm, "nonsense", "", "http://portal.test/")).rejects.toThrow(/not valid or has expired/);
    expect(await stateOf(req.id)).toBe("pending_approval");
    await performEmailAction(firm, t.decline, "Month-end", "http://portal.test/");
    expect(await stateOf(req.id)).toBe("declined");
  });
});

describe("retention (P4, N6)", () => {
  it("a leaver's record is read-only until they are reactivated", async () => {
    await expect(updatePerson(await ctxFor("admin"), ids.recent, { jobTitle: "Changed" })).rejects.toThrow(/read-only/);
    await expect(hr.updateSensitive(await ctxFor("admin"), ids.recent, { bankName: "Changed" })).rejects.toThrow(/read-only/);
    await expect(hr.addEmploymentEvent(await ctxFor("admin"), { personId: ids.recent, kind: "promotion", effectiveDate: "2026-11-01", summary: "Late note" })).rejects.toThrow(/read-only/);
    await expect(hr.addCredential(await ctxFor("admin"), { personId: ids.recent, kind: "course", title: "Late course" })).rejects.toThrow(/read-only/);
  });
  it("the schedule cannot go below the legal minimum, and the review shows who has reached the end of each period", async () => {
    await expect(setRetention(await ctxFor("admin"), { class: "employment_record", years: 2 })).rejects.toThrow(/at least 3 years/);
    await expect(setRetention(await ctxFor("manager"), { class: "employment_record", years: 7 })).rejects.toThrow(/Not allowed/);
    await expect(retentionReview(await ctxFor("manager"))).rejects.toThrow(/Not allowed/);
    let r = await retentionReview(await ctxFor("admin"));
    const old = () => r.rows.find(x => x.personId === ids.left)!, recent = () => r.rows.find(x => x.personId === ids.recent)!;
    expect([old().employmentDue, old().employmentReached, old().payrollDue, old().payrollReached]).toEqual(["2026-06-30", true, "2028-06-30", false]);
    expect([recent().employmentReached, recent().payrollReached]).toEqual([false, false]);
    expect(r.rows.map(x => x.personId)).not.toContain(ids.staff);
    await setRetention(await ctxFor("admin"), { class: "employment_record", years: 7 });
    r = await retentionReview(await ctxFor("admin"));
    expect([old().employmentDue, old().employmentReached]).toEqual(["2030-06-30", false]);
    expect(r.schedule.find(s => s.class === "employment_record")).toMatchObject({ years: 7, minimumYears: 3 });
  });
});

describe("email wording (doc 06 S15)", () => {
  it("lists every email with its standard wording and fill-in fields", async () => {
    const { emailWordings } = await import("@/modules/settings");
    const { templateCatalogue } = await import("@/modules/notifications");
    await expect(emailWordings(await ctxFor("manager"))).rejects.toThrow(/Only HR/);
    const list = await emailWordings(await ctxFor("admin"));
    expect(list.length).toBe(templateCatalogue().length);
    expect(list.every(t => t.name !== t.key && t.when)).toBe(true);                 // every email is described in plain words
    const cancelled = list.find(t => t.key === "leave.cancelled")!;
    expect(cancelled).toMatchObject({ custom: false, fields: ["end", "requester", "start", "type"], subject: "Leave cancelled: {requester}" });
    // The decide-from-email links are added by the portal and are not something HR types.
    expect(list.find(t => t.key === "leave.submitted")!.fields).not.toContain("approveLink");
  });
  it("refuses fields the email does not have, a missing link, and anyone but HR", async () => {
    const { saveEmailWording } = await import("@/modules/settings");
    const admin = await ctxFor("admin");
    await expect(saveEmailWording(await ctxFor("staff"), { key: "leave.cancelled", subject: "x", text: "y" })).rejects.toThrow(/Only HR/);
    await expect(saveEmailWording(admin, { key: "leave.cancelled", subject: "Cancelled", text: "Dear {salary}" })).rejects.toThrow(/has no \{salary\}.*\{requester\}/);
    await expect(saveEmailWording(admin, { key: "leave.submitted", subject: "Leave", text: "{requester} wants leave." })).rejects.toThrow(/Keep \{link\}/);
    await expect(saveEmailWording(admin, { key: "leave.cancelled", subject: "", text: "y" })).rejects.toThrow(/subject and a message/);
    await expect(saveEmailWording(admin, { key: "no.such", subject: "x", text: "y" })).rejects.toThrow(/Unknown email/);
  });
  it("sends the firm's wording, keeps the decision links, and goes back to the standard wording on reset", async () => {
    const { emailWordings, saveEmailWording } = await import("@/modules/settings");
    const { render } = await import("@/modules/notifications");
    const admin = await ctxFor("admin");
    await saveEmailWording(admin, { key: "leave.cancelled", subject: "MVR: {requester} cancelled leave", text: "Good day\n\n{requester} has cancelled {type} leave ({start} to {end}).\n\nKind regards\nHR" });
    expect((await emailWordings(admin)).find(t => t.key === "leave.cancelled")).toMatchObject({ custom: true, subject: "MVR: {requester} cancelled leave" });
    await queue("wording-1", "other");
    mail.sent.length = 0;
    await dispatchDue(await firmRow());
    expect(mail.sent.find(m => m.subject.includes("wording-1"))).toMatchObject({ subject: "MVR: wording-1 cancelled leave", text: "Good day\n\nwording-1 has cancelled annual leave (1 Dec to 2 Dec).\n\nKind regards\nHR" });
    // An approver's links survive any rewording, and an optional line with nothing to say is dropped.
    const own = { subject: "Leave for {requester}", text: "Please decide.\nComment: {comment}\n{link}" };
    const out = render("leave.submitted", { requester: "Ivan", link: "http://p/", approveLink: "http://p/a", declineLink: "http://p/d" }, own);
    expect(out.text).toBe("Please decide.\nhttp://p/\n\nOr decide without signing in (links valid for 7 days):\nApprove: http://p/a\nDecline: http://p/d");
    await saveEmailWording(admin, { key: "leave.cancelled", reset: true });
    expect((await emailWordings(admin)).find(t => t.key === "leave.cancelled")).toMatchObject({ custom: false, subject: "Leave cancelled: {requester}" });
    await queue("wording-2", "other");
    mail.sent.length = 0;
    await dispatchDue(await firmRow());
    expect(mail.sent.find(m => m.subject.includes("wording-2"))!.subject).toBe("Leave cancelled: wording-2");
  });
});
