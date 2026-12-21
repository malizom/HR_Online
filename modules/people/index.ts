// People and the organogram. Admin adds staff; staff edit their own details. Doc 02 §4.
import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import { z } from "zod";
import { schema, withFirm, type Tx } from "@/lib/db";
import { UserError } from "@/lib/storage";
import type { Person } from "@/db/schema";
import { audit } from "../audit";
import { enqueue } from "../notifications";
import { startWorkflow } from "../workflow/engine";
import type { Ctx } from "../identity/actor";

export const displayName = (p: Pick<Person, "firstName" | "lastName" | "preferredName">) =>
  `${p.preferredName || p.firstName} ${p.lastName}`.trim();

export function splitName(full: string) {
  const parts = full.trim().split(/\s+/);
  if (parts.length < 2) throw new UserError("Please enter a first name and a surname.");
  return { firstName: parts.slice(0, -1).join(" "), lastName: parts[parts.length - 1] };
}

const ROLES = ["admin", "manager", "staff", "viewer"] as const;

const AddStaff = z.object({
  name: z.string().trim().min(3),
  email: z.string().trim().toLowerCase().email(),
  role: z.enum(ROLES).default("staff"),
  reportsToId: z.string().uuid().optional().or(z.literal("").transform(() => undefined)),
  departmentId: z.string().uuid().optional().or(z.literal("").transform(() => undefined)),
  isFeeEarner: z.coerce.boolean().optional(),
});

export async function addStaff(ctx: Ctx, raw: unknown, portalUrl: string) {
  if (ctx.person.role !== "admin") throw new UserError("Not allowed.", 403);
  const input = AddStaff.safeParse(raw);
  if (!input.success) throw new UserError("A full name and a valid sign-in email are required.");
  const { firstName, lastName } = splitName(input.data.name);
  return withFirm(ctx.firm.id, async tx => {
    const [exists] = await tx.select({ id: schema.people.id }).from(schema.people).where(eq(schema.people.workEmail, input.data.email));
    if (exists) throw new UserError("Someone with that email already exists.");
    if (input.data.reportsToId) await assertPerson(tx, input.data.reportsToId);
    const [p] = await tx.insert(schema.people).values({
      firmId: ctx.firm.id, firstName, lastName, workEmail: input.data.email, role: input.data.role,
      reportsToId: input.data.reportsToId ?? null, departmentId: input.data.departmentId ?? null,
      isFeeEarner: !!input.data.isFeeEarner, onboardingStatus: "invited", createdBy: ctx.person.id,
    }).returning();
    await tx.insert(schema.onboardingChecklists).values({ firmId: ctx.firm.id, personId: p.id, invitedAt: new Date(), createdBy: ctx.person.id });
    await startWorkflow(tx, ctx.actor, "onboarding", "person", p.id);
    await audit(tx, ctx.actor, "person.add", "person", p.id, { role: p.role, reportsToId: p.reportsToId });
    await enqueue(tx, { firmId: ctx.firm.id, recipientId: p.id, templateKey: "onboarding.invite", channels: ["email"],
      payload: { person: firstName, firm: ctx.firm.displayName, link: portalUrl }, dedupeKey: `invite:${p.id}` });
    return p;
  });
}

const Profile = z.object({
  name: z.string().trim().min(3),
  phone: z.string().trim().max(30).optional().default(""),
  title: z.string().trim().min(2),
  department: z.string().trim().optional(),
  start: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  admitted: z.boolean().default(false),
});

/**
 * Invite everyone who was created by the staff import and has not been invited yet. The import itself sends nothing, so
 * the staff list can be loaded ahead of go-live and the invitations sent on the day. Safe to press twice.
 */
export async function sendInvitations(ctx: Ctx, portalUrl: string) {
  if (ctx.person.role !== "admin") throw new UserError("Not allowed.", 403);
  return withFirm(ctx.firm.id, async tx => {
    const waiting = await tx.select().from(schema.people).where(and(eq(schema.people.onboardingStatus, "invited"), eq(schema.people.status, "active"), isNull(schema.people.deactivatedAt)));
    const already = new Set(waiting.length ? (await tx.select({ k: schema.notifications.dedupeKey }).from(schema.notifications)
      .where(inArray(schema.notifications.dedupeKey, waiting.map(p => `invite:${p.id}:email`)))).map(r => r.k) : []);
    const todo = waiting.filter(p => !already.has(`invite:${p.id}:email`));
    for (const p of todo) await enqueue(tx, { firmId: ctx.firm.id, recipientId: p.id, templateKey: "onboarding.invite", channels: ["email"],
      payload: { person: p.firstName, firm: ctx.firm.displayName, link: portalUrl }, dedupeKey: `invite:${p.id}` });
    await audit(tx, ctx.actor, "person.invite_all", "firm", ctx.firm.id, { invited: todo.length });
    return { invited: todo.length, alreadyInvited: waiting.length - todo.length };
  });
}

export async function updateOwnProfile(ctx: Ctx, raw: unknown) {
  if (ctx.person.role === "viewer") throw new UserError("Calendar viewers cannot make changes.", 403);
  // Start date, job title and attorney status drive leave and required documents. Once the details are with HR they are
  // HR's to change; the person asks through Requests → Correct my record.
  if (["in_review", "complete"].includes(ctx.person.onboardingStatus))
    throw new UserError("Your details are with HR. To change them, ask HR under Requests (Correct my record).", 403);
  const r = Profile.safeParse(raw);
  if (!r.success) throw new UserError(r.error.issues.some(i => i.path[0] === "start") ? "Employment start date is required." : "Full name and job title are required.");
  const { firstName, lastName } = splitName(r.data.name);
  await withFirm(ctx.firm.id, async tx => {
    let departmentId = ctx.person.departmentId;
    if (r.data.department) {
      const [d] = await tx.select().from(schema.departments).where(eq(schema.departments.name, r.data.department));
      if (d) departmentId = d.id;
    }
    await tx.update(schema.people).set({
      firstName, lastName, phone: r.data.phone || null, jobTitle: r.data.title, departmentId, startDate: r.data.start,
      isAdmittedAttorney: r.data.admitted, onboardingStatus: ctx.person.onboardingStatus === "invited" ? "draft" : ctx.person.onboardingStatus,
      updatedAt: new Date(),
    }).where(eq(schema.people.id, ctx.person.id));
    await audit(tx, ctx.actor, "person.profile", "person", ctx.person.id, { jobTitle: r.data.title, departmentId, startDate: r.data.start });
  });
}

async function assertPerson(tx: Tx, id: string) {
  const [p] = await tx.select({ id: schema.people.id }).from(schema.people).where(eq(schema.people.id, id));
  if (!p) throw new UserError("The selected manager does not exist.");
}

/**
 * The staff directory everyone may read (doc 06 §2): who works here, their role, department, work email and who they
 * report to. Nothing personal: no phone numbers, start dates, employee numbers or status. People still onboarding and
 * people who have left are not listed.
 */
export async function directory(tx: Tx) {
  const depts = new Map((await tx.select().from(schema.departments)).map(d => [d.id, d.name]));
  const rows = await tx.select().from(schema.people).where(and(eq(schema.people.status, "active"), isNull(schema.people.deactivatedAt), eq(schema.people.onboardingStatus, "complete")))
    .orderBy(asc(schema.people.lastName), asc(schema.people.firstName));
  const today = new Date().toISOString().slice(0, 10);
  return rows.filter(p => p.role !== "viewer" && (!p.startDate || p.startDate <= today))
    .map(p => ({ id: p.id, name: displayName(p), title: p.jobTitle ?? "", department: depts.get(p.departmentId ?? "") ?? "", email: p.workEmail, reportsToId: p.reportsToId }));
}

/** Settings: every department, including ones no longer in use. */
export async function allDepartments(tx: Tx) {
  const rows = await tx.select().from(schema.departments).orderBy(asc(schema.departments.name));
  const people = await tx.select({ d: schema.people.departmentId }).from(schema.people).where(isNull(schema.people.deactivatedAt));
  return rows.map(d => ({ id: d.id, name: d.name, isActive: d.isActive, people: people.filter(p => p.d === d.id).length }));
}

/** Settings: add, rename, retire or bring back a department. A department with people in it cannot be retired. */
export async function saveDepartment(ctx: Ctx, raw: unknown) {
  if (ctx.person.role !== "admin") throw new UserError("Not allowed.", 403);
  const r = z.object({ id: z.string().uuid().optional(), name: z.string().trim().min(2).max(60), isActive: z.boolean().default(true) }).safeParse(raw);
  if (!r.success) throw new UserError("Give the department a name of 2 to 60 characters.");
  await withFirm(ctx.firm.id, async tx => {
    const all = await tx.select().from(schema.departments);
    if (all.some(d => d.id !== r.data.id && d.name.toLowerCase() === r.data.name.toLowerCase())) throw new UserError("There is already a department with that name.");
    if (!r.data.id) {
      const [d] = await tx.insert(schema.departments).values({ firmId: ctx.firm.id, name: r.data.name }).returning();
      await audit(tx, ctx.actor, "department.add", "department", d.id, { name: d.name });
      return;
    }
    const before = all.find(d => d.id === r.data.id);
    if (!before) throw new UserError("Department not found.", 404);
    if (!r.data.isActive) {
      const inIt = await tx.select({ id: schema.people.id }).from(schema.people).where(and(eq(schema.people.departmentId, before.id), isNull(schema.people.deactivatedAt)));
      if (inIt.length) throw new UserError(`${inIt.length} ${inIt.length === 1 ? "person is" : "people are"} still in ${before.name}. Move them to another department first.`);
    }
    await tx.update(schema.departments).set({ name: r.data.name, isActive: r.data.isActive, updatedAt: new Date() }).where(eq(schema.departments.id, before.id));
    await audit(tx, ctx.actor, "department.update", "department", before.id, { name: r.data.name, isActive: r.data.isActive });
  });
}

export async function listDepartments(tx: Tx) {
  return tx.select({ id: schema.departments.id, name: schema.departments.name }).from(schema.departments)
    .where(eq(schema.departments.isActive, true)).orderBy(asc(schema.departments.name));
}

export async function listPeople(tx: Tx, scope: { all: boolean; ids?: string[] }) {
  const rows = await tx.select({ p: schema.people, dept: schema.departments.name }).from(schema.people)
    .leftJoin(schema.departments, eq(schema.departments.id, schema.people.departmentId))
    .where(and(eq(schema.people.status, "active")))
    .orderBy(asc(schema.people.firstName), asc(schema.people.lastName));
  return scope.all ? rows : rows.filter(r => scope.ids?.includes(r.p.id));
}
