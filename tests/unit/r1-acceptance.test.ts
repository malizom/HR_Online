// R1 acceptance checks drawn from the original portal's handover (docs/handover-2026-12-21, Appendix E):
// onboarding documents, file privacy, and the leave rules that protect balances and privacy.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import crypto from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { closeDb, platformDb, schema, withFirm } from "@/lib/db";
import { ownerDb, provisionFirm, seedNationalHolidays } from "@/db/seed/provision";
import type { Ctx } from "@/modules/identity/actor";
import { downloadDocument, requiredDocuments, reviewDocument, uploadDocument } from "@/modules/documents";
import { completeOnboarding, submitOnboarding } from "@/modules/onboarding";
import { balancesFor, calendar, decideLeave, listLeave, requestLeave, todayIn } from "@/modules/leave";

vi.useFakeTimers({ toFake: ["Date"] });
vi.setSystemTime(new Date("2026-11-03T08:00:00+02:00"));

let firmId = "";
const ids: Record<string, string> = {};
async function ctxFor(who: string): Promise<Ctx> {
  const [firm] = await platformDb.select().from(schema.firms).where(eq(schema.firms.id, firmId));
  const person = await withFirm(firmId, async tx => (await tx.select().from(schema.people).where(eq(schema.people.id, ids[who])))[0]);
  return { firm, person, actor: { firmId, personId: person.id, kind: "person" }, isManager: who === "manager" };
}
const pdf = (name: string) => new File([Buffer.from(`%PDF-1.7\n${name}`)], `${name}.pdf`, { type: "application/pdf" });
const upload = async (who: string, category: string) => (await uploadDocument(await ctxFor(who), pdf(`${who}-${category}`), category)).id;
const annual = async (who: string) => { const c = await ctxFor(who); return withFirm(firmId, async tx => (await balancesFor(tx, c.person, todayIn())).find(b => b.code === "annual")!.available); };

beforeAll(async () => {
  const { db, end } = ownerDb();
  await seedNationalHolidays(db, [2026, 2027]);
  const r = await provisionFirm(db, {
    slug: `r1-${crypto.randomBytes(4).toString("hex")}`, legalName: "R1 Test", displayName: "R1 Test", hosts: [`r1-${crypto.randomUUID()}.test`],
    admin: { firstName: "Hr", lastName: "Admin", email: `hr-${crypto.randomUUID()}@r1.test` },
  });
  firmId = r.firm.id; ids.admin = r.adminId;
  await db.transaction(async tx => {
    await tx.execute(sql`select set_config('app.firm_id', ${firmId}, true)`);
    const mk = async (first: string, reportsToId: string | null, extra: Record<string, unknown> = {}) => (await tx.insert(schema.people).values({
      firmId, firstName: first, lastName: "T", workEmail: `${first}-${crypto.randomUUID()}@r1.test`, reportsToId,
      startDate: "2024-02-01", onboardingStatus: "complete", employmentStatus: "active", ...extra,
    }).returning())[0].id;
    ids.manager = await mk("Manager", null, { role: "manager" });
    ids.staff = await mk("Staff", ids.manager);
    ids.other = await mk("Other", ids.manager);
    ids.viewer = await mk("Viewer", ids.manager, { role: "viewer" });
    ids.starter = await mk("Starter", ids.manager, { onboardingStatus: "draft", jobTitle: "Associate" });
    ids.attorney = await mk("Attorney", ids.manager, { onboardingStatus: "draft", jobTitle: "Associate", isAdmittedAttorney: true });
  });
  await end();
});
afterAll(async () => { await closeDb(); vi.useRealTimers(); });

describe("replacing a document after onboarding", () => {
  const queued = (docId: string) => withFirm(firmId, async tx => (await tx.select().from(schema.notifications))
    .filter(n => n.dedupeKey.includes(docId)).map(n => ({ key: n.templateKey, status: n.status, to: n.recipientId, later: n.sendAfter.getTime() > Date.now() })));
  it("keeps the person onboarded, tells HR at once and schedules reminders that stop when HR decides", async () => {
    const first = await upload("other", "ID");
    await reviewDocument(await ctxFor("admin"), first, "verified");
    const second = await upload("other", "ID");
    expect((await ctxFor("other")).person.onboardingStatus).toBe("complete");
    const status = async () => withFirm(firmId, async tx => (await requiredDocuments(tx, (await ctxFor("other")).person)).find(d => d.code === "ID")!.status);
    expect(await status()).toBe("pending");
    // The first upload was also made after onboarding, so it too notified HR; its reminders ended when it was verified.
    expect((await queued(first)).filter(n => n.key === "document.review_reminder").every(n => n.status === "cancelled")).toBe(true);
    const q = await queued(second);
    expect(q.every(n => n.to === ids.admin)).toBe(true);
    expect(q.filter(n => n.key === "document.replaced" && !n.later).length).toBe(1);           // one email, now
    expect(q.filter(n => n.key === "document.review_reminder" && n.later && n.status === "queued").length).toBe(2); // 3 and 5 working days
    // Still able to request leave while the new copy waits.
    const c = await ctxFor("other");
    await expect(requestLeave(c, { type: "annual", start: "2026-12-21", end: "2026-12-21" }, "http://x/")).resolves.toBeTruthy();
    // A rejection keeps them onboarded and stops the reminders; a further upload starts a fresh set.
    await reviewDocument(await ctxFor("admin"), second, "rejected", "Blurred");
    expect((await ctxFor("other")).person.onboardingStatus).toBe("complete");
    expect((await queued(second)).filter(n => n.key === "document.review_reminder").every(n => n.status === "cancelled")).toBe(true);
    const third = await upload("other", "ID");
    const fourth = await upload("other", "ID");
    expect((await queued(third)).filter(n => n.key === "document.review_reminder").every(n => n.status === "cancelled")).toBe(true);
    expect((await queued(fourth)).filter(n => n.key === "document.review_reminder" && n.status === "queued").length).toBe(2);
  });
  it("does not notify HR for uploads during onboarding or for other document types", async () => {
    const draft = await upload("attorney", "CV");
    expect((await queued(draft)).length).toBe(0);
    const receipt = await uploadDocument(await ctxFor("other"), pdf("r"), "RECEIPT");
    expect((await queued(receipt.id)).length).toBe(0);
  });
});

describe("onboarding documents", () => {
  const core = ["CV", "ID", "Banking", "Qualifications"];
  it("cannot be submitted until every required document is uploaded", async () => {
    await expect(submitOnboarding(await ctxFor("starter"), "http://x/")).rejects.toThrow(/Upload .*CV/);
    for (const c of core.slice(0, 3)) await upload("starter", c);
    await expect(submitOnboarding(await ctxFor("starter"), "http://x/")).rejects.toThrow(/Qualifications/);
    await upload("starter", "Qualifications");
    await submitOnboarding(await ctxFor("starter"), "http://x/");
    expect((await ctxFor("starter")).person.onboardingStatus).toBe("in_review");
  });
  it("an admitted attorney must also submit LPC registration; others cannot upload one", async () => {
    await expect(upload("starter", "LPC")).rejects.toThrow(/admitted attorneys only/);
    for (const c of core) await upload("attorney", c);
    await expect(submitOnboarding(await ctxFor("attorney"), "http://x/")).rejects.toThrow(/LPC/);
    await upload("attorney", "LPC");
    await submitOnboarding(await ctxFor("attorney"), "http://x/");
  });
  it("cannot be completed until HR has verified the current copy of each document", async () => {
    await expect(completeOnboarding(await ctxFor("admin"), ids.starter)).rejects.toThrow(/Verify/);
    const docs = await withFirm(firmId, tx => tx.select().from(schema.documents).where(eq(schema.documents.personId, ids.starter)));
    for (const d of docs.slice(0, 3)) await reviewDocument(await ctxFor("admin"), d.id, "verified");
    await reviewDocument(await ctxFor("admin"), docs[3].id, "rejected", "Page missing");
    await expect(completeOnboarding(await ctxFor("admin"), ids.starter)).rejects.toThrow(/Verify/);
    // The person replaces the rejected document; the old one no longer counts and the new one needs review.
    const cat = (await withFirm(firmId, tx => tx.select().from(schema.documentCategories).where(eq(schema.documentCategories.id, docs[3].categoryId))))[0].code;
    const replacement = await upload("starter", cat);
    await expect(completeOnboarding(await ctxFor("admin"), ids.starter)).rejects.toThrow(/Verify/);
    await reviewDocument(await ctxFor("admin"), replacement, "verified");
    await completeOnboarding(await ctxFor("admin"), ids.starter);
    expect((await ctxFor("starter")).person.onboardingStatus).toBe("complete");
  });
  it("replacing a verified document makes the new copy the current one, awaiting review", async () => {
    await upload("starter", "CV");
    const status = await withFirm(firmId, async tx => requiredDocuments(tx, (await ctxFor("starter")).person));
    expect(status.find(s => s.code === "CV")!.status).toBe("pending");
    const cvs = await withFirm(firmId, async tx => (await tx.select({ d: schema.documents, code: schema.documentCategories.code }).from(schema.documents)
      .innerJoin(schema.documentCategories, eq(schema.documentCategories.id, schema.documents.categoryId)).where(eq(schema.documents.personId, ids.starter))).filter(r => r.code === "CV"));
    expect(cvs.filter(r => r.d.status !== "superseded")).toHaveLength(1);
  });
  it("only HR reviews documents, and a rejection needs a reason", async () => {
    const id = await upload("staff", "CV");
    await expect(reviewDocument(await ctxFor("manager"), id, "verified")).rejects.toThrow(/Not allowed/);
    await expect(reviewDocument(await ctxFor("admin"), id, "rejected")).rejects.toThrow(/reason/);
  });
});

describe("file privacy", () => {
  it("a document can be downloaded by its owner and HR only", async () => {
    const id = await upload("staff", "ID");
    expect((await downloadDocument(await ctxFor("staff"), id)).bytes.toString()).toContain("%PDF");
    await downloadDocument(await ctxFor("admin"), id);
    for (const who of ["other", "manager", "viewer"]) await expect(downloadDocument(await ctxFor(who), id)).rejects.toThrow(/Not allowed/);
  });
  it("viewers cannot upload", async () => {
    await expect(upload("viewer", "CV")).rejects.toThrow(/viewers cannot/);
  });
});

describe("leave rules", () => {
  it("leave cannot be requested before onboarding is complete, nor by a calendar viewer", async () => {
    await expect(requestLeave(await ctxFor("attorney"), { type: "annual", start: "2026-12-07", end: "2026-12-08" }, "http://x/")).rejects.toThrow(/onboarding/i);
    await expect(requestLeave(await ctxFor("viewer"), { type: "annual", start: "2026-12-07", end: "2026-12-08" }, "http://x/")).rejects.toThrow(/viewers cannot/);
  });
  it("overlapping requests are refused while one is pending or approved, and allowed again after cancelling", async () => {
    const r = await requestLeave(await ctxFor("staff"), { type: "annual", start: "2026-12-07", end: "2026-12-09" }, "http://x/");
    await expect(requestLeave(await ctxFor("staff"), { type: "annual", start: "2026-12-09", end: "2026-12-10" }, "http://x/")).rejects.toThrow(/already have/);
    await decideLeave(await ctxFor("manager"), r.id, "approve");
    await expect(requestLeave(await ctxFor("staff"), { type: "unpaid", start: "2026-12-08", end: "2026-12-08" }, "http://x/")).rejects.toThrow(/already have/);
    await decideLeave(await ctxFor("staff"), r.id, "cancel");
    const again = await requestLeave(await ctxFor("staff"), { type: "annual", start: "2026-12-09", end: "2026-12-10" }, "http://x/");
    await decideLeave(await ctxFor("staff"), again.id, "cancel");
  });
  it("two requests made at the same moment cannot together take more than the balance", async () => {
    const before = await annual("other");
    const days = Math.floor(before);            // each request alone fits; both together do not
    expect(days).toBeGreaterThanOrEqual(5);
    const span = (startMonday: string) => ({ type: "annual", start: startMonday, end: addWorkingDays(startMonday, days - 1) });
    const results = await Promise.allSettled([
      requestLeave(await ctxFor("other"), span("2026-11-16"), "http://x/"),
      requestLeave(await ctxFor("other"), span("2027-01-11"), "http://x/"),
    ]);
    expect(results.filter(r => r.status === "fulfilled"), results.map(r => r.status === "rejected" ? String(r.reason?.message) : "ok").join(" / ")).toHaveLength(1);
    expect(await annual("other")).toBeGreaterThanOrEqual(0);
  });
  it("the team calendar shows approved leave as a name and dates only; staff see only their own requests", async () => {
    const r = await requestLeave(await ctxFor("staff"), { type: "annual", start: "2026-12-14", end: "2026-12-15", note: "Private reason" }, "http://x/");
    expect(await withFirm(firmId, tx => calendar(tx, "2026-01-01"))).toHaveLength(0);       // pending leave is not shown
    await decideLeave(await ctxFor("manager"), r.id, "approve");
    const cal = await withFirm(firmId, tx => calendar(tx, "2026-01-01"));
    expect(cal).toHaveLength(1);
    // Names, dates and who to contact instead (cover and secretary): never the leave type or the reason.
    expect(Object.keys(cal[0]).sort()).toEqual(["coveredBy", "end", "id", "name", "personId", "start", "worksWith"]);
    expect(JSON.stringify(cal)).not.toMatch(/annual/i);
    expect(JSON.stringify(cal)).not.toContain("Private reason");
    const seenByOther = await withFirm(firmId, async tx => listLeave(tx, await ctxFor("other")));
    expect(seenByOther.every(l => l.owner === ids.other)).toBe(true);
  });
});

/** Mon–Fri only; good enough for the spans used above, which avoid public holidays. */
function addWorkingDays(start: string, n: number) {
  const d = new Date(`${start}T00:00:00Z`);
  while (n > 0) { d.setUTCDate(d.getUTCDate() + 1); if (d.getUTCDay() !== 0 && d.getUTCDay() !== 6) n--; }
  return d.toISOString().slice(0, 10);
}
