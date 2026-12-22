/**
 * Later-release HR features for the full-product demo (scope register D1–D3, E–N). Each command validates with Zod,
 * checks permission, runs in one withFirm transaction, writes audit() and enqueues notifications (CLAUDE.md rule 3).
 * Approvals run on the workflow engine (rule 4) and follow the organogram (rule 5).
 */
import crypto from "node:crypto";
import { ne, and, asc, desc, eq, gte, inArray, isNull, lte, or, sql } from "drizzle-orm";
import { z } from "zod";
import { schema, withFirm, type Tx } from "@/lib/db";
import { getBytes, putBytes, UserError } from "@/lib/storage";
import { decrypt, encrypt, lookupHash } from "@/lib/crypto";
import { formatRand, fromCents, toCents } from "@/lib/money";
import { csvCell, isRealDate } from "@/lib/csv";
import type { Person } from "@/db/schema";
import { audit, logAccess } from "../audit";
import { can } from "../permissions";
import type { Ctx } from "../identity/actor";
import { needRecentAuth } from "../identity/recent-auth";
import { displayName } from "../people";
import { NOTIFY_MODES, enqueue } from "../notifications";
import { allowedActions, getInstance, startWorkflow, transition } from "../workflow/engine";
import { directReportIds, resolveApprover } from "../workflow/routing";
import { calendar, balancesFor, todayIn } from "../leave";
import { addDays, addMonths, diffDays, longDate as ld } from "../leave/engine";
const longDate = (s?: string | null) => (s ? ld(s) : "—");

const who = (ctx: Ctx) => ({ id: ctx.person.id, role: ctx.person.role, isManager: ctx.isManager });
const need = (ok: boolean, msg = "Not allowed.") => { if (!ok) throw new UserError(msg, 403); };
const ISO = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const isAdmin = (ctx: Ctx) => ctx.person.role === "admin";
const opt = (s: z.ZodString) => s.optional().or(z.literal("").transform(() => undefined));
const pgArray = (ids: string[]) => `{${ids.join(",")}}`;

async function personOr404(tx: Tx, id: string) {
  const [p] = await tx.select().from(schema.people).where(eq(schema.people.id, id));
  if (!p) throw new UserError("Person not found.", 404);
  return p;
}
async function nameMap(tx: Tx) {
  return new Map((await tx.select().from(schema.people)).map(p => [p.id, displayName(p)]));
}

// =====================================================================================================================
// Letters (M2, N5, L2, H1) — generated from templates on firm letterhead; stored so they can be reprinted.
// =====================================================================================================================

export const LETTER_TEMPLATES = {
  employment_letter: "Confirmation of employment",
  certificate_of_service: "Certificate of service (BCEA s42)",
  probation_confirmation: "Confirmation of appointment after probation",
  probation_extension: "Extension of probation",
  probation_termination: "Outcome of probation",
  hearing_notice: "Notice to attend a disciplinary hearing",
  grievance_acknowledgement: "Acknowledgement of grievance",
  outcome_letter: "Outcome of disciplinary process",
} as const;
export type LetterTemplate = keyof typeof LETTER_TEMPLATES;
/** Letters that only exist inside a confidential case (L2). They are for the person and that case's officers, nobody else. */
const CASE_LETTERS: LetterTemplate[] = ["hearing_notice", "grievance_acknowledgement", "outcome_letter"];
async function isCaseOfficerFor(tx: Tx, ctx: Ctx, personId: string) {
  if (!isAdmin(ctx)) return false;
  const rows = await tx.select({ id: schema.hrCases.id }).from(schema.hrCases).where(and(eq(schema.hrCases.personId, personId), sql`${ctx.person.id}::uuid = any(${schema.hrCases.officerIds})`));
  return rows.length > 0;
}

async function letterBody(tx: Tx, ctx: Ctx, p: Person, template: LetterTemplate, extra: Record<string, string> = {}) {
  const today = longDate(todayIn(ctx.firm.timezone));
  const [dept] = p.departmentId ? await tx.select().from(schema.departments).where(eq(schema.departments.id, p.departmentId)) : [];
  const name = `${p.firstName} ${p.lastName}`;
  const head = `**${ctx.firm.legalName}**\n\n${today}\n\n`;
  const sign = `\n\nYours faithfully\n\n${displayName(ctx.person)}\n${ctx.person.jobTitle ?? "HR administrator"}`;
  const bodies: Record<LetterTemplate, string> = {
    employment_letter: `**To whom it may concern**\n\nThis confirms that ${name} is employed by ${ctx.firm.legalName} as ${p.jobTitle ?? "an employee"}${dept ? ` in ${dept.name}` : ""}, on a ${p.employmentType.replace("_", " ")} basis, since ${longDate(p.startDate)}.${extra.purpose ? `\n\nThis letter is issued for: ${extra.purpose}.` : ""}`,
    certificate_of_service: `**Certificate of service** (Basic Conditions of Employment Act, section 42)\n\nEmployee: ${name}\nEmployer: ${ctx.firm.legalName}\nDate of engagement: ${longDate(p.startDate)}\nDate of termination: ${longDate(p.lastWorkingDay ?? extra.lastDay ?? null)}\nJob title: ${p.jobTitle ?? "—"}\n${extra.reason ? `Reason for termination (at the employee's request): ${extra.reason}\n` : ""}`,
    probation_confirmation: `Dear ${p.firstName}\n\n**Confirmation of appointment**\n\nWe are pleased to confirm that you have successfully completed your probationary period. Your appointment as ${p.jobTitle ?? "an employee"} is confirmed with effect from ${extra.effective ?? today}.`,
    probation_extension: `Dear ${p.firstName}\n\n**Extension of probation**\n\nFollowing your probation review, your probationary period is extended to ${extra.until ?? "the date agreed"} for the reasons discussed with you:\n\n${extra.reason ?? ""}\n\nWe will support you with the steps agreed and review progress before that date.`,
    probation_termination: `Dear ${p.firstName}\n\n**Outcome of probation**\n\nFollowing the probation process, including the opportunity to respond, your employment will end on ${extra.lastDay ?? "the date stated"}. Reasons:\n\n${extra.reason ?? ""}\n\nYou may refer a dispute to the CCMA within the prescribed period.`,
    hearing_notice: `Dear ${p.firstName}\n\n**Notice to attend a disciplinary hearing**\n\nYou are required to attend a disciplinary hearing on ${extra.when ?? "[date and time]"} at ${extra.where ?? "[venue]"}.\n\nAllegation(s): ${extra.allegations ?? "[allegations]"}\n\nYou may be represented by a fellow employee, call witnesses, and use an interpreter. Please confirm receipt.`,
    grievance_acknowledgement: `Dear ${p.firstName}\n\n**Acknowledgement of grievance**\n\nWe acknowledge receipt of your grievance dated ${extra.dated ?? today}. It will be handled under the firm's grievance procedure, and a meeting will be arranged within five working days.`,
    outcome_letter: `Dear ${p.firstName}\n\n**Outcome of disciplinary process**\n\nAfter considering the evidence and your representations, the chairperson found: ${extra.finding ?? "[finding]"}.\n\nSanction: ${extra.sanction ?? "[sanction]"}.\n\nYou may appeal in terms of the firm's procedure within five working days.`,
  };
  return { title: LETTER_TEMPLATES[template], body: head + bodies[template] + sign };
}

export async function issueLetter(tx: Tx, ctx: Ctx, personId: string, template: LetterTemplate, extra: Record<string, string> = {}) {
  const p = await personOr404(tx, personId);
  const { title, body } = await letterBody(tx, ctx, p, template, extra);
  const [l] = await tx.insert(schema.letters).values({ firmId: ctx.firm.id, personId, template, title, body, issuedBy: ctx.person.id, createdBy: ctx.person.id }).returning();
  // The audit trail is open to every HR administrator, so a case letter is recorded without who it is about or what it is.
  await audit(tx, ctx.actor, "letter.issue", "letter", l.id, CASE_LETTERS.includes(template) ? { template: "case letter" } : { personId, template });
  return l;
}

export async function generateLetter(ctx: Ctx, raw: unknown) {
  need(isAdmin(ctx));
  const r = z.object({ personId: z.string().uuid(), template: z.enum(Object.keys(LETTER_TEMPLATES) as [LetterTemplate, ...LetterTemplate[]]), extra: z.record(z.string(), z.string()).default({}) }).safeParse(raw);
  if (!r.success) throw new UserError("Choose a person and a letter.");
  if (CASE_LETTERS.includes(r.data.template)) throw new UserError("That letter is issued from inside an HR case.");
  return withFirm(ctx.firm.id, tx => issueLetter(tx, ctx, r.data.personId, r.data.template, r.data.extra));
}

export async function getLetter(ctx: Ctx, id: string) {
  return withFirm(ctx.firm.id, async tx => {
    const [l] = await tx.select().from(schema.letters).where(eq(schema.letters.id, id));
    if (!l) throw new UserError("Letter not found.", 404);
    need(l.personId === ctx.person.id || (isAdmin(ctx) && (!CASE_LETTERS.includes(l.template as LetterTemplate) || await isCaseOfficerFor(tx, ctx, l.personId))));
    await logAccess(tx, ctx.actor, "letter", l.id, "view");
    return l;
  });
}

// =====================================================================================================================
// Employee profile (D1, D3) and employment history (D2)
// =====================================================================================================================

const dec = (firmId: string, b: Buffer | null) => (b ? decrypt(firmId, b) : "");
const mask = (s: string) => (s.length > 4 ? `${"•".repeat(Math.max(0, s.length - 4))}${s.slice(-4)}` : s);

export async function profile(ctx: Ctx, personId: string, opts: { reveal?: boolean } = {}) {
  return withFirm(ctx.firm.id, async tx => {
    const p = await personOr404(tx, personId);
    const self = p.id === ctx.person.id, admin = isAdmin(ctx);
    need(can(who(ctx), "profile.view", { personId: p.id, managerId: p.reportsToId }));
    const names = await nameMap(tx);
    const [dept] = p.departmentId ? await tx.select().from(schema.departments).where(eq(schema.departments.id, p.departmentId)) : [];
    const today = todayIn(ctx.firm.timezone);
    const seesPrivate = self || admin;
    const caseOfficer = await isCaseOfficerFor(tx, ctx, p.id);

    // Class S (doc 08 §2): owner and HR only; masked unless revealed; every reveal is access-logged.
    // P10: revealing the full numbers needs a recent sign-in, so an unattended, unlocked session does not expose them.
    if (opts.reveal && seesPrivate) needRecentAuth(ctx);
    let sensitive: Record<string, string> | null = null;
    if (seesPrivate) {
      const [s] = await tx.select().from(schema.personSensitive).where(eq(schema.personSensitive.personId, p.id));
      if (s) {
        const f = ctx.firm.id;
        const raw = { idNumber: dec(f, s.idNumberEnc), passportNo: dec(f, s.passportNoEnc), dateOfBirth: dec(f, s.dateOfBirthEnc), taxNumber: dec(f, s.taxNumberEnc),
          bankAccount: dec(f, s.bankAccountEnc), branchCode: dec(f, s.bankBranchCodeEnc), address: dec(f, s.addressEnc) };
        sensitive = { ...(opts.reveal ? raw : Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, k === "address" || k === "dateOfBirth" ? v : mask(v)]))),
          nationality: s.nationality ?? "", permitExpiry: s.permitExpiry ?? "", bankName: s.bankName ?? "", bankAccountType: s.bankAccountType ?? "" };
        await logAccess(tx, ctx.actor, "person_sensitive", p.id, "view");
      } else sensitive = {};
    }
    // D9: next of kin and medical aid, given by the person with consent. Shown to them and to HR; HR's view is access-logged above.
    let optional: { consentAt: Date | null; nextOfKin: OptionalDetails["nextOfKin"] | null; medicalAid: OptionalDetails["medicalAid"] | null } | null = null;
    if (seesPrivate) {
      const [s] = await tx.select().from(schema.personSensitive).where(eq(schema.personSensitive.personId, p.id));
      const parse = (b: Buffer | null | undefined) => { const v = dec(ctx.firm.id, b ?? null); return v ? JSON.parse(v) : null; };
      optional = { consentAt: s?.optionalConsentAt ?? null, nextOfKin: parse(s?.nextOfKinEnc), medicalAid: parse(s?.medicalAidEnc) };
    }

    const [contacts, history, creds, docs, reviewsRows, assigned, reqs, letterRows, offb, balances] = await Promise.all([
      tx.select().from(schema.emergencyContacts).where(eq(schema.emergencyContacts.personId, p.id)),
      tx.select().from(schema.employmentEvents).where(eq(schema.employmentEvents.personId, p.id)).orderBy(desc(schema.employmentEvents.effectiveDate)),
      tx.select().from(schema.credentials).where(eq(schema.credentials.personId, p.id)).orderBy(asc(schema.credentials.expiresOn)),
      seesPrivate ? tx.select({ d: schema.documents, code: schema.documentCategories.code, label: schema.documentCategories.label }).from(schema.documents)
        .innerJoin(schema.documentCategories, eq(schema.documentCategories.id, schema.documents.categoryId))
        .where(and(eq(schema.documents.personId, p.id), sql`${schema.documents.status} <> 'superseded'`)).orderBy(desc(schema.documents.createdAt)) : Promise.resolve([]),
      tx.select({ r: schema.reviews, w: schema.workflowInstances }).from(schema.reviews)
        .leftJoin(schema.workflowInstances, eq(schema.workflowInstances.id, schema.reviews.workflowInstanceId)).where(eq(schema.reviews.personId, p.id)).orderBy(desc(schema.reviews.periodStart)),
      tx.select({ a: schema.assetAssignments, asset: schema.assets }).from(schema.assetAssignments)
        .innerJoin(schema.assets, eq(schema.assets.id, schema.assetAssignments.assetId)).where(eq(schema.assetAssignments.personId, p.id)),
      seesPrivate || can(who(ctx), "leave.view", { personId: p.id, managerId: p.reportsToId }) ? tx.select({ r: schema.hrRequests, w: schema.workflowInstances }).from(schema.hrRequests)
        .leftJoin(schema.workflowInstances, eq(schema.workflowInstances.id, schema.hrRequests.workflowInstanceId)).where(eq(schema.hrRequests.personId, p.id)).orderBy(desc(schema.hrRequests.createdAt)) : Promise.resolve([]),
      seesPrivate ? tx.select().from(schema.letters).where(eq(schema.letters.personId, p.id)).orderBy(desc(schema.letters.createdAt)) : Promise.resolve([]),
      tx.select().from(schema.offboardings).where(eq(schema.offboardings.personId, p.id)),
      balancesFor(tx, p, today),
    ]);
    return {
      id: p.id, name: displayName(p), firstName: p.firstName, lastName: p.lastName, preferredName: p.preferredName ?? "", email: p.workEmail, phone: p.phone ?? "",
      title: p.jobTitle ?? "", department: dept?.name ?? "", departmentId: p.departmentId, reportsToId: p.reportsToId, reportsTo: p.reportsToId ? names.get(p.reportsToId) ?? "" : "",
      directReports: (await directReportIds(tx, p.id)).map(id => ({ id, name: names.get(id) ?? "" })),
      role: p.role, employeeNo: p.employeeNo ?? "", employmentType: p.employmentType, employmentStatus: p.employmentStatus, isFeeEarner: p.isFeeEarner,
      isAdmittedAttorney: p.isAdmittedAttorney, workPattern: p.workPattern ?? [1, 2, 3, 4, 5], startDate: p.startDate, probationEndDate: p.probationEndDate,
      contractEndDate: p.contractEndDate, lastWorkingDay: p.lastWorkingDay, onboardingStatus: p.onboardingStatus,
      canEditContact: self || admin, canEditEmployment: admin, canSeePrivate: seesPrivate, revealed: !!opts.reveal,
      sensitive, optional, contacts: contacts.map(c => ({ name: c.name, relationship: c.relationship, phone: c.phone, primary: c.isPrimary })),
      history: history.map(h => ({ date: h.effectiveDate, kind: h.kind, summary: h.summary })),
      credentials: creds.map(c => credentialView(c, today, names)),
      documents: docs.map(({ d, code, label }) => ({ id: d.id, category: code, label, name: d.fileName, status: d.status, uploaded: d.createdAt })),
      reviews: reviewsRows.map(({ r, w }) => ({ id: r.id, kind: r.kind, period: r.periodLabel, due: r.dueDate, state: w?.state ?? "", rating: r.rating, outcome: r.outcome })),
      assets: assigned.map(({ a, asset }) => ({ id: a.id, tag: asset.tag, type: asset.type, description: asset.description, assignedAt: a.assignedAt, receipt: !!a.receiptConfirmedAt, returnedAt: a.returnedAt })),
      requests: reqs.filter(({ r }) => seesPrivate || MANAGER_VISIBLE_KINDS.includes(r.kind)).map(({ r, w }) => ({ id: r.id, kind: r.kind, title: r.title, state: w?.state ?? "", created: r.createdAt })),
      letters: letterRows.filter(l => self || !CASE_LETTERS.includes(l.template as LetterTemplate) || caseOfficer).map(l => ({ id: l.id, title: l.title, created: l.createdAt })),
      agreements: seesPrivate ? await listAgreements(tx, ctx, p.id) : [], deactivated: !!p.deactivatedAt,
      offboarding: offb[0] ? { id: offb[0].id, type: offb[0].type, lastWorkingDay: offb[0].lastWorkingDay } : null,
      balances: balances.map(b => ({ code: b.code, label: b.label, available: b.available, taken: b.taken, projected: b.projected })),
    };
  });
}

const ContactInput = z.object({
  phone: opt(z.string().trim().max(30)), preferredName: opt(z.string().trim().max(60)), address: opt(z.string().trim().max(300)),
  emergencyName: opt(z.string().trim().max(80)), emergencyRelationship: opt(z.string().trim().max(40)), emergencyPhone: opt(z.string().trim().max(30)),
});

/** D3: the person edits their own contact fields; HR can too. Everything is audited. */
export async function updateContact(ctx: Ctx, personId: string, raw: unknown) {
  need(personId === ctx.person.id || isAdmin(ctx));
  const r = ContactInput.safeParse(raw);
  if (!r.success) throw new UserError("Check the contact details.");
  const d = r.data;
  await withFirm(ctx.firm.id, async tx => {
    editable(await personOr404(tx, personId));
    // Only fields that were sent are changed (a partial update never blanks other details).
    const patch = Object.fromEntries(Object.entries({ phone: d.phone, preferredName: d.preferredName }).filter(([, v]) => v !== undefined));
    if (Object.keys(patch).length) await tx.update(schema.people).set({ ...patch, updatedAt: new Date() }).where(eq(schema.people.id, personId));
    if (d.address !== undefined) await upsertSensitive(tx, ctx, personId, { addressEnc: d.address ? encrypt(ctx.firm.id, d.address) : null });
    if (d.emergencyName && d.emergencyPhone) {
      const [c] = await tx.select().from(schema.emergencyContacts).where(and(eq(schema.emergencyContacts.personId, personId), eq(schema.emergencyContacts.isPrimary, true)));
      const v = { name: d.emergencyName, relationship: d.emergencyRelationship ?? "", phone: d.emergencyPhone };
      if (c) await tx.update(schema.emergencyContacts).set({ ...v, updatedAt: new Date() }).where(eq(schema.emergencyContacts.id, c.id));
      else await tx.insert(schema.emergencyContacts).values({ firmId: ctx.firm.id, personId, ...v, isPrimary: true, createdBy: ctx.person.id });
    }
    await audit(tx, ctx.actor, "person.contact", "person", personId, { phone: d.phone, preferredName: d.preferredName, address: d.address ? "changed" : undefined });
  });
}

async function upsertSensitive(tx: Tx, ctx: Ctx, personId: string, values: Partial<typeof schema.personSensitive.$inferInsert>) {
  const [s] = await tx.select({ id: schema.personSensitive.personId }).from(schema.personSensitive).where(eq(schema.personSensitive.personId, personId));
  if (s) await tx.update(schema.personSensitive).set({ ...values, updatedAt: new Date() }).where(eq(schema.personSensitive.personId, personId));
  else await tx.insert(schema.personSensitive).values({ personId, firmId: ctx.firm.id, ...values, createdBy: ctx.person.id });
}

const SensitiveInput = z.object({
  idNumber: opt(z.string().trim().regex(/^\d{13}$/, "SA ID numbers have 13 digits")), passportNo: opt(z.string().trim().max(20)),
  nationality: opt(z.string().trim().max(40)), permitExpiry: opt(ISO), dateOfBirth: opt(ISO), taxNumber: opt(z.string().trim().regex(/^\d{10}$/, "Tax numbers have 10 digits")),
  bankName: opt(z.string().trim().max(40)), bankAccount: opt(z.string().trim().regex(/^\d{6,16}$/)), branchCode: opt(z.string().trim().regex(/^\d{6}$/)),
  bankAccountType: opt(z.string().trim().max(20)),
});

const OptionalDetails = z.object({
  consent: z.literal(true, "Tick the consent box to save these details."),
  nextOfKin: z.object({ name: z.string().trim().min(2).max(80), relationship: z.string().trim().min(2).max(40), phone: z.string().trim().min(7).max(30) }).optional(),
  medicalAid: z.object({ scheme: z.string().trim().min(2).max(80), plan: z.string().trim().max(60).optional(), memberNo: z.string().trim().min(2).max(30),
    dependants: z.string().trim().max(400).optional() }).optional(),
});
type OptionalDetails = z.infer<typeof OptionalDetails>;

/**
 * D9: next of kin and medical aid. Optional, entered only by the person themselves, and only with their consent
 * (special personal information). Stored encrypted. Sending a section empty removes it.
 */
export async function saveOptionalDetails(ctx: Ctx, raw: unknown) {
  if (ctx.person.role === "viewer") throw new UserError("Not allowed.", 403);
  const r = OptionalDetails.safeParse(raw);
  if (!r.success) throw new UserError(r.error.issues[0]?.message ?? "Check the details.");
  const f = ctx.firm.id, enc = (v: unknown) => (v ? encrypt(f, JSON.stringify(v)) : null);
  await withFirm(f, async tx => {
    await upsertSensitive(tx, ctx, ctx.person.id, { nextOfKinEnc: enc(r.data.nextOfKin), medicalAidEnc: enc(r.data.medicalAid), optionalConsentAt: new Date() });
    await audit(tx, ctx.actor, "person.optional_details", "person", ctx.person.id, { nextOfKin: !!r.data.nextOfKin, medicalAid: !!r.data.medicalAid });
  });
}

/** R1: how the person wants to be emailed. */
export async function setNotifyMode(ctx: Ctx, raw: unknown) {
  const r = z.object({ mode: z.enum(NOTIFY_MODES) }).safeParse(raw);
  if (!r.success) throw new UserError("Choose how you want to be emailed.");
  await withFirm(ctx.firm.id, async tx => {
    await tx.update(schema.people).set({ notifyMode: r.data.mode, updatedAt: new Date() }).where(eq(schema.people.id, ctx.person.id));
    // Switching back to immediate releases anything still held for a summary.
    if (r.data.mode === "immediate") await tx.update(schema.notifications).set({ digest: false }).where(and(eq(schema.notifications.recipientId, ctx.person.id), eq(schema.notifications.status, "queued"), eq(schema.notifications.digest, true)));
    await audit(tx, ctx.actor, "person.notify_mode", "person", ctx.person.id, { mode: r.data.mode });
  });
}

/** P4: once someone has left, their record is kept as it stood. HR reactivates them first if a correction is needed. */
function editable(p: Person) {
  if (p.deactivatedAt) throw new UserError("This person has left, so their record is read-only. Reactivate them first if it must be corrected.");
  return p;
}

/** D9: consent can be withdrawn at any time; the details are removed, not hidden. */
export async function withdrawOptionalDetails(ctx: Ctx) {
  await withFirm(ctx.firm.id, async tx => {
    await upsertSensitive(tx, ctx, ctx.person.id, { nextOfKinEnc: null, medicalAidEnc: null, optionalConsentAt: null });
    await audit(tx, ctx.actor, "person.optional_details_withdrawn", "person", ctx.person.id);
  });
}

/** Class S fields: HR only (captured from verified documents), encrypted per firm, every change audited without values. */
export async function updateSensitive(ctx: Ctx, personId: string, raw: unknown) {
  need(isAdmin(ctx), "Only HR can change identity and banking details.");
  const r = SensitiveInput.safeParse(raw);
  if (!r.success) throw new UserError(r.error.issues[0]?.message ?? "Check the details.");
  const d = r.data, f = ctx.firm.id, enc = (v?: string) => (v ? encrypt(f, v) : undefined);
  await withFirm(f, async tx => {
    editable(await personOr404(tx, personId));
    const values = Object.fromEntries(Object.entries({
      idNumberEnc: enc(d.idNumber), idNumberHmac: d.idNumber ? lookupHash(f, d.idNumber) : undefined, passportNoEnc: enc(d.passportNo), nationality: d.nationality,
      permitExpiry: d.permitExpiry, dateOfBirthEnc: enc(d.dateOfBirth), taxNumberEnc: enc(d.taxNumber), bankName: d.bankName, bankAccountEnc: enc(d.bankAccount),
      bankBranchCodeEnc: enc(d.branchCode), bankAccountType: d.bankAccountType,
    }).filter(([, v]) => v !== undefined));
    await upsertSensitive(tx, ctx, personId, values);
    await audit(tx, ctx.actor, "person.sensitive", "person", personId, { fields: Object.keys(values).map(k => k.replace(/Enc$|Hmac$/, "")) });
  });
}

/** D2: one timeline entry per employment change; called by the people module when HR edits employment fields. */
export async function recordEmploymentChanges(tx: Tx, ctx: Ctx, before: Person, after: Partial<Person>, effectiveDate: string) {
  const names = await nameMap(tx);
  const depts = new Map((await tx.select().from(schema.departments)).map(d => [d.id, d.name]));
  const days = (p?: number[] | null) => (p?.length ? p : [1, 2, 3, 4, 5]).map(d => ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"][d - 1]).join(", ");
  const ev: { kind: typeof schema.employmentEventKind.enumValues[number]; summary: string }[] = [];
  if (after.jobTitle !== undefined && after.jobTitle !== before.jobTitle) ev.push({ kind: "title_change", summary: `Title: ${before.jobTitle ?? "—"} → ${after.jobTitle}` });
  if (after.departmentId !== undefined && after.departmentId !== before.departmentId) ev.push({ kind: "transfer", summary: `Department: ${depts.get(before.departmentId ?? "") ?? "—"} → ${depts.get(after.departmentId ?? "") ?? "—"}` });
  if (after.reportsToId !== undefined && after.reportsToId !== before.reportsToId) ev.push({ kind: "manager_change", summary: `Reports to: ${names.get(before.reportsToId ?? "") ?? "—"} → ${names.get(after.reportsToId ?? "") ?? "—"}` });
  if (after.workPattern !== undefined && JSON.stringify(after.workPattern) !== JSON.stringify(before.workPattern)) ev.push({ kind: "pattern_change", summary: `Work pattern: ${days(before.workPattern)} → ${days(after.workPattern)}` });
  if (after.employmentType !== undefined && after.employmentType !== before.employmentType) ev.push({ kind: "type_change", summary: `Employment type: ${before.employmentType.replace("_", " ")} → ${after.employmentType!.replace("_", " ")}` });
  if (after.role !== undefined && after.role === "manager" && before.role !== "manager") ev.push({ kind: "promotion", summary: "Now approves leave for a team" });
  for (const e of ev) await tx.insert(schema.employmentEvents).values({ firmId: ctx.firm.id, personId: before.id, kind: e.kind, effectiveDate, summary: e.summary, createdBy: ctx.person.id });
  return ev.length;
}

export async function addEmploymentEvent(ctx: Ctx, raw: unknown) {
  need(isAdmin(ctx));
  const r = z.object({ personId: z.string().uuid(), kind: z.enum(schema.employmentEventKind.enumValues), effectiveDate: ISO, summary: z.string().trim().min(3).max(200) }).safeParse(raw);
  if (!r.success) throw new UserError("A date, type and summary are required.");
  await withFirm(ctx.firm.id, async tx => {
    editable(await personOr404(tx, r.data.personId));
    await tx.insert(schema.employmentEvents).values({ firmId: ctx.firm.id, ...r.data, createdBy: ctx.person.id });
    await audit(tx, ctx.actor, "person.history", "person", r.data.personId, { kind: r.data.kind });
  });
}

// =====================================================================================================================
// Credentials (F1–F5, I1, I3)
// =====================================================================================================================

export const CREDENTIAL_LABEL: Record<string, string> = {
  lpc_admission: "LPC admission", fidelity_fund: "Fidelity Fund Certificate", practising_certificate: "Practising certificate", right_of_appearance: "Right of appearance (High Court)",
  notary: "Notary admission", conveyancer: "Conveyancer admission", commissioner_of_oaths: "Commissioner of oaths", pvt_contract: "Practical vocational training contract",
  board_exam: "Board exam", admission_application: "Admission application", cpd: "CPD", fica_training: "FICA training (RMCP)", course: "Course",
};
function credentialView(c: typeof schema.credentials.$inferSelect, today: string, names: Map<string, string>) {
  const left = c.expiresOn ? diffDays(today, c.expiresOn) : null;
  const status = left == null ? "Recorded" : left < 0 ? "Lapsed" : left <= 90 ? "Expiring" : "Valid";
  return { id: c.id, personId: c.personId, person: names.get(c.personId) ?? "", kind: c.kind, kindLabel: CREDENTIAL_LABEL[c.kind], title: c.title, reference: c.reference ?? "",
    issuedOn: c.issuedOn, expiresOn: c.expiresOn, daysLeft: left, hours: c.hours, provider: c.provider ?? "", details: c.details, status, verified: !!c.verifiedAt };
}

const cpdHours = (rows: { personId: string; kind: string; issuedOn: string | null; hours: unknown; verified: boolean }[], personId: string, year: string, verified: boolean) =>
  rows.filter(c => c.personId === personId && c.kind === "cpd" && (c.issuedOn ?? "").startsWith(year) && c.verified === verified).reduce((s, c) => s + Number(c.hours ?? 0), 0);

const CredInput = z.object({
  personId: z.string().uuid().optional(), kind: z.enum(schema.credentialKind.enumValues), title: z.string().trim().min(2).max(120), reference: opt(z.string().trim().max(60)),
  issuedOn: opt(ISO), expiresOn: opt(ISO), hours: z.coerce.number().min(0).max(500).optional(), provider: opt(z.string().trim().max(80)),
  details: z.record(z.string(), z.string()).optional(),
});
const SELF_KINDS = ["cpd", "course", "fica_training", "board_exam"];

/** HR records any credential; staff record their own CPD, courses, FICA training and board exams (verified by HR). */
export async function addCredential(ctx: Ctx, raw: unknown) {
  const r = CredInput.safeParse(raw);
  if (!r.success) throw new UserError("Check the credential details.");
  const personId = r.data.personId ?? ctx.person.id;
  need(isAdmin(ctx) || (personId === ctx.person.id && SELF_KINDS.includes(r.data.kind)), "HR records admission and practising credentials.");
  if (r.data.issuedOn && r.data.expiresOn && r.data.expiresOn < r.data.issuedOn) throw new UserError("The expiry date is before the issue date.");
  return withFirm(ctx.firm.id, async tx => {
    editable(await personOr404(tx, personId));
    const [c] = await tx.insert(schema.credentials).values({ firmId: ctx.firm.id, personId, kind: r.data.kind, title: r.data.title, reference: r.data.reference ?? null,
      issuedOn: r.data.issuedOn ?? null, expiresOn: r.data.expiresOn ?? null, hours: r.data.hours ?? null, provider: r.data.provider ?? null, details: r.data.details ?? {},
      verifiedBy: isAdmin(ctx) ? ctx.person.id : null, verifiedAt: isAdmin(ctx) ? new Date() : null, createdBy: ctx.person.id }).returning();
    await audit(tx, ctx.actor, "credential.add", "credential", c.id, { personId, kind: c.kind });
    return c;
  });
}

export async function verifyCredential(ctx: Ctx, id: string) {
  need(can(who(ctx), "credentials.manage"));
  await withFirm(ctx.firm.id, async tx => {
    const [c] = await tx.select({ id: schema.credentials.id }).from(schema.credentials).where(eq(schema.credentials.id, id));
    if (!c) throw new UserError("Credential not found.", 404);
    await tx.update(schema.credentials).set({ verifiedBy: ctx.person.id, verifiedAt: new Date(), updatedAt: new Date() }).where(eq(schema.credentials.id, id));
    await audit(tx, ctx.actor, "credential.verify", "credential", id);
  });
}

/** F1/F2 firm register with Lapsed/Expiring flags, CPD totals per attorney (F4/I3) and FICA training coverage (F5). */
export async function credentialRegister(ctx: Ctx) {
  need(can(who(ctx), "credentials.manage"));
  return withFirm(ctx.firm.id, async tx => {
    const today = todayIn(ctx.firm.timezone);
    const names = await nameMap(tx);
    const rows = (await tx.select().from(schema.credentials).orderBy(asc(schema.credentials.expiresOn))).map(c => credentialView(c, today, names));
    const people = await tx.select().from(schema.people).where(and(eq(schema.people.status, "active"), isNull(schema.people.deactivatedAt), eq(schema.people.onboardingStatus, "complete")));
    const year = today.slice(0, 4);
    const cpd = people.filter(p => p.isAdmittedAttorney).map(p => ({ personId: p.id, name: displayName(p),
      // Staff record their own CPD; only what HR has verified counts toward the total. The rest is shown as awaiting verification.
      hours: cpdHours(rows, p.id, year, true), unverifiedHours: cpdHours(rows, p.id, year, false) }));
    const fica = people.map(p => ({ personId: p.id, name: displayName(p), done: rows.some(c => c.personId === p.id && c.kind === "fica_training" && c.status !== "Lapsed" && c.verified),
      awaitingVerification: rows.some(c => c.personId === p.id && c.kind === "fica_training" && c.status !== "Lapsed" && !c.verified) }));
    const cas = people.filter(p => p.employmentType === "candidate_attorney").map(p => ({ personId: p.id, name: displayName(p),
      items: rows.filter(c => c.personId === p.id && ["pvt_contract", "board_exam", "admission_application"].includes(c.kind)) }));
    return { rows, cpd, fica, candidateAttorneys: cas, summary: { lapsed: rows.filter(r => r.status === "Lapsed").length, expiring: rows.filter(r => r.status === "Expiring").length } };
  });
}

// =====================================================================================================================
// Requests (E1, E3, I2, K1, M1, G4) on the workflow engine
// =====================================================================================================================

const APPROVAL_KINDS = ["work_arrangement", "overtime", "expense", "coi_declaration"] as const;
const SERVICE_KINDS = ["employment_letter", "certificate_of_service", "uif_forms", "hr_query"] as const;
const MANAGER_VISIBLE_KINDS: (typeof schema.requestKind.enumValues)[number][] = [...APPROVAL_KINDS, "training"];
export const REQUEST_LABEL: Record<string, string> = {
  work_arrangement: "Remote / hybrid / flexi", overtime: "Overtime", training: "Training request", expense: "Expense claim", employment_letter: "Employment letter",
  certificate_of_service: "Certificate of service", uif_forms: "UIF forms", hr_query: "HR query", coi_declaration: "Conflict-of-interest declaration", record_update: "Correct my record",
};
const RequestInput = z.object({
  kind: z.enum(schema.requestKind.enumValues), title: opt(z.string().trim().max(120)), dateFrom: opt(ISO), dateTo: opt(ISO),
  amount: z.union([z.string(), z.number()]).optional(), hours: z.coerce.number().min(0).max(200).optional(), matterRef: opt(z.string().trim().max(60)),
  details: z.record(z.string(), z.string()).default({}),
});

export async function createRequest(ctx: Ctx, raw: unknown) {
  need(can(who(ctx), "requests.submit"));
  const r = RequestInput.safeParse(raw);
  if (!r.success) throw new UserError("Check the request details.");
  const d = r.data;
  // U10: amounts are validated as whole cents (at most two decimals, R1 000 000 ceiling).
  const cents = toCents(d.amount);
  if (d.amount !== undefined && d.amount !== "" && (cents === null || cents > 100_000_000)) throw new UserError("Enter the amount in rands and cents, for example 412.80.");
  if (d.kind === "expense" && !cents) throw new UserError("Enter the amount claimed.");
  if (d.kind === "overtime" && !d.hours) throw new UserError("Enter the overtime hours.");
  if (d.kind === "work_arrangement" && !d.dateFrom) throw new UserError("Choose the date(s) of the arrangement.");
  if (d.dateFrom && d.dateTo && d.dateTo < d.dateFrom) throw new UserError("The end date is before the start date.");
  return withFirm(ctx.firm.id, async tx => {
    const title = d.title || REQUEST_LABEL[d.kind];
    const [req] = await tx.insert(schema.hrRequests).values({ firmId: ctx.firm.id, personId: ctx.person.id, kind: d.kind, title, details: d.details, amount: cents ? fromCents(cents) : null,
      hours: d.hours ?? null, dateFrom: d.dateFrom ?? null, dateTo: d.dateTo ?? d.dateFrom ?? null, matterRef: d.matterRef ?? null, createdBy: ctx.person.id }).returning();
    let key = "hr_service", assignee: string | null = null;
    if ((APPROVAL_KINDS as readonly string[]).includes(d.kind) || d.kind === "training") {
      const route = await resolveApprover(tx, "leave", ctx.person.id, d.dateFrom ?? todayIn(ctx.firm.timezone));
      if (!route) throw new UserError("No approver could be found. Ask HR to set your manager.");
      key = d.kind === "training" ? "hr_approval_two_step" : "hr_approval"; assignee = route.approverId;
    }
    const inst = await startWorkflow(tx, ctx.actor, key, "hr_request", req.id, { assigneeId: assignee });
    await tx.update(schema.hrRequests).set({ workflowInstanceId: inst.id }).where(eq(schema.hrRequests.id, req.id));
    await audit(tx, ctx.actor, "request.create", "hr_request", req.id, { kind: d.kind });
    const recipients = assignee ? [assignee] : (await tx.select().from(schema.people)
      .where(and(eq(schema.people.role, "admin"), eq(schema.people.status, "active"), isNull(schema.people.deactivatedAt)))).map(a => a.id).filter(a => a !== ctx.person.id);
    for (const to of recipients) await enqueue(tx, { firmId: ctx.firm.id, recipientId: to, templateKey: "request.submitted",
      payload: { requester: displayName(ctx.person), kind: REQUEST_LABEL[d.kind], title }, dedupeKey: `req:${req.id}:submitted:${to}` });
    return req;
  });
}

const SERVICE_LETTER: Record<string, LetterTemplate> = { employment_letter: "employment_letter", certificate_of_service: "certificate_of_service" };

export async function decideRequest(ctx: Ctx, id: string, action: string, comment?: string, response?: string) {
  await withFirm(ctx.firm.id, async tx => {
    const [req] = await tx.select().from(schema.hrRequests).where(eq(schema.hrRequests.id, id));
    if (!req) throw new UserError("Request not found.", 404);
    const inst = await getInstance(tx, "hr_request", req.id);
    if (!inst) throw new UserError("Request not found.", 404);
    // Decided 22 Dec 2026: an expense claim cannot be approved until its receipt is attached.
    if (needsReceipt(req) && action.startsWith("approve")) throw new UserError("This claim has no receipt yet, so it cannot be approved. Ask the claimant to attach the receipt, or decline the claim.");
    const updated = await transition(tx, { instance: inst, action, actor: ctx.actor, actorRole: ctx.person.role, ownerId: req.personId, comment: comment ?? null,
      nextAssigneeId: action === "approve_manager" ? null : undefined });
    const patch: Partial<typeof schema.hrRequests.$inferInsert> = { updatedAt: new Date() };
    if (response) patch.response = response;
    if (action === "mark_paid") patch.paidAt = new Date();
    if (action === "complete" && SERVICE_LETTER[req.kind]) patch.letterId = (await issueLetter(tx, ctx, req.personId, SERVICE_LETTER[req.kind], req.details as Record<string, string>)).id;
    await tx.update(schema.hrRequests).set(patch).where(eq(schema.hrRequests.id, req.id));
    if (req.personId !== ctx.person.id) await enqueue(tx, { firmId: ctx.firm.id, recipientId: req.personId, templateKey: "request.updated",
      payload: { kind: REQUEST_LABEL[req.kind], title: req.title, state: updated.state.replace(/_/g, " "), by: displayName(ctx.person), comment: comment ?? response ?? "" }, dedupeKey: `req:${req.id}:${updated.state}` });
  });
}

const needsReceipt = (r: { kind: string; receiptDocumentId: string | null }) => r.kind === "expense" && !r.receiptDocumentId;

export async function attachReceipt(ctx: Ctx, requestId: string, documentId: string) {
  await withFirm(ctx.firm.id, async tx => {
    const [r] = await tx.select().from(schema.hrRequests).where(eq(schema.hrRequests.id, requestId));
    if (!r || r.personId !== ctx.person.id) throw new UserError("Request not found.", 404);
    // U9: the approver decided on the receipt they saw, so it cannot be swapped afterwards.
    const inst = await getInstance(tx, "hr_request", r.id);
    if (inst && inst.state !== "pending_approval") throw new UserError("This claim has already been decided, so its receipt can no longer be changed. Submit a new claim instead.");
    // The receipt must be the claimant's own upload: attaching it lets the approver open it.
    const [doc] = await tx.select().from(schema.documents).where(eq(schema.documents.id, documentId));
    if (!doc || doc.personId !== ctx.person.id) throw new UserError("Receipt not found. Upload it again.", 404);
    const had = !!r.receiptDocumentId;
    await tx.update(schema.hrRequests).set({ receiptDocumentId: documentId, updatedAt: new Date() }).where(eq(schema.hrRequests.id, r.id));
    // The approver was told the claim was waiting for a receipt; tell them it can now be decided.
    if (!had && r.kind === "expense" && inst?.assigneeId && inst.assigneeId !== ctx.person.id) await enqueue(tx, { firmId: ctx.firm.id, recipientId: inst.assigneeId, templateKey: "request.submitted",
      payload: { requester: displayName(ctx.person), kind: "Expense claim (receipt now attached)", title: r.title }, dedupeKey: `req:${r.id}:receipt:${inst.assigneeId}` });
    await audit(tx, ctx.actor, "request.receipt", "hr_request", r.id);
  });
}

export async function listRequests(tx: Tx, ctx: Ctx) {
  const reports = await directReportIds(tx, ctx.person.id);
  const names = await nameMap(tx);
  const rows = await tx.select({ r: schema.hrRequests, w: schema.workflowInstances }).from(schema.hrRequests)
    .innerJoin(schema.workflowInstances, eq(schema.workflowInstances.id, schema.hrRequests.workflowInstanceId))
    // A manager sees the team's requests that managers decide (arrangements, overtime, expenses, training, declarations).
    // Requests made to HR — queries, letters, UIF forms, record corrections — stay between the person and HR: an HR
    // query may be about the manager.
    .where(isAdmin(ctx) ? undefined : or(eq(schema.hrRequests.personId, ctx.person.id), eq(schema.workflowInstances.assigneeId, ctx.person.id),
      reports.length ? and(inArray(schema.hrRequests.personId, reports), inArray(schema.hrRequests.kind, MANAGER_VISIBLE_KINDS)) : undefined))
    .orderBy(desc(schema.hrRequests.createdAt));
  return rows.map(({ r, w }) => ({
    id: r.id, kind: r.kind, kindLabel: REQUEST_LABEL[r.kind], title: r.title, owner: r.personId, name: names.get(r.personId) ?? "", state: w.state,
    assignee: w.assigneeId ? names.get(w.assigneeId) ?? "" : "HR", dateFrom: r.dateFrom, dateTo: r.dateTo, amount: r.amount, hours: r.hours, matterRef: r.matterRef ?? "",
    details: r.details as Record<string, string>, response: r.response ?? "", letterId: r.letterId, paid: !!r.paidAt, completed: !!r.completedCredentialId, hasReceipt: !!r.receiptDocumentId,
    receiptId: r.personId === ctx.person.id || isAdmin(ctx) || w.assigneeId === ctx.person.id ? r.receiptDocumentId : null, created: r.createdAt,
    needsReceipt: needsReceipt(r) && w.state === "pending_approval",
    actions: allowedActions(w, ctx.person.id, ctx.person.role, r.personId).filter(a => !(needsReceipt(r) && a.startsWith("approve"))),
  }));
}

// =====================================================================================================================
// Probation and reviews (H1–H3)
// =====================================================================================================================

/** H1: created at onboarding completion; milestones at 1 and 2 months, decision before the end date. */
export async function createProbation(tx: Tx, ctx: Ctx, p: Person, months = 3) {
  const start = p.startDate ?? todayIn(ctx.firm.timezone);
  const end = p.probationEndDate ?? addDays(addMonths(start, months), -1);
  if (!p.probationEndDate) await tx.update(schema.people).set({ probationEndDate: end }).where(eq(schema.people.id, p.id));
  const [rv] = await tx.insert(schema.reviews).values({ firmId: ctx.firm.id, personId: p.id, reviewerId: p.reportsToId, kind: "probation", periodLabel: "Probation",
    periodStart: start, periodEnd: end, dueDate: addDays(end, -7),
    milestones: [{ label: "1-month check-in", due: addMonths(start, 1), done: false }, { label: "2-month review", due: addMonths(start, 2), done: false },
      { label: "Probation decision", due: addDays(end, -7), done: false }], createdBy: ctx.person.id }).returning();
  const inst = await startWorkflow(tx, ctx.actor, "probation", "review", rv.id, { assigneeId: p.reportsToId });
  await tx.update(schema.reviews).set({ workflowInstanceId: inst.id }).where(eq(schema.reviews.id, rv.id));
  return rv;
}

export async function startReview(ctx: Ctx, raw: unknown) {
  const r = z.object({ personId: z.string().uuid(), kind: z.enum(["probation", "annual"]), periodLabel: opt(z.string().trim().max(40)), periodStart: opt(ISO), periodEnd: opt(ISO), dueDate: opt(ISO) }).safeParse(raw);
  if (!r.success) throw new UserError("Choose a person and review type.");
  return withFirm(ctx.firm.id, async tx => {
    const p = await personOr404(tx, r.data.personId);
    need(isAdmin(ctx) || (ctx.isManager && p.reportsToId === ctx.person.id), "Only HR or the person's manager can start a review.");
    if (r.data.kind === "probation") {
      const open = await tx.select({ id: schema.reviews.id }).from(schema.reviews).innerJoin(schema.workflowInstances, eq(schema.workflowInstances.id, schema.reviews.workflowInstanceId))
        .where(and(eq(schema.reviews.personId, p.id), eq(schema.reviews.kind, "probation"), inArray(schema.workflowInstances.state, ["in_progress", "extended"])));
      if (open.length) throw new UserError("This person already has an open probation record.");
      return createProbation(tx, ctx, p);
    }
    const today = todayIn(ctx.firm.timezone);
    // H3: goals carry forward — the new review starts from the goals agreed in the person's last annual review.
    const earlier = await tx.select().from(schema.reviews).where(and(eq(schema.reviews.personId, p.id), eq(schema.reviews.kind, "annual"))).orderBy(desc(schema.reviews.periodEnd), desc(schema.reviews.createdAt));
    const carried = (earlier.map(e => ((e.goals ?? []) as { goal: string; measure: string; training: string }[]).filter(g => g.goal)).find(g => g.length) ?? []);
    const [rv] = await tx.insert(schema.reviews).values({ firmId: ctx.firm.id, personId: p.id, reviewerId: p.reportsToId, kind: "annual", goals: carried,
      periodLabel: r.data.periodLabel ?? `${today.slice(0, 4)} annual review`, periodStart: r.data.periodStart ?? `${today.slice(0, 4)}-01-01`,
      periodEnd: r.data.periodEnd ?? `${today.slice(0, 4)}-12-31`, dueDate: r.data.dueDate ?? addDays(today, 21), createdBy: ctx.person.id }).returning();
    const inst = await startWorkflow(tx, ctx.actor, "review", "review", rv.id, { assigneeId: p.reportsToId });
    await tx.update(schema.reviews).set({ workflowInstanceId: inst.id }).where(eq(schema.reviews.id, rv.id));
    await enqueue(tx, { firmId: ctx.firm.id, recipientId: p.id, templateKey: "review.started", payload: { period: rv.periodLabel, due: longDate(rv.dueDate) }, dedupeKey: `review:${rv.id}:start` });
    await audit(tx, ctx.actor, "review.start", "review", rv.id, { personId: p.id, kind: "annual" });
    return rv;
  });
}

const ReviewAction = z.object({
  action: z.string(), selfAssessment: opt(z.string().trim().max(4000)), managerFeedback: opt(z.string().trim().max(4000)), rating: z.coerce.number().int().min(1).max(5).optional(),
  goals: z.array(z.object({ goal: z.string().trim().min(2).max(200), measure: z.string().trim().max(200).default(""), training: z.string().trim().max(120).default("") })).max(10).optional(),
  comment: opt(z.string().trim().max(1000)), until: opt(ISO), milestone: z.coerce.number().int().min(0).max(10).optional(),
});

export async function reviewAction(ctx: Ctx, id: string, raw: unknown) {
  const r = ReviewAction.safeParse(raw);
  if (!r.success) throw new UserError("Check the review details.");
  const d = r.data;
  await withFirm(ctx.firm.id, async tx => {
    const [rv] = await tx.select().from(schema.reviews).where(eq(schema.reviews.id, id));
    if (!rv) throw new UserError("Review not found.", 404);
    if (d.action === "milestone") {
      need(isAdmin(ctx) || rv.reviewerId === ctx.person.id);
      const ms = (rv.milestones as { label: string; due: string; done: boolean }[]).map((m, i) => i === d.milestone ? { ...m, done: !m.done } : m);
      await tx.update(schema.reviews).set({ milestones: ms, updatedAt: new Date() }).where(eq(schema.reviews.id, rv.id));
      return;
    }
    if (d.action === "submit_self" && !d.selfAssessment) throw new UserError("Write your self-assessment before submitting it.");
    if (d.action === "submit_feedback" && (!d.managerFeedback || !d.rating)) throw new UserError("Give your feedback and a rating before submitting.");
    const inst = await getInstance(tx, "review", rv.id);
    if (!inst) throw new UserError("Review not found.", 404);
    await transition(tx, { instance: inst, action: d.action, actor: ctx.actor, actorRole: ctx.person.role, ownerId: rv.personId, comment: d.comment ?? null });
    const patch: Partial<typeof schema.reviews.$inferInsert> = { updatedAt: new Date() };
    if (d.action === "submit_self") { patch.selfAssessment = d.selfAssessment ?? ""; if (d.goals) patch.goals = d.goals; }
    if (d.action === "submit_feedback") { patch.managerFeedback = d.managerFeedback ?? ""; patch.rating = d.rating ?? null; if (d.goals) patch.goals = d.goals; }
    if (d.action === "extend" && (!d.until || !isRealDate(d.until) || d.until <= rv.periodEnd)) throw new UserError("Give the new probation end date; it must be after the current one.");
    if (["confirm", "extend", "terminate"].includes(d.action)) {
      patch.outcome = d.action === "confirm" ? "Confirmed" : d.action === "extend" ? `Extended to ${d.until ?? "—"}` : "Ended";
      const template: LetterTemplate = d.action === "confirm" ? "probation_confirmation" : d.action === "extend" ? "probation_extension" : "probation_termination";
      patch.outcomeLetterId = (await issueLetter(tx, ctx, rv.personId, template, { reason: d.comment ?? "", until: d.until ? longDate(d.until) : "", effective: longDate(todayIn(ctx.firm.timezone)) })).id;
      if (d.action === "extend" && d.until) await tx.update(schema.people).set({ probationEndDate: d.until }).where(eq(schema.people.id, rv.personId));
    }
    await tx.update(schema.reviews).set(patch).where(eq(schema.reviews.id, rv.id));
    await audit(tx, ctx.actor, `review.${d.action}`, "review", rv.id);
  });
}

export async function listReviews(tx: Tx, ctx: Ctx) {
  const reports = await directReportIds(tx, ctx.person.id);
  const names = await nameMap(tx);
  const rows = await tx.select({ r: schema.reviews, w: schema.workflowInstances }).from(schema.reviews)
    .innerJoin(schema.workflowInstances, eq(schema.workflowInstances.id, schema.reviews.workflowInstanceId))
    .where(isAdmin(ctx) ? undefined : or(eq(schema.reviews.personId, ctx.person.id), eq(schema.reviews.reviewerId, ctx.person.id), reports.length ? inArray(schema.reviews.personId, reports) : undefined))
    .orderBy(asc(schema.reviews.dueDate));
  return rows.map(({ r, w }) => {
    const own = r.personId === ctx.person.id;
    // The rating and manager feedback are visible to the employee only once submitted to them.
    const showManager = !own || ["employee_ack", "locked"].includes(w.state);
    return {
      id: r.id, kind: r.kind, personId: r.personId, name: names.get(r.personId) ?? "", reviewer: r.reviewerId ? names.get(r.reviewerId) ?? "" : "", period: r.periodLabel,
      periodStart: r.periodStart, periodEnd: r.periodEnd, due: r.dueDate, state: w.state, milestones: r.milestones, selfAssessment: r.selfAssessment ?? "",
      managerFeedback: showManager ? r.managerFeedback ?? "" : "", rating: showManager ? r.rating : null, goals: r.goals, outcome: r.outcome ?? "", letterId: r.outcomeLetterId,
      actions: allowedActions(w, ctx.person.id, ctx.person.role, r.personId),
    };
  });
}

// =====================================================================================================================
// Assets (J1, J2)
// =====================================================================================================================

export async function assetRegister(tx: Tx, ctx: Ctx) {
  const names = await nameMap(tx);
  const list = await tx.select().from(schema.assets).where(eq(schema.assets.isActive, true)).orderBy(asc(schema.assets.tag));
  const asg = await tx.select().from(schema.assetAssignments).where(isNull(schema.assetAssignments.returnedAt));
  const mine = asg.filter(a => a.personId === ctx.person.id);
  const assetsById = new Map(list.map(a => [a.id, a]));
  return {
    assets: isAdmin(ctx) ? list.map(a => { const cur = asg.find(x => x.assetId === a.id);
      return { id: a.id, tag: a.tag, type: a.type, description: a.description, serial: a.serial ?? "", holder: cur ? names.get(cur.personId) ?? "" : "", holderId: cur?.personId ?? null,
        assignmentId: cur?.id ?? null, receipt: !!cur?.receiptConfirmedAt }; }) : [],
    mine: mine.map(a => ({ assignmentId: a.id, tag: assetsById.get(a.assetId)?.tag ?? "", description: assetsById.get(a.assetId)?.description ?? "", receipt: !!a.receiptConfirmedAt })),
  };
}

export async function assetCommand(ctx: Ctx, raw: unknown) {
  const r = z.object({ op: z.enum(["create", "assign", "confirm", "return"]), tag: opt(z.string().trim().max(30)), type: z.enum(schema.assetType.enumValues).optional(),
    description: opt(z.string().trim().max(120)), serial: opt(z.string().trim().max(60)), assetId: z.string().uuid().optional(), personId: z.string().uuid().optional(),
    assignmentId: z.string().uuid().optional(), condition: opt(z.string().trim().max(200)) }).safeParse(raw);
  if (!r.success) throw new UserError("Check the asset details.");
  const d = r.data;
  await withFirm(ctx.firm.id, async tx => {
    if (d.op === "confirm") {
      const [a] = await tx.select().from(schema.assetAssignments).where(eq(schema.assetAssignments.id, d.assignmentId!));
      if (!a || a.personId !== ctx.person.id) throw new UserError("Assignment not found.", 404);
      await tx.update(schema.assetAssignments).set({ receiptConfirmedAt: new Date(), updatedAt: new Date() }).where(eq(schema.assetAssignments.id, a.id));
      return audit(tx, ctx.actor, "asset.receipt", "asset_assignment", a.id);
    }
    need(can(who(ctx), "assets.manage"));
    if (d.op === "create") {
      if (!d.tag || !d.type || !d.description) throw new UserError("Tag, type and description are required.");
      const [a] = await tx.insert(schema.assets).values({ firmId: ctx.firm.id, tag: d.tag, type: d.type, description: d.description, serial: d.serial ?? null, createdBy: ctx.person.id }).returning();
      return audit(tx, ctx.actor, "asset.create", "asset", a.id, { tag: a.tag });
    }
    if (d.op === "assign") {
      if (!d.assetId || !d.personId) throw new UserError("Choose the asset and the person.");
      const [asset] = await tx.select().from(schema.assets).where(eq(schema.assets.id, d.assetId));
      if (!asset || !asset.isActive) throw new UserError("Asset not found.", 404);
      const holder = await personOr404(tx, d.personId);
      if (holder.deactivatedAt) throw new UserError("This person has left; equipment cannot be issued to them.");
      d.description = asset.description;
      const busy = await tx.select().from(schema.assetAssignments).where(and(eq(schema.assetAssignments.assetId, d.assetId!), isNull(schema.assetAssignments.returnedAt)));
      if (busy.length) throw new UserError("That asset is already assigned — record its return first.");
      const [a] = await tx.insert(schema.assetAssignments).values({ firmId: ctx.firm.id, assetId: d.assetId!, personId: d.personId!, createdBy: ctx.person.id }).returning();
      await enqueue(tx, { firmId: ctx.firm.id, recipientId: d.personId!, templateKey: "asset.assigned", payload: { what: d.description ?? "equipment" }, dedupeKey: `asset:${a.id}` });
      return audit(tx, ctx.actor, "asset.assign", "asset_assignment", a.id, { personId: d.personId });
    }
    const [open] = d.assignmentId ? await tx.select().from(schema.assetAssignments).where(eq(schema.assetAssignments.id, d.assignmentId)) : [];
    if (!open) throw new UserError("Assignment not found.", 404);
    if (open.returnedAt) throw new UserError("This item has already been returned.");
    await tx.update(schema.assetAssignments).set({ returnedAt: new Date(), returnCondition: d.condition ?? null, updatedAt: new Date() }).where(eq(schema.assetAssignments.id, d.assignmentId!));
    await audit(tx, ctx.actor, "asset.return", "asset_assignment", d.assignmentId!, { condition: d.condition });
  });
}

// =====================================================================================================================
// Confidential HR cases (L1, L2): named officers only; invisible to other admins; every access logged.
// =====================================================================================================================

/**
 * L4: the stages a fair process works through before any decision on incapacity. They follow the guidelines of the
 * Code of Good Practice: Dismissal (in force from 4 September 2025, which replaced Schedule 8 of the Labour Relations
 * Act): investigate, let the employee be heard, support and time to improve, and alternatives short of dismissal.
 * They are prompts for the case officers, not legal advice; the firm settles the wording.
 */
type CaseStep = { key: string; label: string; done: boolean; doneAt?: string; by?: string; note?: string };
const CASE_STEPS: Partial<Record<(typeof schema.caseKind.enumValues)[number], { key: string; label: string }[]>> = {
  incapacity: [
    { key: "investigate", label: "Find out the extent of the ill health or injury, and how long it is likely to last (medical information only with the employee’s consent)" },
    { key: "heard", label: "Give the employee the opportunity to state their case" },
    { key: "alternatives", label: "Consider alternatives short of dismissal: adapted duties, other work, changed hours, more time" },
    { key: "support", label: "Where alcohol or drug dependency is involved, consider counselling or rehabilitation" },
    { key: "outcome", label: "Decide the outcome and give it to the employee in writing, with reasons" },
  ],
  performance: [
    { key: "standard", label: "Record the standard required and where performance falls short" },
    { key: "heard", label: "Give the employee the opportunity to respond to the concerns" },
    { key: "support", label: "Give appropriate guidance, training or counselling" },
    { key: "time", label: "Agree a reasonable period to improve and set the review date" },
    { key: "review", label: "Review performance at the end of that period" },
    { key: "alternatives", label: "Consider alternatives short of dismissal" },
    { key: "outcome", label: "Decide the outcome and give it to the employee in writing, with reasons" },
  ],
};

export async function listCases(ctx: Ctx) {
  need(can(who(ctx), "cases.open"));
  return withFirm(ctx.firm.id, async tx => {
    const names = await nameMap(tx);
    const rows = await tx.select().from(schema.hrCases).where(sql`${ctx.person.id}::uuid = any(${schema.hrCases.officerIds})`).orderBy(desc(schema.hrCases.createdAt));
    for (const c of rows) await logAccess(tx, ctx.actor, "hr_case", c.id, "view");
    return rows.map(c => ({ id: c.id, caseNo: c.caseNo, personId: c.personId, person: names.get(c.personId) ?? "", kind: c.kind, summary: c.summary, status: c.status,
      officers: c.officerIds.map(o => names.get(o) ?? ""), officerIds: c.officerIds, nextReviewDate: c.nextReviewDate,
      steps: (c.steps as CaseStep[]).map(s => ({ ...s, by: s.by ? names.get(s.by) ?? "" : "" })), notes: (c.notes as { at: string; by: string; text: string }[]).map(n => ({ ...n, by: names.get(n.by) ?? "" })), opened: c.createdAt }));
  });
}

export async function caseCommand(ctx: Ctx, raw: unknown) {
  need(can(who(ctx), "cases.open"));
  const r = z.object({ op: z.enum(["open", "note", "close", "letter", "reassign", "review", "step"]), stepKey: opt(z.string().max(40)), nextReviewDate: opt(ISO), id: z.string().uuid().optional(), personId: z.string().uuid().optional(),
    kind: z.enum(schema.caseKind.enumValues).optional(), summary: opt(z.string().trim().max(500)), officerIds: z.array(z.string().uuid()).optional(),
    text: opt(z.string().trim().max(4000)), template: z.enum(["hearing_notice", "grievance_acknowledgement", "outcome_letter"]).optional(), extra: z.record(z.string(), z.string()).default({}) }).safeParse(raw);
  if (!r.success) throw new UserError("Check the case details.");
  const d = r.data;
  return withFirm(ctx.firm.id, async tx => {
    if (d.op === "open") {
      if (!d.personId || !d.kind || !d.summary) throw new UserError("Person, type and summary are required.");
      const n = (await tx.execute(sql`select count(*)::int + 1 as n from hr_cases`)).rows[0] as { n: number };
      await personOr404(tx, d.personId);
      const officers = [...new Set([ctx.person.id, ...(d.officerIds ?? [])])].filter(o => o !== d.personId);
      const hrAdmins = new Set((await tx.select({ id: schema.people.id }).from(schema.people).where(and(eq(schema.people.role, "admin"), eq(schema.people.status, "active"), isNull(schema.people.deactivatedAt)))).map(a => a.id));
      if (!officers.length) throw new UserError("A case about you must be opened by, and assigned to, another HR administrator.");
      if (officers.some(o => !hrAdmins.has(o))) throw new UserError("Case officers must be active HR administrators.");
      const [c] = await tx.insert(schema.hrCases).values({ firmId: ctx.firm.id, caseNo: `HR-${todayIn(ctx.firm.timezone).slice(0, 4)}-${String(n.n).padStart(3, "0")}`,
        personId: d.personId, kind: d.kind, summary: d.summary, officerIds: officers, createdBy: ctx.person.id,
        steps: (CASE_STEPS[d.kind] ?? []).map(s => ({ ...s, done: false })) }).returning();
      await audit(tx, ctx.actor, "case.open", "hr_case", c.id, { kind: c.kind });
      return { id: c.id };
    }
    const [c] = await tx.select().from(schema.hrCases).where(eq(schema.hrCases.id, d.id!));
    if (!c || !c.officerIds.includes(ctx.person.id)) throw new UserError("Case not found.", 404); // invisible to non-officers, even admins
    await logAccess(tx, ctx.actor, "hr_case", c.id, "view");
    if (d.op === "reassign") {
      // U5: the new list replaces the old one, so anyone left off loses access at once. Officers must be HR administrators,
      // never the person the case is about, and at least one must remain.
      const admins = new Set((await tx.select({ id: schema.people.id }).from(schema.people).where(and(eq(schema.people.role, "admin"), isNull(schema.people.deactivatedAt)))).map(a => a.id));
      const officers = [...new Set(d.officerIds ?? [])].filter(o => o !== c.personId);
      if (!officers.length) throw new UserError("A case needs at least one officer.");
      if (officers.some(o => !admins.has(o))) throw new UserError("Case officers must be active HR administrators.");
      const names = await nameMap(tx);
      await tx.update(schema.hrCases).set({ officerIds: officers, updatedAt: new Date(),
        notes: [...(c.notes as unknown[]), { at: new Date().toISOString(), by: ctx.person.id, text: `Officers changed to: ${officers.map(o => names.get(o)).join(", ")}` }] }).where(eq(schema.hrCases.id, c.id));
      await audit(tx, ctx.actor, "case.reassign", "hr_case", c.id, { officers: officers.length });
      return {};
    }
    if (d.op === "review") {
      await tx.update(schema.hrCases).set({ nextReviewDate: d.nextReviewDate ?? null, updatedAt: new Date() }).where(eq(schema.hrCases.id, c.id));
      await audit(tx, ctx.actor, "case.review", "hr_case", c.id);
      return {};
    }
    if (d.op === "step") {
      // L4: a stage is ticked with a note of what was done; the note goes on the case timeline. Un-ticking is allowed and is recorded too.
      if (c.status !== "open") throw new UserError("This case is closed.");
      const steps = c.steps as CaseStep[], step = steps.find(s => s.key === d.stepKey);
      if (!step) throw new UserError("Step not found.", 404);
      if (!step.done && !d.text) throw new UserError("Say briefly what was done for this step.");
      const now = new Date().toISOString();
      const next = steps.map(s => s.key !== step.key ? s : step.done ? { key: s.key, label: s.label, done: false } : { ...s, done: true, doneAt: now, by: ctx.person.id, note: d.text });
      await tx.update(schema.hrCases).set({ steps: next, updatedAt: new Date(),
        notes: [...(c.notes as unknown[]), { at: now, by: ctx.person.id, text: step.done ? `Step reopened: ${step.label}` : `Step done: ${step.label}. ${d.text}` }] }).where(eq(schema.hrCases.id, c.id));
      await audit(tx, ctx.actor, "case.step", "hr_case", c.id, { step: step.key, done: !step.done });
      return {};
    }
    if (d.op === "note") {
      if (!d.text) throw new UserError("Write the note.");
      await tx.update(schema.hrCases).set({ notes: [...(c.notes as unknown[]), { at: new Date().toISOString(), by: ctx.person.id, text: d.text }], updatedAt: new Date() }).where(eq(schema.hrCases.id, c.id));
    } else if (d.op === "close") {
      // L4: closing with stages outstanding is allowed (the person may have recovered or resigned) but the reason is recorded.
      const left = (c.steps as CaseStep[]).filter(s => !s.done).length;
      if (left && !d.text) throw new UserError(`${left} step${left === 1 ? " is" : "s are"} not done. Say why the case is being closed now.`);
      await tx.update(schema.hrCases).set({ status: "closed", updatedAt: new Date(),
        notes: left ? [...(c.notes as unknown[]), { at: new Date().toISOString(), by: ctx.person.id, text: `Closed with ${left} step${left === 1 ? "" : "s"} outstanding: ${d.text}` }] : c.notes }).where(eq(schema.hrCases.id, c.id));
    } else {
      const l = await issueLetter(tx, ctx, c.personId, d.template!, d.extra);
      await tx.update(schema.hrCases).set({ notes: [...(c.notes as unknown[]), { at: new Date().toISOString(), by: ctx.person.id, text: `Letter issued: ${l.title}` }] }).where(eq(schema.hrCases.id, c.id));
      await audit(tx, ctx.actor, `case.${d.op}`, "hr_case", c.id);
      return { letterId: l.id };
    }
    await audit(tx, ctx.actor, `case.${d.op}`, "hr_case", c.id);
    return {};
  });
}

// =====================================================================================================================
// Announcements (M3) and the policy library (G2, G3)
// =====================================================================================================================

export async function listAnnouncements(tx: Tx, ctx: Ctx) {
  const today = todayIn(ctx.firm.timezone);
  const rows = await tx.select().from(schema.announcements).orderBy(desc(schema.announcements.pinned), desc(schema.announcements.publishedAt));
  return rows.filter(a => (!a.expiresOn || a.expiresOn >= today) && (isAdmin(ctx) || a.audience === "all" ||
    (a.audience === "department" && a.audienceValue === ctx.person.departmentId) || (a.audience === "role" && a.audienceValue === ctx.person.role)))
    .map(a => ({ id: a.id, title: a.title, body: a.body, pinned: a.pinned, audience: a.audience, published: a.publishedAt }));
}

export async function createAnnouncement(ctx: Ctx, raw: unknown) {
  need(can(who(ctx), "announcements.manage"));
  const r = z.object({ title: z.string().trim().min(3).max(120), body: z.string().trim().min(3).max(2000), audience: z.enum(["all", "department", "role"]).default("all"),
    audienceValue: opt(z.string().max(60)), pinned: z.boolean().default(false), expiresOn: opt(ISO) }).safeParse(raw);
  if (!r.success) throw new UserError("A title and message are required.");
  await withFirm(ctx.firm.id, async tx => {
    const [a] = await tx.insert(schema.announcements).values({ firmId: ctx.firm.id, ...r.data, audienceValue: r.data.audienceValue ?? null, expiresOn: r.data.expiresOn ?? null, createdBy: ctx.person.id }).returning();
    await audit(tx, ctx.actor, "announcement.create", "announcement", a.id);
  });
}

/** G2/G3: a firm-wide acknowledgement document; a new version supersedes the old and re-issues acknowledgement to everyone. */
/** A9: notices the law requires an employer to display. They sit in the policy library and need no acknowledgement. */
export const NOTICE_CODES = ["bcea_rights"] as const;
export const NOTICE_LABEL: Record<(typeof NOTICE_CODES)[number], string> = { bcea_rights: "Summary of employee rights (BCEA, section 30)" };

export async function publishPolicy(ctx: Ctx, raw: unknown) {
  need(can(who(ctx), "policies.manage"));
  const r = z.object({ title: z.string().trim().min(3).max(120), body: z.string().trim().min(10).max(50_000), notice: z.preprocess(v => v || undefined, z.enum(NOTICE_CODES).optional()) }).safeParse(raw);
  if (!r.success) throw new UserError("A title and the policy text are required.");
  const notice = r.data.notice ?? null;
  return withFirm(ctx.firm.id, async tx => {
    const prior = await tx.select().from(schema.ackDocuments).where(and(eq(schema.ackDocuments.kind, "policy"), isNull(schema.ackDocuments.personId),
      eq(schema.ackDocuments.title, r.data.title), isNull(schema.ackDocuments.supersededById)));
    const bytes = Buffer.from(r.data.body, "utf8");
    const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
    const blobPath = `${ctx.firm.id}/policies/${sha256}.md`;
    await putBytes(ctx.firm.id, blobPath, bytes, "text/markdown");
    const [doc] = await tx.insert(schema.ackDocuments).values({ firmId: ctx.firm.id, kind: "policy", personId: null, title: r.data.title, noticeCode: notice,
      version: (prior[0]?.version ?? 0) + 1, blobPath, sha256, createdBy: ctx.person.id }).returning();
    for (const o of prior) await tx.update(schema.ackDocuments).set({ supersededById: doc.id, updatedAt: new Date() }).where(eq(schema.ackDocuments.id, o.id));
    // A statutory notice is displayed, not acknowledged, so nobody is emailed to acknowledge it.
    const staff = notice ? [] : await tx.select().from(schema.people).where(and(eq(schema.people.status, "active"), isNull(schema.people.deactivatedAt), eq(schema.people.onboardingStatus, "complete")));
    for (const p of staff) await enqueue(tx, { firmId: ctx.firm.id, recipientId: p.id, templateKey: "ack.issued", payload: { title: `${doc.title} (version ${doc.version})`, firm: ctx.firm.displayName }, dedupeKey: `ack:${doc.id}:${p.id}` });
    await audit(tx, ctx.actor, "policy.publish", "ack_document", doc.id, { title: doc.title, version: doc.version });
    return doc;
  });
}

export async function listPolicies(tx: Tx, ctx: Ctx) {
  const docs = await tx.select().from(schema.ackDocuments).where(and(eq(schema.ackDocuments.kind, "policy"), isNull(schema.ackDocuments.personId), isNull(schema.ackDocuments.supersededById)))
    .orderBy(asc(schema.ackDocuments.title));
  const acks = docs.length ? await tx.select().from(schema.acknowledgements).where(inArray(schema.acknowledgements.ackDocumentId, docs.map(d => d.id))) : [];
  // Counted over current staff only, so someone who has left neither inflates the total nor counts as acknowledged.
  const staffIds = new Set(isAdmin(ctx) ? (await tx.select({ id: schema.people.id }).from(schema.people)
    .where(and(eq(schema.people.status, "active"), isNull(schema.people.deactivatedAt), eq(schema.people.onboardingStatus, "complete")))).map(p => p.id) : []);
  const staff = staffIds.size;
  const out = [];
  for (const d of docs) {
    const mine = acks.find(a => a.ackDocumentId === d.id && a.personId === ctx.person.id);
    out.push({ id: d.id, title: d.title, version: d.version, issuedAt: d.issuedAt, notice: d.noticeCode as (typeof NOTICE_CODES)[number] | null, text: (await getBytes(ctx.firm.id, d.blobPath)).toString("utf8"),
      acknowledgedAt: mine?.acknowledgedAt ?? null, ackCount: acks.filter(a => a.ackDocumentId === d.id && staffIds.has(a.personId)).length, staffCount: staff });
  }
  return out;
}

// =====================================================================================================================
// Offboarding (N1–N3, N5)
// =====================================================================================================================

type CheckItem = { key: string; label: string; owner: string; done: boolean; doneAt?: string };
type Handover = { matterRef: string; toPersonId: string; notes: string; accepted: boolean; acceptedAt?: string };

export async function startOffboarding(ctx: Ctx, raw: unknown) {
  need(can(who(ctx), "offboarding.manage"));
  const r = z.object({ personId: z.string().uuid(), type: z.enum(schema.offboardingType.enumValues), noticeDate: ISO, lastWorkingDay: ISO }).safeParse(raw);
  if (!r.success) throw new UserError("Choose the person, type, notice date and last working day.");
  if (r.data.personId === ctx.person.id) throw new UserError("You cannot offboard yourself.");
  if (r.data.lastWorkingDay < r.data.noticeDate) throw new UserError("The last working day is before the notice date.");
  return withFirm(ctx.firm.id, async tx => {
    const p = await personOr404(tx, r.data.personId);
    if (p.deactivatedAt) throw new UserError("This person has already left.");
    const existing = await tx.select({ id: schema.offboardings.id }).from(schema.offboardings).where(eq(schema.offboardings.personId, p.id));
    if (existing.length && p.employmentStatus === "on_notice") throw new UserError("An offboarding is already open for this person.");
    const open = await tx.select({ a: schema.assetAssignments, asset: schema.assets }).from(schema.assetAssignments)
      .innerJoin(schema.assets, eq(schema.assets.id, schema.assetAssignments.assetId)).where(and(eq(schema.assetAssignments.personId, p.id), isNull(schema.assetAssignments.returnedAt)));
    // G5: restraint and confidentiality undertakings this person has on record, so HR reminds them before they go.
    const undertakings = [
      ...(await listAgreements(tx, ctx, p.id)).filter(a => [AGREEMENT_LABEL.restraint, AGREEMENT_LABEL.nda].some(l => a.title.startsWith(l)))
        .map(a => `${a.title}${a.acknowledgedAt ? ` (acknowledged ${longDate(a.acknowledgedAt.toISOString().slice(0, 10))})` : " (issued, not acknowledged)"}`),
      ...(await tx.select({ d: schema.documents, label: schema.documentCategories.label, code: schema.documentCategories.code }).from(schema.documents)
        .innerJoin(schema.documentCategories, eq(schema.documentCategories.id, schema.documents.categoryId))
        .where(and(eq(schema.documents.personId, p.id), ne(schema.documents.status, "superseded")))).filter(x => ["RESTRAINT", "NDA"].includes(x.code)).map(x => `${x.label} on file (${x.d.fileName})`),
    ];
    const checklist: CheckItem[] = [
      { key: "letter", label: "Resignation / termination letter on file", owner: "HR", done: false },
      { key: "obligations", owner: "HR", done: false, label: undertakings.length
        ? `Remind ${p.firstName} in writing of their continuing obligations: ${undertakings.join("; ")}`
        : `Check ${p.firstName}’s contract for restraint and confidentiality clauses (none are recorded in the portal) and remind them in writing` },
      ...(p.isFeeEarner ? [{ key: "matters", label: "All matters handed over and accepted", owner: "Manager", done: false }] : []),
      // Ticked by HR when the item is back: ticking it also marks the asset returned in the register.
      ...open.map(o => ({ key: `asset:${o.a.id}`, label: `Return ${o.asset.tag} — ${o.asset.description}`, owner: "HR", done: false })),
      { key: "access", label: "Microsoft 365, practice-management and building access removed on the last day", owner: "IT", done: false },
      { key: "final_pay", label: "Final pay incl. untaken annual leave (BCEA s40) sent to payroll", owner: "Finance", done: false },
      { key: "certificate", label: "Certificate of service issued (BCEA s42)", owner: "HR", done: false },
      { key: "ui19", label: "UI-19 completed for UIF", owner: "HR", done: false },
      { key: "exit_interview", label: "Exit interview completed", owner: "Employee", done: false },
      ...(p.isAdmittedAttorney ? [{ key: "lpc", label: "LPC and Fidelity Fund notified of change of practice", owner: "HR", done: false }] : []),
    ];
    const [o] = await tx.insert(schema.offboardings).values({ firmId: ctx.firm.id, personId: p.id, type: r.data.type, noticeDate: r.data.noticeDate,
      lastWorkingDay: r.data.lastWorkingDay, checklist, handovers: [], createdBy: ctx.person.id }).returning();
    await tx.update(schema.people).set({ lastWorkingDay: r.data.lastWorkingDay, employmentStatus: "on_notice", updatedAt: new Date() }).where(eq(schema.people.id, p.id));
    await tx.insert(schema.employmentEvents).values({ firmId: ctx.firm.id, personId: p.id, kind: "exit", effectiveDate: r.data.lastWorkingDay,
      summary: `${r.data.type.replace("_", " ")} — notice given ${longDate(r.data.noticeDate)}`, createdBy: ctx.person.id });
    await audit(tx, ctx.actor, "offboarding.start", "offboarding", o.id, { personId: p.id, type: o.type });
    return o;
  });
}

export async function offboardingCommand(ctx: Ctx, id: string, raw: unknown) {
  const r = z.object({ op: z.enum(["check", "handover", "accept", "exit_interview", "sign_off", "certificate"]), key: z.string().optional(),
    matterRef: opt(z.string().trim().max(60)), toPersonId: z.string().uuid().optional(), notes: opt(z.string().trim().max(500)), index: z.coerce.number().int().optional(),
    answers: z.record(z.string(), z.string().max(2000)).optional() }).safeParse(raw);
  if (!r.success) throw new UserError("Check the details.");
  const d = r.data;
  return withFirm(ctx.firm.id, async tx => {
    const [o] = await tx.select().from(schema.offboardings).where(eq(schema.offboardings.id, id));
    if (!o) throw new UserError("Offboarding not found.", 404);
    const p = await personOr404(tx, o.personId);
    const admin = isAdmin(ctx), self = o.personId === ctx.person.id, mgr = p.reportsToId === ctx.person.id;
    const checklist = o.checklist as CheckItem[], handovers = o.handovers as Handover[];
    const now = new Date().toISOString();
    if (d.op === "check") {
      const item = checklist.find(c => c.key === d.key);
      if (!item) throw new UserError("Item not found.");
      need(admin || (self && item.owner === "Employee" && !item.key.startsWith("asset:")) || (mgr && item.owner === "Manager"));
      item.done = !item.done; item.doneAt = item.done ? now : undefined;
      if (item.key.startsWith("asset:")) await tx.update(schema.assetAssignments).set({ returnedAt: item.done ? new Date() : null }).where(eq(schema.assetAssignments.id, item.key.slice(6)));
    } else if (d.op === "handover") {
      need(admin || self || mgr);
      if (!d.matterRef || !d.toPersonId) throw new UserError("Matter and receiving colleague are required.");
      const to = await personOr404(tx, d.toPersonId);
      if (to.id === o.personId || to.deactivatedAt || to.employmentStatus !== "active") throw new UserError("Choose a colleague who is staying with the firm.");
      handovers.push({ matterRef: d.matterRef, toPersonId: d.toPersonId, notes: d.notes ?? "", accepted: false });
      await enqueue(tx, { firmId: ctx.firm.id, recipientId: d.toPersonId, templateKey: "handover.offboarding", payload: { from: displayName(p), matter: d.matterRef }, dedupeKey: `offb:${o.id}:${d.matterRef}` });
    } else if (d.op === "accept") {
      const h = handovers[d.index ?? -1];
      if (!h || h.toPersonId !== ctx.person.id) throw new UserError("Handover not found.", 404);
      h.accepted = true; h.acceptedAt = now;
    } else if (d.op === "exit_interview") {
      need(self || admin);
      await tx.update(schema.offboardings).set({ exitInterview: { ...(d.answers ?? {}), submittedAt: now } }).where(eq(schema.offboardings.id, o.id));
      const item = checklist.find(c => c.key === "exit_interview"); if (item) { item.done = true; item.doneAt = now; }
    } else if (d.op === "sign_off") {
      need(admin || mgr);
      if (handovers.some(h => !h.accepted)) throw new UserError("Every matter handover must be accepted before sign-off.");
      await tx.update(schema.offboardings).set({ managerSignedOffAt: new Date() }).where(eq(schema.offboardings.id, o.id));
      const item = checklist.find(c => c.key === "matters"); if (item) { item.done = true; item.doneAt = now; }
    } else {
      need(admin);
      await issueLetter(tx, ctx, o.personId, "certificate_of_service", { lastDay: o.lastWorkingDay, reason: o.type.replace("_", " ") });
      const item = checklist.find(c => c.key === "certificate"); if (item) { item.done = true; item.doneAt = now; }
    }
    await tx.update(schema.offboardings).set({ checklist, handovers, updatedAt: new Date() }).where(eq(schema.offboardings.id, o.id));
    await audit(tx, ctx.actor, `offboarding.${d.op}`, "offboarding", o.id, { key: d.key });
    return {};
  });
}

export async function listOffboardings(tx: Tx, ctx: Ctx) {
  const names = await nameMap(tx);
  const reports = await directReportIds(tx, ctx.person.id);
  const rows = await tx.select().from(schema.offboardings).orderBy(desc(schema.offboardings.lastWorkingDay));
  return rows.filter(o => isAdmin(ctx) || o.personId === ctx.person.id || reports.includes(o.personId) || (o.handovers as Handover[]).some(h => h.toPersonId === ctx.person.id))
    .map(o => {
      // A colleague who is only receiving a matter sees their own handovers and the last day: not why the person is
      // leaving, and not the rest of the checklist.
      const full = isAdmin(ctx) || o.personId === ctx.person.id || reports.includes(o.personId);
      const handovers = (o.handovers as Handover[]).map((h, i) => ({ ...h, index: i, to: names.get(h.toPersonId) ?? "" })).filter(h => full || h.toPersonId === ctx.person.id);
      return {
        id: o.id, personId: o.personId, name: names.get(o.personId) ?? "", type: full ? o.type : "", noticeDate: full ? o.noticeDate : "", lastWorkingDay: o.lastWorkingDay,
        checklist: full ? o.checklist as CheckItem[] : [], handovers, limited: !full,
        exitInterviewDone: !!o.exitInterview, exitInterview: isAdmin(ctx) ? o.exitInterview : null, signedOff: !!o.managerSignedOffAt,
        progress: full ? Math.round(100 * (o.checklist as CheckItem[]).filter(c => c.done).length / Math.max(1, (o.checklist as CheckItem[]).length)) : 0,
      };
    });
}

// =====================================================================================================================
// Court / office roster for reception (E4) and the payroll change report (K2)
// =====================================================================================================================

export async function roster(ctx: Ctx, weekStart?: string) {
  need(can(who(ctx), "roster.view"));
  return withFirm(ctx.firm.id, async tx => {
    const today = todayIn(ctx.firm.timezone);
    const ws = weekStart ?? addDays(today, -((new Date(`${today}T00:00:00Z`).getUTCDay() + 6) % 7));
    const days = [0, 1, 2, 3, 4].map(i => addDays(ws, i));
    const people = await tx.select().from(schema.people).where(and(eq(schema.people.status, "active"), isNull(schema.people.deactivatedAt), eq(schema.people.onboardingStatus, "complete")))
      .orderBy(asc(schema.people.firstName));
    const leave = await tx.execute(sql`select r.person_id, d.date::text as date from leave_request_days d join leave_requests r on r.id = d.request_id
      join workflow_instances w on w.id = r.workflow_instance_id where w.state in ('approved','completed') and d.fraction > 0 and d.date between ${days[0]} and ${days[4]}`);
    const arr = await tx.select({ r: schema.hrRequests }).from(schema.hrRequests).innerJoin(schema.workflowInstances, eq(schema.workflowInstances.id, schema.hrRequests.workflowInstanceId))
      .where(and(eq(schema.hrRequests.kind, "work_arrangement"), eq(schema.workflowInstances.state, "approved"), lte(schema.hrRequests.dateFrom, days[4]), gte(schema.hrRequests.dateTo, days[0])));
    const hol = await tx.select().from(schema.publicHolidays).where(and(gte(schema.publicHolidays.observedDate, days[0]), lte(schema.publicHolidays.observedDate, days[4])));
    const away = new Set((leave.rows as { person_id: string; date: string }[]).map(x => `${x.person_id}|${x.date}`));
    // U1: a recorded attendance status for the day overrides the planned one.
    const recorded = new Map((await tx.select().from(schema.attendanceRecords).where(and(gte(schema.attendanceRecords.date, days[0]), lte(schema.attendanceRecords.date, days[4]))))
      .map(a => [`${a.personId}|${a.date}`, a.status]));
    const RECORDED: Record<string, string> = { office: "Office", remote: "Remote", court: "Court", absent: "Absent" };
    // C7/C8: reception needs to know where to send a call — who is covering someone who is away, and who works with whom.
    const cal = (await calendar(tx, days[0])).filter(e => e.start <= days[4]);
    const byId = new Map(people.map(p => [p.id, p]));
    const supports = (id: string) => people.filter(x => x.worksWithId === id).map(displayName);
    return {
      canRecord: can(who(ctx), "attendance.record"), today,
      covering: cal.filter(e => e.start <= today && e.end >= today && away.has(`${e.personId}|${today}`) && (e.coveredBy || e.worksWith))
        .map(e => ({ away: e.name, coveredBy: e.coveredBy, worksWith: e.worksWith, until: e.end })),
      days: days.map(d => ({ date: d, label: longDate(d), holiday: hol.find(h => h.observedDate === d)?.name ?? "" })),
      people: people.filter(p => !p.startDate || p.startDate <= days[4]).map(p => ({ id: p.id, name: displayName(p), title: p.jobTitle ?? "",
        worksWith: p.worksWithId && byId.has(p.worksWithId) ? displayName(byId.get(p.worksWithId)!) : "", supports: supports(p.id), cells: days.map(d => {
        if (p.startDate && d < p.startDate) return "Not started";
        if (hol.some(h => h.observedDate === d)) return "Holiday";
        if (!(p.workPattern?.length ? p.workPattern : [1, 2, 3, 4, 5]).includes(((new Date(`${d}T00:00:00Z`).getUTCDay() + 6) % 7) + 1)) return "Not working";
        if (away.has(`${p.id}|${d}`)) return "Away";
        if (recorded.has(`${p.id}|${d}`)) return `${RECORDED[recorded.get(`${p.id}|${d}`)!]} ✓`;
        const a = arr.find(x => x.r.personId === p.id && x.r.dateFrom! <= d && x.r.dateTo! >= d);
        if (a) return (a.r.details as Record<string, string>).mode === "court" ? `Court${(a.r.details as Record<string, string>).where ? ` — ${(a.r.details as Record<string, string>).where}` : ""}` : "Remote";
        return "Office";
      }) })),
    };
  });
}

export async function payrollChanges(ctx: Ctx, raw: unknown) {
  need(can(who(ctx), "payroll.changes"));
  const r = z.object({ from: ISO, to: ISO }).safeParse(raw);
  if (!r.success || r.data.to < r.data.from) throw new UserError("Choose a valid period.");
  const { from, to } = r.data;
  return withFirm(ctx.firm.id, async tx => {
    const names = await nameMap(tx);
    const people = await tx.select().from(schema.people);
    const lines: { employeeNo: string; name: string; change: string; detail: string; quantity: string }[] = [];
    const add = (p: Person, change: string, detail: string, quantity = "") => lines.push({ employeeNo: p.employeeNo ?? "", name: displayName(p), change, detail, quantity });
    for (const p of people) {
      if (p.startDate && p.startDate >= from && p.startDate <= to) add(p, "Hire", `Starts ${longDate(p.startDate)} as ${p.jobTitle ?? "—"}`);
      if (p.lastWorkingDay && p.lastWorkingDay >= from && p.lastWorkingDay <= to) {
        const annual = (await balancesFor(tx, p, p.lastWorkingDay)).find(b => b.code === "annual");
        add(p, "Exit", `Last working day ${longDate(p.lastWorkingDay)}`);
        if (annual && annual.available > 0) add(p, "Leave payout", "Untaken annual leave (BCEA s40)", `${annual.available} days`);
      }
    }
    const unpaid = await tx.execute(sql`select r.person_id, sum(d.fraction)::float as days from leave_request_days d join leave_requests r on r.id = d.request_id
      join leave_types t on t.id = r.leave_type_id join workflow_instances w on w.id = r.workflow_instance_id
      where w.state in ('approved','completed') and t.is_paid = false and d.date between ${from} and ${to} group by r.person_id`);
    for (const u of unpaid.rows as { person_id: string; days: number }[]) { const p = people.find(x => x.id === u.person_id)!; add(p, "Unpaid leave", "Deduct", `${u.days} days`); }
    const reqs = await tx.select({ r: schema.hrRequests, w: schema.workflowInstances }).from(schema.hrRequests)
      .innerJoin(schema.workflowInstances, eq(schema.workflowInstances.id, schema.hrRequests.workflowInstanceId))
      .where(and(inArray(schema.hrRequests.kind, ["overtime", "expense"]), inArray(schema.workflowInstances.state, ["approved", "paid"])));
    for (const { r: q, w } of reqs) {
      const when = q.dateFrom ?? q.createdAt.toISOString().slice(0, 10);
      if (when < from || when > to) continue;
      const p = people.find(x => x.id === q.personId)!;
      if (q.kind === "overtime") add(p, "Overtime", q.title, `${q.hours} hours`);
      else add(p, "Reimbursement", `${q.title}${q.matterRef ? ` (${q.matterRef})` : ""}${w.state === "paid" ? " — already paid" : ""}`, formatRand(toCents(q.amount) ?? 0));
    }
    // U4: approved payroll inputs effective in the period.
    const inputs = await tx.select({ i: schema.payrollInputs, w: schema.workflowInstances }).from(schema.payrollInputs)
      .innerJoin(schema.workflowInstances, eq(schema.workflowInstances.id, schema.payrollInputs.workflowInstanceId))
      .where(and(eq(schema.workflowInstances.state, "approved"), gte(schema.payrollInputs.effectiveDate, from), lte(schema.payrollInputs.effectiveDate, to)));
    for (const { i } of inputs) {
      const p = people.find(x => x.id === i.personId)!;
      add(p, PAYROLL_INPUT_LABEL[i.kind], `${i.reference ?? PAYROLL_INPUT_LABEL[i.kind]}${i.recurring ? " — recurring from" : " — once-off,"} ${longDate(i.effectiveDate)}`, formatRand(toCents(i.amount) ?? 0));
    }
    await audit(tx, ctx.actor, "export.payroll_changes", "export", null, { from, to, lines: lines.length });
    void names;
    const csv = ["employee_no,name,change,detail,quantity", ...lines.map(l => [l.employeeNo, l.name, l.change, l.detail, l.quantity].map(csvCell).join(","))].join("\n") + "\n";
    return { lines, csv, fileName: `payroll-changes-${from}-to-${to}.csv` };
  });
}

// =====================================================================================================================
// Reminders on Home (M4) — one engine shared by credentials, probation, policies, reviews, assets, handovers, requests.
// =====================================================================================================================

export async function reminders(tx: Tx, ctx: Ctx) {
  const today = todayIn(ctx.firm.timezone);
  const out: { text: string; page: string; level: "info" | "warn" | "alert" }[] = [];
  const names = await nameMap(tx);
  const creds = await tx.select().from(schema.credentials).where(sql`${schema.credentials.expiresOn} is not null`);
  const others = new Map<string, { kind: string; date: string; left: number; people: string[] }>();
  for (const c of creds) {
    const left = diffDays(today, c.expiresOn!);
    const mine = c.personId === ctx.person.id;
    if (left > 90 || (!mine && !isAdmin(ctx))) continue;
    if (mine) { out.push({ text: `Your ${CREDENTIAL_LABEL[c.kind]} ${left < 0 ? `lapsed on ${longDate(c.expiresOn)}` : `expires in ${left} days`}`, page: "My profile", level: left < 0 ? "alert" : left <= 30 ? "warn" : "info" }); continue; }
    // HR: one line per credential type and date (e.g. every Fidelity Fund certificate ends on 31 December).
    const key = `${c.kind}|${c.expiresOn}`;
    const g = others.get(key) ?? { kind: c.kind, date: c.expiresOn!, left, people: [] };
    g.people.push(names.get(c.personId) ?? ""); others.set(key, g);
  }
  for (const g of others.values()) {
    const who = g.people.length === 1 ? `${g.people[0]}’s` : `${g.people.length} people’s`;
    out.push({ text: `${who} ${CREDENTIAL_LABEL[g.kind]}${g.people.length > 1 ? "s" : ""} ${g.left < 0 ? `lapsed on ${longDate(g.date)}` : `expire${g.people.length > 1 ? "" : "s"} in ${g.left} days`}`,
      page: "Credentials", level: g.left < 0 ? "alert" : g.left <= 30 ? "warn" : "info" });
  }
  out.sort((a, b) => ["alert", "warn", "info"].indexOf(a.level) - ["alert", "warn", "info"].indexOf(b.level));
  for (const r of await listReviews(tx, ctx)) {
    if (r.actions.length && !["locked", "confirmed", "terminated"].includes(r.state))
      out.push({ text: r.kind === "probation" ? `Probation decision for ${r.name} due ${longDate(r.due)}` : `${r.period}: ${r.state === "self_assessment" ? "your self-assessment" : r.state === "manager_review" ? `feedback for ${r.name}` : "acknowledge your review"}`,
        page: "Performance", level: r.due < today ? "alert" : diffDays(today, r.due) <= 14 ? "warn" : "info" });
  }
  if (isAdmin(ctx)) {
    // U5: says only that a review is due; the case itself stays behind the officer check.
    const due = await tx.select({ id: schema.hrCases.id }).from(schema.hrCases).where(and(sql`${ctx.person.id}::uuid = any(${schema.hrCases.officerIds})`,
      eq(schema.hrCases.status, "open"), lte(schema.hrCases.nextReviewDate, today)));
    if (due.length) out.push({ text: `${due.length} HR case review${due.length > 1 ? "s are" : " is"} due`, page: "HR cases", level: "warn" });
  }
  for (const a of await listAgreements(tx, ctx, ctx.person.id)) if (!a.acknowledgedAt)
    out.push({ text: `Read and acknowledge: ${a.title}${a.dueDate ? ` by ${longDate(a.dueDate)}` : ""}`, page: "My profile", level: a.dueDate && a.dueDate < today ? "alert" : "warn" });
  for (const pi of await listPayrollInputs(tx, ctx)) if (pi.actions.includes("approve"))
    out.push({ text: `Payroll input for ${pi.name} is waiting for your approval`, page: "Requests", level: "info" });
  const library = await listPolicies(tx, ctx);
  if (isAdmin(ctx) && !library.some(p => p.notice === "bcea_rights")) out.push({ text: "Publish the summary of employee rights (BCEA section 30) in the policy library", page: "Policies", level: "warn" });
  for (const p of library) if (!p.acknowledgedAt && !p.notice) out.push({ text: `Read and acknowledge: ${p.title} (v${p.version})`, page: "Policies", level: "warn" });
  for (const a of (await assetRegister(tx, ctx)).mine) if (!a.receipt) out.push({ text: `Confirm you received ${a.tag} — ${a.description}`, page: "My profile", level: "info" });
  for (const o of await listOffboardings(tx, ctx)) for (const h of o.handovers) if (h.toPersonId === ctx.person.id && !h.accepted)
    out.push({ text: `Accept handover of ${h.matterRef} from ${o.name}`, page: "Offboarding", level: "warn" });
  for (const q of await listRequests(tx, ctx)) {
    if (q.owner === ctx.person.id) { if (q.actions.includes("complete")) out.push({ text: `Upload proof of completion for ${q.title}`, page: "Requests", level: "info" }); }
    else if (q.actions.some(a => ["approve", "approve_manager", "start", "complete"].includes(a))) out.push({ text: `${q.kindLabel} from ${q.name} is waiting for you`, page: "Requests", level: "info" });
  }
  return out;
}

/**
 * Which reminder a credential is due: 90, 60, 30 or 7 days before expiry, then 0 once it has lapsed; null while more than
 * 90 days remain. Each step is sent once (the dedupe key carries it), so a job that misses days catches up on the next run.
 */
export function credentialReminderStep(daysLeft: number): number | null {
  if (daysLeft < 0) return 0;
  return [7, 30, 60, 90].find(s => daysLeft <= s) ?? null;
}

/** Daily job: credential expiry emails at 90/60/30/7 days to the person and HR (F2), idempotent by dedupe key. */
export async function credentialReminders(firmId: string, today: string) {
  return withFirm(firmId, async tx => {
    const admins = await tx.select().from(schema.people).where(and(eq(schema.people.role, "admin"), eq(schema.people.status, "active"), isNull(schema.people.deactivatedAt)));
    const names = await nameMap(tx);
    let sent = 0;
    for (const c of await tx.select().from(schema.credentials).where(sql`${schema.credentials.expiresOn} is not null`)) {
      const left = diffDays(today, c.expiresOn!);
      const step = credentialReminderStep(left);
      if (step == null) continue;
      for (const to of [c.personId, ...admins.map(a => a.id)]) {
        await enqueue(tx, { firmId, recipientId: to, templateKey: "credential.expiring", dedupeKey: `cred:${c.id}:${step}:${to}`,
          payload: { person: names.get(c.personId), what: CREDENTIAL_LABEL[c.kind], when: longDate(c.expiresOn), lapsed: left < 0 } });
        sent++;
      }
    }
    return { queued: sent };
  });
}


// =====================================================================================================================
// Build-pack additions (scope register section 10)
// =====================================================================================================================

// ---- U3: close an approved training request with proof of completion; creates the course record HR verifies.
export async function completeTraining(ctx: Ctx, requestId: string, raw: unknown) {
  const r = z.object({ documentId: z.string().uuid(), completedOn: ISO, hours: z.coerce.number().min(0).max(500).optional(), provider: opt(z.string().trim().max(80)) }).safeParse(raw);
  if (!r.success) throw new UserError("Upload the certificate and give the completion date.");
  await withFirm(ctx.firm.id, async tx => {
    const [req] = await tx.select().from(schema.hrRequests).where(eq(schema.hrRequests.id, requestId));
    if (!req || req.personId !== ctx.person.id || req.kind !== "training") throw new UserError("Request not found.", 404);
    const [doc] = await tx.select().from(schema.documents).where(eq(schema.documents.id, r.data.documentId));
    if (!doc || doc.personId !== ctx.person.id) throw new UserError("Certificate not found.", 404);
    const inst = await getInstance(tx, "hr_request", req.id);
    if (!inst) throw new UserError("Request not found.", 404);
    await transition(tx, { instance: inst, action: "complete", actor: ctx.actor, actorRole: ctx.person.role, ownerId: req.personId, comment: null });
    const details = req.details as Record<string, string>;
    const [cred] = await tx.insert(schema.credentials).values({ firmId: ctx.firm.id, personId: req.personId, kind: "course", title: req.title,
      issuedOn: r.data.completedOn, hours: r.data.hours ?? null, provider: r.data.provider ?? details.provider ?? null, documentId: doc.id,
      details: { trainingRequestId: req.id }, createdBy: ctx.person.id }).returning();
    await tx.update(schema.hrRequests).set({ completionDocumentId: doc.id, completedCredentialId: cred.id, updatedAt: new Date() }).where(eq(schema.hrRequests.id, req.id));
    await audit(tx, ctx.actor, "request.training_complete", "hr_request", req.id, { credentialId: cred.id });
  });
}

// ---- U4: payroll inputs. Entered by HR; approved by whoever the person entering it reports to (organogram), never by themselves.
export const PAYROLL_INPUT_LABEL: Record<string, string> = { allowance: "Allowance", deduction: "Deduction", salary_change: "Salary change", bonus: "Bonus", other: "Other payroll input" };

export async function createPayrollInput(ctx: Ctx, raw: unknown) {
  need(can(who(ctx), "payroll.changes"));
  const r = z.object({ personId: z.string().uuid(), kind: z.enum(schema.payrollInputKind.enumValues), effectiveDate: ISO, amount: z.union([z.string(), z.number()]),
    recurring: z.boolean().default(false), reference: opt(z.string().trim().max(60)), notes: opt(z.string().trim().max(500)) }).safeParse(raw);
  if (!r.success) throw new UserError("Choose the person, type, date and amount.");
  const cents = toCents(r.data.amount);
  if (!cents || cents > 1_000_000_000) throw new UserError("Enter the amount in rands and cents, for example 1500.00.");
  return withFirm(ctx.firm.id, async tx => {
    editable(await personOr404(tx, r.data.personId));
    const route = await resolveApprover(tx, "leave", ctx.person.id, todayIn(ctx.firm.timezone));
    if (!route) throw new UserError("No second approver could be found. Set who you report to on the organogram first.");
    if (route.approverId === r.data.personId) throw new UserError("The person who would approve this is the person it is for. Ask another HR administrator to enter it.");
    const [pi] = await tx.insert(schema.payrollInputs).values({ firmId: ctx.firm.id, personId: r.data.personId, kind: r.data.kind, effectiveDate: r.data.effectiveDate,
      amount: fromCents(cents), recurring: r.data.recurring, reference: r.data.reference ?? null, notes: r.data.notes ?? null, createdBy: ctx.person.id }).returning();
    const inst = await startWorkflow(tx, ctx.actor, "payroll_input", "payroll_input", pi.id, { assigneeId: route.approverId });
    await tx.update(schema.payrollInputs).set({ workflowInstanceId: inst.id }).where(eq(schema.payrollInputs.id, pi.id));
    await audit(tx, ctx.actor, "payroll_input.create", "payroll_input", pi.id, { personId: pi.personId, kind: pi.kind }); // no amounts in the audit trail
    await enqueue(tx, { firmId: ctx.firm.id, recipientId: route.approverId, templateKey: "request.submitted",
      payload: { requester: displayName(ctx.person), kind: "payroll input", title: PAYROLL_INPUT_LABEL[pi.kind] }, dedupeKey: `payin:${pi.id}:submitted` });
    return pi;
  });
}

export async function decidePayrollInput(ctx: Ctx, id: string, action: string, comment?: string) {
  await withFirm(ctx.firm.id, async tx => {
    const [pi] = await tx.select().from(schema.payrollInputs).where(eq(schema.payrollInputs.id, id));
    if (!pi) throw new UserError("Payroll input not found.", 404);
    const inst = await getInstance(tx, "payroll_input", pi.id);
    if (!inst) throw new UserError("Payroll input not found.", 404);
    // The owner of the workflow is the person who entered it: they can withdraw it but never approve it.
    await transition(tx, { instance: inst, action, actor: ctx.actor, actorRole: ctx.person.role, ownerId: pi.createdBy ?? "", comment: comment ?? null });
  });
}

/** Visible to HR and to the assigned approver only. */
export async function listPayrollInputs(tx: Tx, ctx: Ctx) {
  const names = await nameMap(tx);
  const rows = await tx.select({ i: schema.payrollInputs, w: schema.workflowInstances }).from(schema.payrollInputs)
    .innerJoin(schema.workflowInstances, eq(schema.workflowInstances.id, schema.payrollInputs.workflowInstanceId))
    .where(isAdmin(ctx) ? undefined : eq(schema.workflowInstances.assigneeId, ctx.person.id)).orderBy(desc(schema.payrollInputs.createdAt));
  return rows.map(({ i, w }) => ({ id: i.id, personId: i.personId, name: names.get(i.personId) ?? "", kind: i.kind, kindLabel: PAYROLL_INPUT_LABEL[i.kind], effectiveDate: i.effectiveDate,
    amount: formatRand(toCents(i.amount) ?? 0), recurring: i.recurring, reference: i.reference ?? "", notes: i.notes ?? "", state: w.state,
    enteredBy: i.createdBy ? names.get(i.createdBy) ?? "" : "", approver: w.assigneeId ? names.get(w.assigneeId) ?? "" : "",
    actions: allowedActions(w, ctx.person.id, ctx.person.role, i.createdBy ?? "") }));
}

// ---- U1: optional daily attendance record. One row per person per day; recording again corrects it.
export async function recordAttendance(ctx: Ctx, raw: unknown) {
  need(can(who(ctx), "attendance.record"));
  const r = z.object({ personId: z.string().uuid(), date: ISO, status: z.enum(schema.attendanceStatus.enumValues), note: opt(z.string().trim().max(200)) }).safeParse(raw);
  if (!r.success) throw new UserError("Choose the person, date and status.");
  if (r.data.date > todayIn(ctx.firm.timezone)) throw new UserError("Attendance can only be recorded for today or earlier.");
  await withFirm(ctx.firm.id, async tx => {
    editable(await personOr404(tx, r.data.personId));
    await tx.insert(schema.attendanceRecords).values({ firmId: ctx.firm.id, personId: r.data.personId, date: r.data.date, status: r.data.status, note: r.data.note ?? null, createdBy: ctx.person.id })
      .onConflictDoUpdate({ target: [schema.attendanceRecords.firmId, schema.attendanceRecords.personId, schema.attendanceRecords.date],
        set: { status: r.data.status, note: r.data.note ?? null, updatedAt: new Date() } });
    await audit(tx, ctx.actor, "attendance.record", "person", r.data.personId, { date: r.data.date, status: r.data.status });
  });
}

// ---- U2: issue a contract, amendment, NDA or restraint to one person for acknowledgement by a due date (evidence as in S1).
export const AGREEMENT_LABEL: Record<string, string> = { contract: "Employment contract", amendment: "Contract amendment", nda: "Confidentiality undertaking", restraint: "Restraint of trade" };

export async function issueAgreement(ctx: Ctx, raw: unknown) {
  need(can(who(ctx), "policies.manage"));
  const r = z.object({ personId: z.string().uuid(), category: z.enum(["contract", "amendment", "nda", "restraint"]), title: z.string().trim().min(3).max(120),
    body: z.string().trim().min(10).max(50_000), dueDate: opt(ISO) }).safeParse(raw);
  if (!r.success) throw new UserError("Choose the person and type, and give a title and the text.");
  return withFirm(ctx.firm.id, async tx => {
    const p = await personOr404(tx, r.data.personId);
    if (p.deactivatedAt) throw new UserError("This person has left and can no longer sign in to acknowledge a document.");
    const title = `${AGREEMENT_LABEL[r.data.category]}: ${r.data.title}`;
    const prior = await tx.select().from(schema.ackDocuments).where(and(eq(schema.ackDocuments.kind, "contract"), eq(schema.ackDocuments.personId, p.id),
      eq(schema.ackDocuments.title, title), isNull(schema.ackDocuments.supersededById)));
    const bytes = Buffer.from(r.data.body, "utf8");
    const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
    const blobPath = `${ctx.firm.id}/acks/${p.id}/${sha256}.md`;
    await putBytes(ctx.firm.id, blobPath, bytes, "text/markdown");
    const [doc] = await tx.insert(schema.ackDocuments).values({ firmId: ctx.firm.id, kind: "contract", personId: p.id, title, version: (prior[0]?.version ?? 0) + 1,
      blobPath, sha256, dueDate: r.data.dueDate ?? null, createdBy: ctx.person.id }).returning();
    for (const o of prior) await tx.update(schema.ackDocuments).set({ supersededById: doc.id, updatedAt: new Date() }).where(eq(schema.ackDocuments.id, o.id));
    await enqueue(tx, { firmId: ctx.firm.id, recipientId: p.id, templateKey: "ack.issued", payload: { title: doc.title, firm: ctx.firm.displayName }, dedupeKey: `ack:${doc.id}` });
    await audit(tx, ctx.actor, "agreement.issue", "ack_document", doc.id, { personId: p.id, category: r.data.category, version: doc.version });
    return doc;
  });
}

/** Agreements issued to one person, with their acknowledgement. Callers check who may see them (the person and HR). */
export async function listAgreements(tx: Tx, ctx: Ctx, personId: string) {
  const rows = await tx.select({ a: schema.ackDocuments, ack: schema.acknowledgements }).from(schema.ackDocuments)
    .leftJoin(schema.acknowledgements, and(eq(schema.acknowledgements.ackDocumentId, schema.ackDocuments.id), eq(schema.acknowledgements.personId, personId)))
    .where(and(eq(schema.ackDocuments.kind, "contract"), eq(schema.ackDocuments.personId, personId), isNull(schema.ackDocuments.supersededById))).orderBy(desc(schema.ackDocuments.issuedAt));
  const out = [];
  for (const { a, ack } of rows) out.push({ id: a.id, title: a.title, version: a.version, issuedAt: a.issuedAt, dueDate: a.dueDate, acknowledgedAt: ack?.acknowledgedAt ?? null,
    text: (await getBytes(ctx.firm.id, a.blobPath)).toString("utf8") });
  return out;
}
