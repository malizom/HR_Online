/**
 * Admin and reporting (doc 06 S4, S12, S14, S16; doc 05 §6; doc 07 §4; doc 08 §3).
 * Dashboard, person file, written particulars, offboarding, audit view, reports, payroll export, "download my information".
 */
import { profile, recordEmploymentChanges } from "../hr";
import { needRecentAuth } from "../identity/recent-auth";
import crypto from "node:crypto";
import { and, asc, desc, eq, gte, inArray, isNull, lte, sql } from "drizzle-orm";
import { z } from "zod";
import { schema, withFirm, type Tx } from "@/lib/db";
import { putBytes, UserError } from "@/lib/storage";
import { hashIdentifier } from "@/lib/crypto";
import { csvCell, isRealDate } from "@/lib/csv";
import type { Person } from "@/db/schema";
import { audit, logAccess } from "../audit";
import { can } from "../permissions";
import type { Ctx } from "../identity/actor";
import { displayName } from "../people";
import { enqueue, cancelQueued } from "../notifications";
import { directReportIds, resolveApprover } from "../workflow/routing";
import { ACTIVE, balancesFor, holidaysBetween, loadPolicies, todayIn } from "../leave";
import { addDays, addMonths as addMonthsIso, diffDays, longDate, resolvePolicy, workingDays } from "../leave/engine";

const who = (ctx: Ctx) => ({ id: ctx.person.id, role: ctx.person.role, isManager: ctx.isManager });
const need = (ok: boolean) => { if (!ok) throw new UserError("Not allowed.", 403); };
const ISO = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
/** Postgres array literal for uuid lists — drizzle would otherwise expand a JS array into separate parameters. */
const pgArray = (ids: string[]) => `{${ids.join(",")}}`;
const num = (r: { rows: unknown[] }) => Number((r.rows[0] as { n: number }).n ?? 0);

// ------------------------------------------------------------------ dashboards

export async function adminDashboard(tx: Tx, ctx: Ctx) {
  const today = todayIn(ctx.firm.timezone);
  const weekEnd = addDays(today, 6);
  const [headcount, awayToday, awayWeek, pending, oldest, inReview, docs, handovers, failedMail, jobs, expiring] = await Promise.all([
    tx.execute(sql`select count(*)::int n from people where status = 'active' and deactivated_at is null and employment_status in ('active','on_notice')`).then(num),
    tx.execute(sql`select count(distinct r.person_id)::int n from leave_requests r join workflow_instances w on w.id = r.workflow_instance_id where w.state in ('approved','completed') and r.start_date <= ${today} and r.end_date >= ${today}`).then(num),
    tx.execute(sql`select count(distinct r.person_id)::int n from leave_requests r join workflow_instances w on w.id = r.workflow_instance_id where w.state in ('approved','completed') and r.start_date <= ${weekEnd} and r.end_date >= ${today}`).then(num),
    tx.execute(sql`select count(*)::int n from workflow_instances where definition_key = 'leave_request' and state in ('pending_approval','awaiting_cover')`).then(num),
    tx.execute(sql`select coalesce(extract(day from now() - min(created_at)), 0)::int n from workflow_instances where definition_key = 'leave_request' and state = 'pending_approval'`).then(num),
    tx.execute(sql`select count(*)::int n from people where onboarding_status = 'in_review'`).then(num),
    tx.execute(sql`select count(*)::int n from documents d join document_categories c on c.id = d.category_id where d.status = 'pending' and c.code <> 'RECEIPT'`).then(num),
    tx.execute(sql`select count(*)::int n from coverage_requests c join leave_requests r on r.id = c.leave_request_id join workflow_instances w on w.id = r.workflow_instance_id
      where w.state = 'approved' and c.handover_confirmed_at is null and r.start_date between ${today} and ${addDays(today, 7)}`).then(num),
    tx.execute(sql`select count(*)::int n from notifications where status = 'failed' and created_at > now() - interval '7 days'`).then(num),
    tx.select({ jobKey: schema.jobRuns.jobKey, status: schema.jobRuns.status, at: schema.jobRuns.startedAt }).from(schema.jobRuns)
      .where(eq(schema.jobRuns.firmId, ctx.firm.id)).orderBy(desc(schema.jobRuns.startedAt)).limit(8),
    tx.execute(sql`select count(*)::int n from leave_ledger where entry_kind = 'carry_over_in' and cycle_start > ${addDays(today, -366)}`).then(num),
  ]);
  return { headcount, awayToday, awayWeek, pendingApprovals: pending, oldestPendingDays: oldest, onboardingInReview: inReview,
    documentsToReview: docs, handoversUnconfirmed: handovers, emailFailures: failedMail, carriedBalances: expiring,
    jobs: jobs.map(j => ({ key: j.jobKey, status: j.status, at: j.at })) };
}

/** Manager home (doc 06 S3): approvals waiting, team away this week, handovers due. */
export async function managerDashboard(tx: Tx, ctx: Ctx) {
  const today = todayIn(ctx.firm.timezone);
  const reports = await directReportIds(tx, ctx.person.id);
  const waiting = await tx.execute(sql`select count(*)::int n, coalesce(extract(day from now() - min(created_at)),0)::int d from workflow_instances
    where definition_key = 'leave_request' and state = 'pending_approval' and assignee_id = ${ctx.person.id}`);
  const row = waiting.rows[0] as { n: number; d: number };
  const away = reports.length ? await tx.execute(sql`select count(distinct r.person_id)::int n from leave_requests r join workflow_instances w on w.id = r.workflow_instance_id
    where w.state in ('approved','completed') and r.person_id = any(${pgArray(reports)}::uuid[]) and r.start_date <= ${addDays(today, 6)} and r.end_date >= ${today}`).then(num) : 0;
  return { approvalsWaiting: row.n, oldestDays: row.d, teamAwayThisWeek: away, teamSize: reports.length };
}

// ------------------------------------------------------------------ person file (S12) and organogram

export async function personFile(ctx: Ctx, personId: string) {
  return withFirm(ctx.firm.id, async tx => {
    const [p] = await tx.select().from(schema.people).where(eq(schema.people.id, personId));
    if (!p) throw new UserError("Person not found.", 404);
    need(can(who(ctx), "profile.view", { personId: p.id, managerId: p.reportsToId }));
    const isAdmin = ctx.person.role === "admin";
    const today = todayIn(ctx.firm.timezone);
    const [contacts, balances, acks, events] = await Promise.all([
      tx.select().from(schema.emergencyContacts).where(eq(schema.emergencyContacts.personId, p.id)),
      balancesFor(tx, p, today),
      tx.select({ a: schema.ackDocuments, ack: schema.acknowledgements }).from(schema.ackDocuments)
        .leftJoin(schema.acknowledgements, and(eq(schema.acknowledgements.ackDocumentId, schema.ackDocuments.id), eq(schema.acknowledgements.personId, p.id)))
        .where(eq(schema.ackDocuments.personId, p.id)),
      isAdmin ? tx.select().from(schema.auditEvents).where(eq(schema.auditEvents.subjectId, p.id)).orderBy(desc(schema.auditEvents.at)).limit(30) : Promise.resolve([]),
    ]);
    const annual = balances.find(b => b.code === "annual");
    return {
      id: p.id, name: displayName(p), email: p.workEmail, title: p.jobTitle, employeeNo: p.employeeNo, role: p.role, employmentType: p.employmentType,
      startDate: p.startDate, lastWorkingDay: p.lastWorkingDay, employmentStatus: p.employmentStatus, isFeeEarner: p.isFeeEarner, workPattern: p.workPattern,
      contacts: contacts.map(c => ({ name: c.name, relationship: c.relationship, phone: c.phone })),
      balances, acknowledgements: acks.map(x => ({ id: x.a.id, title: x.a.title, kind: x.a.kind, issuedAt: x.a.issuedAt, acknowledgedAt: x.ack?.acknowledgedAt ?? null })),
      // BCEA s40: untaken annual leave is paid out on termination (doc 04 §5).
      payoutDays: p.employmentStatus !== "active" && annual ? annual.available : null,
      audit: events.map(e => ({ at: e.at, action: e.action, actorId: e.actorId })),
    };
  });
}

export async function updatePerson(ctx: Ctx, personId: string, raw: unknown) {
  need(can(who(ctx), "people.manage"));
  const r = z.object({
    reportsToId: z.string().uuid().nullable().optional(), worksWithId: z.string().uuid().nullable().optional(), departmentId: z.string().uuid().nullable().optional(),
    role: z.enum(["admin", "manager", "staff", "viewer"]).optional(), employeeNo: z.string().trim().max(30).nullable().optional(),
    employmentType: z.enum(["permanent", "fixed_term", "candidate_attorney", "contractor", "part_time"]).optional(),
    isFeeEarner: z.boolean().optional(), workPattern: z.array(z.number().int().min(1).max(7)).min(1).max(7).nullable().optional(), startDate: ISO.optional(),
    jobTitle: z.string().trim().min(2).max(80).optional(), isAdmittedAttorney: z.boolean().optional(), effectiveDate: ISO.optional(),
  }).safeParse(raw);
  if (!r.success) throw new UserError("Check the employment details.");
  await withFirm(ctx.firm.id, async tx => {
    if (r.data.reportsToId) {
      // No reporting cycles: walk up from the new manager.
      let cur: string | null = r.data.reportsToId;
      for (let i = 0; cur && i < 50; i++) {
        if (cur === personId) throw new UserError("That would create a reporting loop in the organogram.");
        const [m] = await tx.select({ up: schema.people.reportsToId }).from(schema.people).where(eq(schema.people.id, cur));
        cur = m?.up ?? null;
      }
    }
    const { effectiveDate, ...changes } = r.data;
    const [before] = await tx.select().from(schema.people).where(eq(schema.people.id, personId));
    if (!before) throw new UserError("Person not found.", 404);
    // P4: a leaver's record is kept as it stood.
    if (before.deactivatedAt) throw new UserError("This person has left, so their record is read-only. Reactivate them first if it must be corrected.");
    if (changes.worksWithId && changes.worksWithId === personId) throw new UserError("A person cannot be paired with themselves.");
    // The firm must always have someone who can administer the portal.
    if (before.role === "admin" && changes.role && changes.role !== "admin") {
      const admins = await tx.select({ id: schema.people.id }).from(schema.people).where(and(eq(schema.people.role, "admin"), eq(schema.people.status, "active"), isNull(schema.people.deactivatedAt)));
      if (admins.length <= 1) throw new UserError("This is the only HR administrator. Make someone else an administrator first.");
    }
    await tx.update(schema.people).set({ ...changes, updatedAt: new Date() }).where(eq(schema.people.id, personId));
    // D2: every employment change becomes a dated entry on the person's history.
    await recordEmploymentChanges(tx, ctx, before, changes, effectiveDate ?? todayIn(ctx.firm.timezone));
    await audit(tx, ctx.actor, "person.update", "person", personId, r.data);
  });
}

export async function saveEmergencyContact(ctx: Ctx, raw: unknown) {
  const r = z.object({ name: z.string().trim().min(2).max(80), relationship: z.string().trim().min(2).max(40), phone: z.string().trim().min(6).max(30) }).safeParse(raw);
  if (!r.success) throw new UserError("Name, relationship and phone are required.");
  await withFirm(ctx.firm.id, async tx => {
    const [existing] = await tx.select().from(schema.emergencyContacts).where(and(eq(schema.emergencyContacts.personId, ctx.person.id), eq(schema.emergencyContacts.isPrimary, true)));
    if (existing) await tx.update(schema.emergencyContacts).set({ ...r.data, updatedAt: new Date() }).where(eq(schema.emergencyContacts.id, existing.id));
    else await tx.insert(schema.emergencyContacts).values({ firmId: ctx.firm.id, personId: ctx.person.id, ...r.data, isPrimary: true, createdBy: ctx.person.id });
    await audit(tx, ctx.actor, "person.emergency_contact", "person", ctx.person.id);
  });
}

// ------------------------------------------------------------------ written particulars (A8, BCEA s29) and acknowledgement

async function particularsText(tx: Tx, ctx: Ctx, p: Person) {
  const [dept] = p.departmentId ? await tx.select().from(schema.departments).where(eq(schema.departments.id, p.departmentId)) : [];
  const [mgr] = p.reportsToId ? await tx.select().from(schema.people).where(eq(schema.people.id, p.reportsToId)) : [];
  const { policies, assignments } = await loadPolicies(tx);
  const types = await tx.select().from(schema.leaveTypes).where(eq(schema.leaveTypes.isActive, true)).orderBy(asc(schema.leaveTypes.sort));
  const on = p.startDate ?? todayIn(ctx.firm.timezone);
  const leaveLines = types.map(t => {
    const pol = resolvePolicy(policies, assignments, { id: p.id, startDate: p.startDate, pattern: p.workPattern, employmentType: p.employmentType, departmentId: p.departmentId }, t.id, on);
    return pol ? `- ${t.label}: ${pol.entitlement} ${pol.cycleKind === "three_year" ? "days per 36-month cycle" : "working days per leave cycle"}` : `- ${t.label}: by application${t.category === "parental" ? " (per event, Van Wyk [2025] ZACC 20)" : ""}`;
  });
  const days = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
  return [
    `# Written particulars of employment`, ``,
    `Basic Conditions of Employment Act 75 of 1997, section 29.`, ``,
    `**Employer:** ${ctx.firm.legalName}`, `**Employee:** ${p.firstName} ${p.lastName}`, `**Job title:** ${p.jobTitle ?? "—"}`,
    `**Department:** ${dept?.name ?? "—"}`, `**Reports to:** ${mgr ? displayName(mgr) : "—"}`, `**Employment type:** ${p.employmentType.replace("_", " ")}`,
    `**Start date:** ${p.startDate ? longDate(p.startDate) : "to be confirmed"}`,
    `**Ordinary working days:** ${(p.workPattern?.length ? p.workPattern : [1, 2, 3, 4, 5]).map(d => days[d - 1]).join(", ")}`, ``,
    `## Leave`, ...leaveLines, ``,
    `Remuneration, deductions, notice periods and the other particulars required by section 29 are set out in your letter of appointment.`,
    `This statement is issued electronically. Your acknowledgement records that you received it; it is not a signature of agreement to new terms.`,
  ].join("\n");
}

export async function issueParticulars(ctx: Ctx, personId: string) {
  need(can(who(ctx), "people.manage"));
  return withFirm(ctx.firm.id, async tx => {
    const [p] = await tx.select().from(schema.people).where(eq(schema.people.id, personId));
    if (!p) throw new UserError("Person not found.", 404);
    const text = await particularsText(tx, ctx, p);
    const bytes = Buffer.from(text, "utf8");
    const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
    const prior = await tx.select().from(schema.ackDocuments).where(and(eq(schema.ackDocuments.personId, p.id), eq(schema.ackDocuments.kind, "written_particulars"), isNull(schema.ackDocuments.supersededById)));
    const blobPath = `${ctx.firm.id}/acks/${p.id}/${sha256}.md`;
    await putBytes(ctx.firm.id, blobPath, bytes, "text/markdown");
    const [doc] = await tx.insert(schema.ackDocuments).values({ firmId: ctx.firm.id, kind: "written_particulars", personId: p.id, title: "Written particulars of employment",
      version: prior.length + 1, blobPath, sha256, createdBy: ctx.person.id }).returning();
    for (const old of prior) await tx.update(schema.ackDocuments).set({ supersededById: doc.id, updatedAt: new Date() }).where(eq(schema.ackDocuments.id, old.id));
    await audit(tx, ctx.actor, "ack.issue", "ack_document", doc.id, { personId: p.id, kind: "written_particulars" });
    await enqueue(tx, { firmId: ctx.firm.id, recipientId: p.id, templateKey: "ack.issued", payload: { title: doc.title, firm: ctx.firm.displayName }, dedupeKey: `ack:${doc.id}` });
    return { id: doc.id, text };
  });
}

/** What the person must still acknowledge, with the text to read. */
export async function pendingAcknowledgements(tx: Tx, ctx: Ctx) {
  const docs = await tx.select({ a: schema.ackDocuments, ack: schema.acknowledgements }).from(schema.ackDocuments)
    .leftJoin(schema.acknowledgements, and(eq(schema.acknowledgements.ackDocumentId, schema.ackDocuments.id), eq(schema.acknowledgements.personId, ctx.person.id)))
    .where(and(eq(schema.ackDocuments.personId, ctx.person.id), eq(schema.ackDocuments.kind, "written_particulars"), isNull(schema.ackDocuments.supersededById)));
  const out = [];
  for (const d of docs) {
    const [p] = await tx.select().from(schema.people).where(eq(schema.people.id, ctx.person.id));
    out.push({ id: d.a.id, title: d.a.title, issuedAt: d.a.issuedAt, acknowledgedAt: d.ack?.acknowledgedAt ?? null, text: await particularsText(tx, ctx, p) });
  }
  return out;
}

export async function acknowledge(ctx: Ctx, ackDocumentId: string, meta: { ip?: string | null; userAgent?: string | null; typedName?: string }) {
  await withFirm(ctx.firm.id, async tx => {
    const [d] = await tx.select().from(schema.ackDocuments).where(eq(schema.ackDocuments.id, ackDocumentId));
    // Personal documents (particulars) belong to one person; firm-wide policies (G2/G3) have no person and are acknowledged by everyone.
    if (!d || (d.personId !== null && d.personId !== ctx.person.id) || d.supersededById) throw new UserError("Document not found.", 404);
    // Evidence (doc 02 §7): which exact bytes (hash), when, from where, how.
    await tx.insert(schema.acknowledgements).values({ firmId: ctx.firm.id, ackDocumentId: d.id, personId: ctx.person.id, documentSha256: d.sha256,
      ipHash: meta.ip ? hashIdentifier(meta.ip) : null, userAgent: meta.userAgent?.slice(0, 200) ?? null,
      method: meta.typedName ? "typed_name" : "click", typedName: meta.typedName ?? null }).onConflictDoNothing();
    await audit(tx, ctx.actor, "ack.acknowledge", "ack_document", d.id);
  });
}

// ------------------------------------------------------------------ offboarding (N4, doc 05 §6)

export async function setLastWorkingDay(ctx: Ctx, personId: string, raw: unknown) {
  need(can(who(ctx), "people.offboard"));
  const r = z.object({ lastWorkingDay: ISO }).safeParse(raw);
  if (!r.success) throw new UserError("Choose the last working day.");
  if (personId === ctx.person.id) throw new UserError("You cannot offboard yourself.");
  await withFirm(ctx.firm.id, async tx => {
    const [p] = await tx.select().from(schema.people).where(eq(schema.people.id, personId));
    if (!p) throw new UserError("Person not found.", 404);
    if (p.deactivatedAt) throw new UserError("This person has already left.");
    await tx.update(schema.people).set({ lastWorkingDay: r.data.lastWorkingDay, employmentStatus: "on_notice", updatedAt: new Date() }).where(eq(schema.people.id, personId));
    await audit(tx, ctx.actor, "person.notice", "person", personId, r.data);
  });
}

/** U7: bring a deactivated account back (a rehire, or an exit entered by mistake). Audited and shown on the employment history. */
export async function reactivatePerson(ctx: Ctx, personId: string) {
  need(can(who(ctx), "people.offboard"));
  await withFirm(ctx.firm.id, async tx => {
    const [p] = await tx.select().from(schema.people).where(eq(schema.people.id, personId));
    if (!p) throw new UserError("Person not found.", 404);
    // ADR-14: once records are purged there is nothing to reactivate; a returning employee is added as a new person.
    if (p.employmentPurgedAt || p.payrollPurgedAt) throw new UserError("This person’s records have been removed at the end of their retention period. Add them as a new staff member instead.");
    if (!p.deactivatedAt) throw new UserError("This account is already active.");
    await tx.update(schema.people).set({ deactivatedAt: null, employmentStatus: "active", lastWorkingDay: null, updatedAt: new Date() }).where(eq(schema.people.id, p.id));
    await tx.insert(schema.employmentEvents).values({ firmId: ctx.firm.id, personId: p.id, kind: "reactivation", effectiveDate: todayIn(ctx.firm.timezone),
      summary: "Account reactivated", createdBy: ctx.person.id });
    await audit(tx, ctx.actor, "person.reactivate", "person", p.id);
  });
}

/** Daily job: people whose last working day has passed are offboarded; their future leave is cancelled with reversals; approvals re-routed. */
export async function offboardDue(firmId: string, today: string) {
  return withFirm(firmId, async tx => {
    const due = await tx.select().from(schema.people).where(and(eq(schema.people.employmentStatus, "on_notice"), sql`${schema.people.lastWorkingDay} < ${today}`));
    let cancelled = 0, rerouted = 0;
    for (const p of due) {
      await tx.update(schema.people).set({ employmentStatus: "offboarded", deactivatedAt: new Date(), updatedAt: new Date() }).where(eq(schema.people.id, p.id));
      const future = await tx.select({ r: schema.leaveRequests, w: schema.workflowInstances }).from(schema.leaveRequests)
        .innerJoin(schema.workflowInstances, eq(schema.workflowInstances.id, schema.leaveRequests.workflowInstanceId))
        .where(and(eq(schema.leaveRequests.personId, p.id), inArray(schema.workflowInstances.state, ACTIVE.filter(s => s !== "completed")), gte(schema.leaveRequests.startDate, today)));
      for (const { r, w } of future) {
        await tx.update(schema.workflowInstances).set({ state: "cancelled", closedAt: new Date(), updatedAt: new Date() }).where(eq(schema.workflowInstances.id, w.id));
        await tx.insert(schema.workflowSteps).values({ firmId, instanceId: w.id, fromState: w.state, toState: "cancelled", action: "cancel", actorId: null, comment: "Employment ended" });
        if (w.state === "approved" && r.policyId && r.workingDays != null) {
          const [taken] = await tx.select().from(schema.leaveLedger).where(and(eq(schema.leaveLedger.sourceId, r.id), eq(schema.leaveLedger.entryKind, "taken")));
          if (taken) await tx.insert(schema.leaveLedger).values({ firmId, personId: p.id, leaveTypeId: r.leaveTypeId, cycleStart: taken.cycleStart, cycleEnd: taken.cycleEnd,
            entryKind: "reversal", days: Number(r.workingDays), effectiveDate: today, sourceKind: "offboarding", sourceId: r.id, reason: "Employment ended" });
        }
        await cancelQueued(tx, `leave:${r.id}:`);
        cancelled++;
      }
      // Approvals assigned to the leaver go to the requester's next approver.
      const open = await tx.select({ w: schema.workflowInstances, r: schema.leaveRequests }).from(schema.workflowInstances)
        .innerJoin(schema.leaveRequests, eq(schema.leaveRequests.id, schema.workflowInstances.subjectId))
        .where(and(eq(schema.workflowInstances.assigneeId, p.id), eq(schema.workflowInstances.state, "pending_approval")));
      for (const { w, r } of open) {
        const next = await resolveApprover(tx, "leave", r.personId, r.startDate);
        if (!next) continue;
        await tx.update(schema.workflowInstances).set({ assigneeId: next.approverId, updatedAt: new Date() }).where(eq(schema.workflowInstances.id, w.id));
        await tx.insert(schema.workflowSteps).values({ firmId, instanceId: w.id, fromState: w.state, toState: w.state, action: "reassign", actorId: null, comment: "Approver left the firm" });
        rerouted++;
      }
      await tx.insert(schema.auditEvents).values({ firmId, actorKind: "system", action: "person.offboard", subjectType: "person", subjectId: p.id });
    }
    return { offboarded: due.length, cancelled, rerouted };
  });
}

// ------------------------------------------------------------------ audit view (S16)

export async function auditView(ctx: Ctx, raw: unknown) {
  need(can(who(ctx), "audit.view"));
  const f = z.object({ personId: z.string().uuid().optional(), action: z.string().max(60).optional(), from: ISO.optional(), to: ISO.optional() }).parse(raw ?? {});
  return withFirm(ctx.firm.id, async tx => {
    const rows = await tx.select({ e: schema.auditEvents, first: schema.people.firstName, last: schema.people.lastName, pref: schema.people.preferredName })
      .from(schema.auditEvents).leftJoin(schema.people, eq(schema.people.id, schema.auditEvents.actorId))
      .where(and(
        f.personId ? sql`(${schema.auditEvents.subjectId} = ${f.personId} or ${schema.auditEvents.actorId} = ${f.personId}
          or ${schema.auditEvents.subjectId} in (select id from leave_requests where person_id = ${f.personId}))` : undefined,
        f.action ? sql`${schema.auditEvents.action} like ${f.action + "%"}` : undefined,
        f.from ? gte(schema.auditEvents.at, new Date(`${f.from}T00:00:00+02:00`)) : undefined,
        f.to ? lte(schema.auditEvents.at, new Date(`${f.to}T23:59:59+02:00`)) : undefined))
      .orderBy(desc(schema.auditEvents.at)).limit(300);
    return rows.map(({ e, first, last, pref }) => ({
      at: e.at, action: e.action, subjectType: e.subjectType, subjectId: e.subjectId,
      actor: e.actorKind === "system" ? "System" : first ? displayName({ firstName: first, lastName: last!, preferredName: pref }) : e.actorKind, diff: e.diff,
    }));
  });
}

// ------------------------------------------------------------------ reports (S14)

export async function reports(ctx: Ctx, year: number) {
  const w = who(ctx);
  need(can(w, "reports.team"));
  const firmWide = can(w, "reports.firm");
  return withFirm(ctx.firm.id, async tx => {
    const scope = firmWide ? null : await directReportIds(tx, ctx.person.id);
    const scoped = scope ? sql`and r.person_id = any(${pgArray(scope)}::uuid[])` : sql``;
    const byMonth = await tx.execute(sql`
      select t.label as type, extract(month from d.date)::int as month, sum(d.fraction)::float as days
      from leave_request_days d join leave_requests r on r.id = d.request_id join leave_types t on t.id = r.leave_type_id
      join workflow_instances w on w.id = r.workflow_instance_id
      where w.state in ('approved','completed') and extract(year from d.date) = ${year} ${scoped}
      group by 1, 2 order by 1, 2`);
    const people = await tx.select().from(schema.people).where(and(eq(schema.people.status, "active"), isNull(schema.people.deactivatedAt),
      scope ? inArray(schema.people.id, scope.length ? scope : ["00000000-0000-0000-0000-000000000000"]) : undefined));
    const today = todayIn(ctx.firm.timezone);
    const balances = [];
    for (const p of people.filter(x => x.onboardingStatus === "complete")) {
      const b = await balancesFor(tx, p, today);
      const g = (c: string) => b.find(x => x.code === c);
      balances.push({ personId: p.id, name: displayName(p), annual: g("annual")?.available ?? null, annualProjected: g("annual")?.projected ?? null,
        sick: g("sick")?.available ?? null, family: g("family")?.available ?? null });
    }
    const depts = await tx.select().from(schema.departments);
    const headcount = depts.map(d => ({ department: d.name, count: people.filter(p => p.departmentId === d.id && p.employmentStatus !== "offboarded").length })).filter(x => x.count);
    const onboarding = ["invited", "draft", "in_review", "complete"].map(s => ({ status: s, count: people.filter(p => p.onboardingStatus === s).length }));
    return { year, scope: firmWide ? "firm" : "team", byMonth: byMonth.rows, balances, headcount, onboarding };
  });
}

// ------------------------------------------------------------------ retention schedule (P4, N6)

/** The shortest period the law allows for each class of record; a firm may keep records longer, never shorter. */
const RETENTION_FLOOR: Record<string, { years: number; label: string; covers: string }> = {
  employment_record: { years: 3, label: "Employment records", covers: "Personal details, contract and onboarding documents, leave, reviews, credentials and HR cases" },
  payroll_related: { years: 5, label: "Payroll-related records", covers: "Tax and banking details, payroll inputs, overtime, expense claims and payroll exports" },
  audit: { years: 5, label: "Audit trail", covers: "The record of who did and viewed what" },
};

export async function retentionSchedule(tx: Tx) {
  const rows = await tx.select().from(schema.retentionPolicies);
  return Object.entries(RETENTION_FLOOR).map(([cls, f]) => ({ class: cls, label: f.label, covers: f.covers, minimumYears: f.years, years: rows.find(r => r.retentionClass === cls)?.years ?? f.years }));
}

export async function setRetention(ctx: Ctx, raw: unknown) {
  need(can(who(ctx), "settings.manage"));
  const r = z.object({ class: z.string(), years: z.coerce.number().int().min(0).max(50) }).safeParse(raw);
  const floor = r.success ? RETENTION_FLOOR[r.data.class] : undefined;
  if (!r.success || !floor) throw new UserError("Choose a record class and a number of years.");
  if (r.data.years < floor.years) throw new UserError(`${floor.label} must be kept for at least ${floor.years} years.`);
  await withFirm(ctx.firm.id, async tx => {
    await tx.insert(schema.retentionPolicies).values({ firmId: ctx.firm.id, retentionClass: r.data.class, years: r.data.years, basis: "after_last_entry" })
      .onConflictDoUpdate({ target: [schema.retentionPolicies.firmId, schema.retentionPolicies.retentionClass], set: { years: r.data.years } });
    await audit(tx, ctx.actor, "settings.retention", "firm", ctx.firm.id, { class: r.data.class, years: r.data.years });
  });
}

/**
 * N6: for everyone who has left, when each class of their records reaches the end of its retention period, and what
 * the portal still holds. Reading it removes nothing; the nightly retention job does the purge (ADR-14,
 * modules/retention). The period runs from the person's last working day (the last entry made about them as an employee).
 */
export async function retentionReview(ctx: Ctx) {
  need(can(who(ctx), "settings.manage"));
  return withFirm(ctx.firm.id, async tx => {
    const today = todayIn(ctx.firm.timezone);
    const schedule = await retentionSchedule(tx);
    const years = (cls: string) => schedule.find(s => s.class === cls)!.years;
    const leavers = await tx.select().from(schema.people).where(sql`${schema.people.deactivatedAt} is not null`).orderBy(asc(schema.people.lastWorkingDay));
    const docs = await tx.select({ personId: schema.documents.personId }).from(schema.documents);
    const sens = new Set((await tx.select({ personId: schema.personSensitive.personId }).from(schema.personSensitive)).map(s => s.personId));
    const openCases = new Set((await tx.select({ personId: schema.hrCases.personId }).from(schema.hrCases).where(sql`${schema.hrCases.status} <> 'closed'`)).map(c => c.personId));
    const rows = leavers.map(p => {
      const last = p.lastWorkingDay ?? p.deactivatedAt!.toISOString().slice(0, 10);
      const employmentDue = addMonthsIso(last, years("employment_record") * 12), payrollDue = addMonthsIso(last, years("payroll_related") * 12);
      return { personId: p.id, name: displayName(p), lastWorkingDay: last, employmentDue, payrollDue, documents: docs.filter(d => d.personId === p.id).length, hasSensitive: sens.has(p.id),
        employmentPurged: !!p.employmentPurgedAt, payrollPurged: !!p.payrollPurgedAt, hold: p.retentionHoldReason ?? "", openCase: openCases.has(p.id),
        employmentReached: employmentDue <= today, payrollReached: payrollDue <= today };
    });
    return { today, schedule, rows, reached: rows.filter(r => (r.employmentReached && !r.employmentPurged) || (r.payrollReached && !r.payrollPurged)).length };
  });
}

// ------------------------------------------------------------------ pre-start (A11)

/** Daily job: someone who finished onboarding before their first day becomes an active employee on that day. */
export async function activateStarters(firmId: string, today: string) {
  return withFirm(firmId, async tx => {
    const rows = await tx.update(schema.people).set({ employmentStatus: "active", updatedAt: new Date() })
      .where(and(eq(schema.people.employmentStatus, "pre_start"), eq(schema.people.onboardingStatus, "complete"), isNull(schema.people.deactivatedAt), lte(schema.people.startDate, today)))
      .returning({ id: schema.people.id });
    for (const r of rows) await audit(tx, { firmId, personId: null, kind: "system" }, "person.started", "person", r.id);
    return { started: rows.length };
  });
}

/** A11: people who have not started yet, with how far their onboarding and equipment are, so HR can prepare. */
export async function startingSoon(tx: Tx, today: string) {
  const rows = await tx.select().from(schema.people).where(and(eq(schema.people.employmentStatus, "pre_start"), eq(schema.people.status, "active"), isNull(schema.people.deactivatedAt),
    sql`${schema.people.startDate} is not null`, gte(schema.people.startDate, today))).orderBy(asc(schema.people.startDate));
  const held = await tx.select({ personId: schema.assetAssignments.personId }).from(schema.assetAssignments).where(isNull(schema.assetAssignments.returnedAt));
  return rows.map(p => ({ id: p.id, name: displayName(p), title: p.jobTitle ?? "", startDate: p.startDate!, onboarding: p.onboardingStatus, equipment: held.filter(h => h.personId === p.id).length }));
}

// ------------------------------------------------------------------ leave liability (B12) and the record of time worked (B15)

/**
 * B12: annual leave owed to each person on a date, in days. The portal reports days; the rand value is the payroll
 * system's to work out (days × daily rate), so no pay figures are held here.
 */
export async function leaveLiability(ctx: Ctx, raw: unknown) {
  need(can(who(ctx), "reports.firm"));
  const r = z.object({ asAt: ISO.refine(isRealDate) }).safeParse(raw);
  if (!r.success) throw new UserError("Choose a valid date.");
  const asAt = r.data.asAt;
  return withFirm(ctx.firm.id, async tx => {
    const depts = new Map((await tx.select().from(schema.departments)).map(d => [d.id, d.name]));
    const people = await tx.select().from(schema.people).where(and(eq(schema.people.status, "active"), eq(schema.people.onboardingStatus, "complete"))).orderBy(asc(schema.people.lastName));
    const rows: { employeeNo: string; name: string; department: string; cycleEnd: string; owed: number; overdrawn: number }[] = [];
    for (const p of people) {
      // Everyone employed on the date: not yet started and already-left people are out.
      if ((p.startDate && p.startDate > asAt) || (p.lastWorkingDay && p.lastWorkingDay < asAt)) continue;
      const annual = (await balancesFor(tx, p, asAt)).find(b => b.code === "annual");
      if (!annual) continue;
      rows.push({ employeeNo: p.employeeNo ?? "", name: displayName(p), department: depts.get(p.departmentId ?? "") ?? "", cycleEnd: annual.cycleEnd,
        owed: Math.max(0, annual.available), overdrawn: Math.max(0, -annual.available) });
    }
    const round = (n: number) => Math.round(n * 100) / 100;
    const total = round(rows.reduce((s, x) => s + x.owed, 0));
    const byDepartment = [...new Set(rows.map(x => x.department))].map(d => ({ department: d || "No department", owed: round(rows.filter(x => x.department === d).reduce((s, x) => s + x.owed, 0)) }));
    await audit(tx, ctx.actor, "export.leave_liability", "export", null, { asAt, people: rows.length });
    const csv = ["employee_no,name,department,annual_leave_days_owed,days_overdrawn,cycle_ends", ...rows.map(x => [x.employeeNo, x.name, x.department, x.owed, x.overdrawn, x.cycleEnd].map(csvCell).join(",")),
      ["", "Total", "", total, "", ""].map(csvCell).join(",")].join("\n") + "\n";
    return { asAt, rows, total, byDepartment, csv, fileName: `leave-liability-${asAt}.csv` };
  });
}

/**
 * B15: a record of time worked for each person and day (BCEA s31), derived from what the portal already knows — the
 * person's working days, public holidays, approved leave, recorded attendance and approved overtime. Nobody clocks in.
 */
export async function timeRecord(ctx: Ctx, raw: unknown) {
  need(can(who(ctx), "payroll.export"));
  const r = z.object({ from: ISO.refine(isRealDate), to: ISO.refine(isRealDate) }).safeParse(raw);
  if (!r.success || r.data.to < r.data.from) throw new UserError("Choose a valid period.");
  const { from, to } = r.data;
  if (diffDays(from, to) > 92) throw new UserError("Choose a period of three months or less.");
  return withFirm(ctx.firm.id, async tx => {
    const [settings] = await tx.select().from(schema.firmSettings);
    const hoursPerDay = Number(settings?.defaultHoursPerDay ?? 8);
    const people = await tx.select().from(schema.people).where(and(eq(schema.people.status, "active"), eq(schema.people.onboardingStatus, "complete"))).orderBy(asc(schema.people.lastName));
    const hol = new Map((await holidaysBetween(tx, from, to)).map(h => [h.observedDate, h.name]));
    const leave = new Map((await tx.execute(sql`select r.person_id, d.date::text as date, d.fraction::float as fraction, t.label, t.is_paid from leave_request_days d
      join leave_requests r on r.id = d.request_id join leave_types t on t.id = r.leave_type_id join workflow_instances w on w.id = r.workflow_instance_id
      where w.state in ('approved','completed') and d.fraction > 0 and d.date between ${from} and ${to}`)).rows
      .map(x => { const l = x as { person_id: string; date: string; fraction: number; label: string; is_paid: boolean }; return [`${l.person_id}|${l.date}` as string, l] as const; }));
    const absent = new Set((await tx.select().from(schema.attendanceRecords).where(and(gte(schema.attendanceRecords.date, from), lte(schema.attendanceRecords.date, to))))
      .filter(a => a.status === "absent").map(a => `${a.personId}|${a.date}`));
    const overtime = new Map<string, number>();
    for (const { q } of await tx.select({ q: schema.hrRequests }).from(schema.hrRequests).innerJoin(schema.workflowInstances, eq(schema.workflowInstances.id, schema.hrRequests.workflowInstanceId))
      .where(and(eq(schema.hrRequests.kind, "overtime"), inArray(schema.workflowInstances.state, ["approved", "paid"]), gte(schema.hrRequests.dateFrom, from), lte(schema.hrRequests.dateFrom, to))))
      overtime.set(`${q.personId}|${q.dateFrom}`, (overtime.get(`${q.personId}|${q.dateFrom}`) ?? 0) + Number(q.hours ?? 0));
    const lines: { employeeNo: string; name: string; date: string; status: string; ordinaryHours: number; overtimeHours: number }[] = [];
    const summary: { personId: string; employeeNo: string; name: string; ordinaryHours: number; overtimeHours: number; leaveDays: number }[] = [];
    for (const p of people) {
      let worked = 0, ot = 0, leaveDays = 0;
      for (let d = from; d <= to; d = addDays(d, 1)) {
        if ((p.startDate && d < p.startDate) || (p.lastWorkingDay && d > p.lastWorkingDay)) continue;
        const key = `${p.id}|${d}`, extra = overtime.get(key) ?? 0;
        const working = (p.workPattern?.length ? p.workPattern : [1, 2, 3, 4, 5]).includes(((new Date(`${d}T00:00:00Z`).getUTCDay() + 6) % 7) + 1);
        const l = leave.get(key);
        let status = "Worked", hours = hoursPerDay;
        if (hol.has(d)) { status = `Public holiday: ${hol.get(d)}`; hours = 0; }
        else if (!working) { status = "Not a working day"; hours = 0; }
        else if (l) { status = l.fraction < 1 ? `Half day worked; ${l.label}` : l.label; hours = hoursPerDay * (1 - l.fraction); leaveDays += l.fraction; }
        else if (absent.has(key)) { status = "Absent"; hours = 0; }
        if (!working && !extra && !hol.has(d)) continue;   // weekends appear only when overtime was worked
        worked += hours; ot += extra;
        lines.push({ employeeNo: p.employeeNo ?? "", name: displayName(p), date: d, status, ordinaryHours: hours, overtimeHours: extra });
      }
      summary.push({ personId: p.id, employeeNo: p.employeeNo ?? "", name: displayName(p), ordinaryHours: worked, overtimeHours: ot, leaveDays });
    }
    await audit(tx, ctx.actor, "export.time_record", "export", null, { from, to, lines: lines.length });
    const csv = ["employee_no,name,date,status,ordinary_hours,overtime_hours", ...lines.map(l => [l.employeeNo, l.name, l.date, l.status, l.ordinaryHours, l.overtimeHours].map(csvCell).join(","))].join("\n") + "\n";
    return { from, to, hoursPerDay, summary, lines: lines.length, csv, fileName: `time-record-${from}-to-${to}.csv` };
  });
}

// ------------------------------------------------------------------ payroll leave export (doc 07 §4, ADR-12)

const LEAVE_CODE: Record<string, string> = { annual: "ANN", sick: "SICK", family: "FAM", parental: "PAR", study: "STUDY", unpaid: "UNPAID", other: "OTHER" };

export async function payrollExport(ctx: Ctx, raw: unknown) {
  need(can(who(ctx), "payroll.export"));
  const r = z.object({ from: ISO, to: ISO }).safeParse(raw);
  if (!r.success || r.data.to < r.data.from) throw new UserError("Choose a valid period.");
  const { from, to } = r.data;
  return withFirm(ctx.firm.id, async tx => {
    const approved = await tx.select({ r: schema.leaveRequests, t: schema.leaveTypes, p: schema.people, w: schema.workflowInstances }).from(schema.leaveRequests)
      .innerJoin(schema.leaveTypes, eq(schema.leaveTypes.id, schema.leaveRequests.leaveTypeId))
      .innerJoin(schema.people, eq(schema.people.id, schema.leaveRequests.personId))
      .innerJoin(schema.workflowInstances, eq(schema.workflowInstances.id, schema.leaveRequests.workflowInstanceId))
      .where(and(inArray(schema.workflowInstances.state, ["approved", "completed", "cancelled"]), lte(schema.leaveRequests.startDate, to), gte(schema.leaveRequests.endDate, from)))
      .orderBy(asc(schema.people.lastName), asc(schema.leaveRequests.startDate));
    // Cancelled rows only if they had been approved (they reverse something payroll may already have).
    const wasApproved = new Set((await tx.select({ id: schema.workflowSteps.instanceId }).from(schema.workflowSteps).where(eq(schema.workflowSteps.toState, "approved"))).map(x => x.id));
    const exportedAt = new Date().toISOString();
    const header = ["employee_no", "surname", "first_name", "leave_code", "start_date", "end_date", "days", "paid", "status", "request_no", "exported_at"];
    const lines = [header.join(",")];
    for (const x of approved) {
      if (x.w.state === "cancelled" && !wasApproved.has(x.w.id)) continue;
      const days = Number(x.r.workingDays ?? 0);
      lines.push([x.p.employeeNo ?? "", x.p.lastName, x.p.firstName, LEAVE_CODE[x.t.code] ?? "OTHER", x.r.startDate, x.r.endDate,
        (x.w.state === "cancelled" ? -days : days).toFixed(2), x.t.isPaid ? "Y" : "N", x.w.state === "cancelled" ? "CANCELLED" : "APPROVED", x.r.requestNo, exportedAt].map(csvCell).join(","));
    }
    const csv = lines.join("\n") + "\n";
    const blobPath = `${ctx.firm.id}/exports/payroll-${from}-${to}-${Date.now()}.csv`;
    await putBytes(ctx.firm.id, blobPath, Buffer.from(csv), "text/csv");
    await tx.insert(schema.exportsTable).values({ firmId: ctx.firm.id, kind: "payroll_leave", params: { from, to, rows: lines.length - 1 }, blobPath, createdBy: ctx.person.id,
      expiresAt: new Date(Date.now() + 7 * 86400000) });
    await logAccess(tx, ctx.actor, "payroll_export", null, "export");
    await audit(tx, ctx.actor, "export.payroll", "export", null, { from, to, rows: lines.length - 1 });
    return { csv, rows: lines.length - 1, fileName: `payroll-leave-${from}-to-${to}.csv` };
  });
}

// ------------------------------------------------------------------ download my information (POPIA s23, doc 08 §3)

export async function myInformation(ctx: Ctx) {
  // Identity, tax and banking numbers follow P10: in full only shortly after signing in, masked otherwise.
  const recent = (() => { try { needRecentAuth(ctx); return true; } catch { return false; } })();
  const own = await profile(ctx, ctx.person.id, { reveal: recent });
  return withFirm(ctx.firm.id, async tx => {
    const p = ctx.person, mine = <T extends { personId: unknown }>(t: T) => eq(t.personId as never, p.id);
    const [contacts, docs, requests, ledger, acks, hrReqs, creds, reviews, cases, letters, assigned, assets, attendance, events, exits, payroll, flows, people, depts, cats] = await Promise.all([
      tx.select().from(schema.emergencyContacts).where(mine(schema.emergencyContacts)),
      tx.select().from(schema.documents).where(mine(schema.documents)),
      tx.select().from(schema.leaveRequests).where(mine(schema.leaveRequests)),
      tx.select().from(schema.leaveLedger).where(mine(schema.leaveLedger)),
      tx.select().from(schema.acknowledgements).where(mine(schema.acknowledgements)),
      tx.select().from(schema.hrRequests).where(mine(schema.hrRequests)),
      tx.select().from(schema.credentials).where(mine(schema.credentials)),
      tx.select().from(schema.reviews).where(mine(schema.reviews)),
      tx.select().from(schema.hrCases).where(mine(schema.hrCases)),
      tx.select().from(schema.letters).where(mine(schema.letters)),
      tx.select().from(schema.assetAssignments).where(mine(schema.assetAssignments)),
      tx.select().from(schema.assets),
      tx.select().from(schema.attendanceRecords).where(mine(schema.attendanceRecords)),
      tx.select().from(schema.employmentEvents).where(mine(schema.employmentEvents)),
      tx.select().from(schema.offboardings).where(mine(schema.offboardings)),
      tx.select().from(schema.payrollInputs).where(mine(schema.payrollInputs)),
      tx.select({ id: schema.workflowInstances.id, state: schema.workflowInstances.state }).from(schema.workflowInstances),
      tx.select().from(schema.people),
      tx.select().from(schema.departments),
      tx.select().from(schema.documentCategories),
    ]);
    const state = (id: string | null) => flows.find(f => f.id === id)?.state ?? null;
    const who = (id: string | null) => { const x = people.find(q => q.id === id); return x ? displayName(x) : null; };
    await logAccess(tx, ctx.actor, "my_information", p.id, "export");
    await audit(tx, ctx.actor, "person.download_information", "person", p.id);
    return {
      generatedAt: new Date().toISOString(), firm: ctx.firm.legalName,
      about: "Everything the People Portal holds about you. Notes HR keeps while handling a case, and a manager's feedback before it is shared with you, are not included."
        + (recent ? "" : " Identity, tax and bank numbers are masked because you signed in more than 15 minutes ago; sign in again and download once more to see them in full."),
      person: { name: displayName(p), email: p.workEmail, phone: p.phone, title: p.jobTitle, employeeNo: p.employeeNo, department: depts.find(d => d.id === p.departmentId)?.name ?? null,
        reportsTo: who(p.reportsToId), startDate: p.startDate, lastWorkingDay: p.lastWorkingDay, employmentType: p.employmentType, role: p.role },
      identityTaxAndBanking: own.sensitive, nextOfKinAndMedicalAid: own.optional,
      emergencyContacts: contacts.map(c => ({ name: c.name, relationship: c.relationship, phone: c.phone })),
      documents: docs.map(d => ({ category: cats.find(c => c.id === d.categoryId)?.label ?? null, fileName: d.fileName, status: d.status, uploadedAt: d.createdAt, rejectionReason: d.rejectionReason })),
      leaveRequests: requests.map(r => ({ requestNo: r.requestNo, start: r.startDate, end: r.endDate, days: r.workingDays, status: state(r.workflowInstanceId), note: r.note, reason: r.reasonPrivate })),
      leaveLedger: ledger.map(l => ({ date: l.effectiveDate, kind: l.entryKind, days: l.days, reason: l.reason })),
      acknowledgements: acks.map(a => ({ at: a.acknowledgedAt, documentSha256: a.documentSha256, method: a.method })),
      requestsAndClaims: hrReqs.map(r => ({ kind: r.kind, title: r.title, from: r.dateFrom, to: r.dateTo, amount: r.amount, hours: r.hours, matterRef: r.matterRef, details: r.details,
        status: state(r.workflowInstanceId), response: r.response, paidAt: r.paidAt, submittedAt: r.createdAt })),
      credentials: creds.map(c => ({ kind: c.kind, title: c.title, reference: c.reference, issuedOn: c.issuedOn, expiresOn: c.expiresOn, hours: c.hours, provider: c.provider, verified: !!c.verifiedAt })),
      // A manager's feedback and rating are the person's to see once the manager has submitted them, as on the Performance page.
      reviews: reviews.map(r => { const st = state(r.workflowInstanceId), shared = st === "employee_ack" || st === "locked";
        return { kind: r.kind, period: r.periodLabel, dueDate: r.dueDate, status: st, reviewer: who(r.reviewerId), selfAssessment: r.selfAssessment, goals: r.goals,
          managerFeedback: shared ? r.managerFeedback : null, rating: shared ? r.rating : null, outcome: shared ? r.outcome : null }; }),
      // The case and the letters issued to the person; HR's working notes are not the person's record to download.
      hrCases: cases.map(c => ({ caseNo: c.caseNo, kind: c.kind, status: c.status, openedAt: c.createdAt })),
      letters: letters.map(l => ({ title: l.title, issuedAt: l.createdAt, text: l.body })),
      equipment: assigned.map(a => { const x = assets.find(q => q.id === a.assetId); return { tag: x?.tag ?? null, description: x?.description ?? null, assignedAt: a.assignedAt, receiptConfirmedAt: a.receiptConfirmedAt, returnedAt: a.returnedAt }; }),
      attendance: attendance.map(a => ({ date: a.date, status: a.status, note: a.note })),
      employmentHistory: events.map(e => ({ kind: e.kind, effectiveDate: e.effectiveDate, summary: e.summary })),
      leaving: exits.map(o => ({ type: o.type, noticeDate: o.noticeDate, lastWorkingDay: o.lastWorkingDay, exitInterview: o.exitInterview })),
      payrollChanges: payroll.filter(i => state(i.workflowInstanceId) === "approved").map(i => ({ kind: i.kind, effectiveDate: i.effectiveDate, amount: i.amount, recurring: i.recurring, reference: i.reference })),
    };
  });
}

