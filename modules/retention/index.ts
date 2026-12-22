/**
 * ADR-14: purge at the end of retention.
 *
 * The nightly job removes the records of people who have left once each class of record has been kept for its
 * period (never shorter than the legal minimum). The app role cannot DELETE; the rows are removed by the database
 * functions pp_purge_person and pp_purge_audit (migration 0013), which re-check every rule themselves. This module
 * decides who is due, warns HR 30 days ahead (nothing is removed until that notice is 30 days old), removes the
 * stored files and writes the audit entry.
 */
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { schema, withFirm, type Tx } from "@/lib/db";
import { deleteBytes, UserError } from "@/lib/storage";
import type { Ctx } from "../identity/actor";
import { audit } from "../audit";
import { enqueue } from "../notifications";
import { addDays, addMonths as addMonthsIso, longDate } from "../leave/engine";
import { retentionSchedule } from "../admin";
import { displayName } from "../people";

export const PURGE_NOTICE_DAYS = 30;
const CLASSES = [
  { cls: "employment_record", label: "employment records", purged: "employmentPurgedAt" },
  { cls: "payroll_related", label: "payroll-related records", purged: "payrollPurgedAt" },
] as const;
const SYSTEM = (firmId: string) => ({ firmId, personId: null, kind: "system" as const });

async function hrAdmins(tx: Tx) {
  return tx.select({ id: schema.people.id }).from(schema.people)
    .where(and(eq(schema.people.role, "admin"), eq(schema.people.status, "active"), isNull(schema.people.deactivatedAt)));
}

/** The database's own reason for a refusal (it names the rule, never the person); drizzle wraps it in a "Failed query" error. */
const reason = (e: unknown) => String(((e as { cause?: Error })?.cause ?? (e as Error))?.message ?? e).split("\n")[0].slice(0, 200);

/** Everyone who has left, with when each class of their records is due to be purged and what stands in the way. */
export async function purgeSchedule(tx: Tx, today: string) {
  const schedule = await retentionSchedule(tx);
  const years = (cls: string) => schedule.find(s => s.class === cls)!.years;
  const leavers = await tx.select().from(schema.people).where(sql`${schema.people.deactivatedAt} is not null`).orderBy(asc(schema.people.lastWorkingDay));
  // When HR was told about each purge. The purge waits 30 days from this, not only for the due date, so records
  // that are already past their period on arrival (an import of old leavers) are never removed without warning.
  const notices = await tx.select({ personId: schema.auditEvents.subjectId, diff: schema.auditEvents.diff, at: schema.auditEvents.at }).from(schema.auditEvents)
    .where(eq(schema.auditEvents.action, "retention.notice"));
  const noticeCutoff = Date.now() - PURGE_NOTICE_DAYS * 86_400_000;
  const openCases = new Set((await tx.select({ personId: schema.hrCases.personId }).from(schema.hrCases).where(sql`${schema.hrCases.status} <> 'closed'`)).map(c => c.personId));
  return leavers.map(p => {
    const last = p.lastWorkingDay ?? p.deactivatedAt!.toISOString().slice(0, 10);
    const blocked = p.retentionHoldReason ? "hold" as const : openCases.has(p.id) ? "open_case" as const : null;
    return {
      person: p, last, blocked,
      classes: CLASSES.map(c => {
        const due = addMonthsIso(last, years(c.cls) * 12);
        const mine = notices.filter(n => n.personId === p.id && (n.diff as { class?: string } | null)?.class === c.cls);
        return { ...c, due, purgedAt: p[c.purged], reached: due <= today, noticeDue: !p[c.purged] && !mine.length && addDays(due, -PURGE_NOTICE_DAYS) <= today,
          noticeServed: mine.some(n => n.at.getTime() <= noticeCutoff) };
      }),
    };
  });
}

/**
 * Nightly job. One transaction per person and class, so one failure does not stop the rest; a purge whose files
 * could not be removed rolls back and is tried again the next night.
 */
export async function purgeDue(firmId: string, today: string) {
  const rows = await withFirm(firmId, tx => purgeSchedule(tx, today));
  let purged = 0, noticed = 0, held = 0, failed = 0;

  for (const r of rows) for (const c of r.classes) {
    if (c.purgedAt) continue;
    if (c.noticeDue && !r.blocked) {
      const earliest = addDays(today, PURGE_NOTICE_DAYS), on = c.due > earliest ? c.due : earliest;
      await withFirm(firmId, async tx => {
        for (const a of await hrAdmins(tx)) await enqueue(tx, { firmId, recipientId: a.id, templateKey: "retention.notice",
          payload: { person: displayName(r.person), records: c.label, date: longDate(on), days: String(PURGE_NOTICE_DAYS) }, dedupeKey: `purge-notice:${r.person.id}:${c.cls}:${a.id}` });
        await audit(tx, SYSTEM(firmId), "retention.notice", "person", r.person.id, { class: c.cls, due: c.due });
      });
      noticed++;
    }
    if (!c.reached) continue;
    if (r.blocked) { held++; continue; }
    if (!c.noticeServed) continue;   // HR has not had its 30 days yet
    try {
      await withFirm(firmId, async tx => {
        const name = displayName(r.person);   // read before the row becomes a tombstone
        const res = await tx.execute(sql`select pp_purge_person(${r.person.id}::uuid, ${c.cls}) as r`);
        const out = (res.rows[0] as { r: { already: boolean; counts: Record<string, number>; blobs: string[] } }).r;
        if (out.already) return;
        for (const blob of out.blobs) await deleteBytes(firmId, blob);
        // Counts only: the audit trail must not hold what was just removed.
        await audit(tx, SYSTEM(firmId), "retention.purge", "person", r.person.id, { class: c.cls, ...out.counts, files: out.blobs.length });
        for (const a of await hrAdmins(tx)) await enqueue(tx, { firmId, recipientId: a.id, templateKey: "retention.purged",
          payload: { person: name, records: c.label }, dedupeKey: `purged:${r.person.id}:${c.cls}:${a.id}` });
      });
      purged++;
    } catch (e) {
      failed++;
      console.error(JSON.stringify({ job: "retention", status: "purge_failed", class: c.cls, error: reason(e) }));
    }
  }

  const auditCounts = await withFirm(firmId, async tx => {
    const res = await tx.execute(sql`select pp_purge_audit() as r`);
    const counts = (res.rows[0] as { r: Record<string, number> }).r;
    if (Object.values(counts).some(n => n > 0)) await audit(tx, SYSTEM(firmId), "retention.purge_audit", "firm", firmId, counts);
    return counts;
  });
  if (failed) throw new Error(`${failed} purge(s) failed and will be retried; ${purged} completed`);
  return { purged, noticed, held, audit: auditCounts };
}

/** HR places or lifts a hold. While a hold stands, nothing of that person's is purged, whatever the dates say. */
export async function setRetentionHold(ctx: Ctx, raw: unknown) {
  if (ctx.person.role !== "admin") throw new UserError("Not allowed.", 403);
  const r = z.object({ personId: z.string().uuid(), reason: z.string().trim().max(300).optional() }).safeParse(raw);
  if (!r.success) throw new UserError("Choose a person and give a reason of up to 300 characters.");
  const reason = r.data.reason || null;
  if (reason !== null && reason.length < 5) throw new UserError("Say why these records must be kept, for example “CCMA referral pending”.");
  await withFirm(ctx.firm.id, async tx => {
    const [p] = await tx.select().from(schema.people).where(eq(schema.people.id, r.data.personId));
    if (!p) throw new UserError("Person not found.", 404);
    if (!p.deactivatedAt) throw new UserError("A hold applies to the records of someone who has left. Nothing of a current employee’s is purged.");
    if (p.employmentPurgedAt && p.payrollPurgedAt) throw new UserError("These records have already been purged.");
    await tx.update(schema.people).set({ retentionHoldReason: reason, retentionHoldAt: reason ? new Date() : null, retentionHoldBy: reason ? ctx.person.id : null, updatedAt: new Date() })
      .where(eq(schema.people.id, p.id));
    // The reason is free text about a person, so only the fact of the hold is audited.
    await audit(tx, ctx.actor, reason ? "retention.hold" : "retention.release", "person", p.id);
  });
}
