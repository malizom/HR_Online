/**
 * R4: global search across people, documents and requests.
 * It finds nothing a person could not already open: each group is built from the same lists their screens use
 * (the directory, their own or — for HR — everyone's documents, the requests visible to them), then filtered by the words.
 */
import { and, asc, eq, isNull } from "drizzle-orm";
import { schema, withFirm } from "@/lib/db";
import { UserError } from "@/lib/storage";
import type { Ctx } from "../identity/actor";
import { displayName } from "../people";
import { listCategories, listDocuments } from "../documents";
import { listLeave } from "../leave";
import { longDate } from "../leave/engine";
import * as hr from "../hr";

export interface SearchHit { id: string; title: string; detail: string; page: string; personId?: string }
const LIMIT = 8;

export async function search(ctx: Ctx, rawQuery: unknown) {
  const q = String(rawQuery ?? "").trim().toLowerCase().slice(0, 80);
  if (q.length < 2) throw new UserError("Type at least two letters to search.");
  const words = q.split(/\s+/).filter(Boolean);
  const hit = (...fields: (string | null | undefined)[]) => { const text = fields.filter(Boolean).join(" ").toLowerCase(); return words.every(w => text.includes(w)); };
  const isAdmin = ctx.person.role === "admin", isViewer = ctx.person.role === "viewer";
  return withFirm(ctx.firm.id, async tx => {
    const depts = new Map((await tx.select().from(schema.departments)).map(d => [d.id, d.name]));
    const everyone = await tx.select().from(schema.people).where(and(eq(schema.people.status, "active"), isAdmin ? undefined : isNull(schema.people.deactivatedAt))).orderBy(asc(schema.people.lastName));
    const name = new Map(everyone.map(p => [p.id, displayName(p)]));

    // People: the staff directory. Only HR finds people who are still onboarding or have left, and only HR matches on employee number.
    const people: SearchHit[] = everyone
      .filter(p => isAdmin || p.onboardingStatus === "complete")
      .filter(p => hit(displayName(p), p.jobTitle, depts.get(p.departmentId ?? ""), p.workEmail, isAdmin ? p.employeeNo : ""))
      .slice(0, LIMIT).map(p => ({ id: p.id, title: displayName(p), detail: [p.jobTitle, depts.get(p.departmentId ?? ""), p.deactivatedAt ? "Left the firm" : ""].filter(Boolean).join(" · "),
        page: isAdmin ? "People" : isViewer ? "" : p.id === ctx.person.id ? "My profile" : "Directory", personId: p.id }));
    if (isViewer) return { query: q, people, documents: [] as SearchHit[], requests: [] as SearchHit[] };

    // Documents: a person's own; HR's search covers everyone's. Superseded copies are left out.
    const cats = new Map((await listCategories(tx)).map(c => [c.code, c.label]));
    const documents: SearchHit[] = (await listDocuments(tx, { all: isAdmin, personId: ctx.person.id })).filter(({ d }) => d.status !== "superseded")
      .filter(({ d, code }) => hit(d.fileName, cats.get(code), isAdmin ? name.get(d.personId) : ""))
      .slice(0, LIMIT).map(({ d, code }) => ({ id: d.id, title: d.fileName, detail: [cats.get(code) ?? code, isAdmin && d.personId !== ctx.person.id ? name.get(d.personId) : "", d.status].filter(Boolean).join(" · "),
        page: d.personId === ctx.person.id ? "My profile" : d.status === "pending" ? "Documents to review" : "People", personId: d.personId }));

    // Requests: HR and staff requests plus leave, as far as each list already shows them to this person.
    const staffRequests: SearchHit[] = (await hr.listRequests(tx, ctx)).filter(r => hit(r.title, r.kindLabel, r.name))
      .map(r => ({ id: r.id, title: r.title || r.kindLabel, detail: [r.kindLabel, r.owner !== ctx.person.id ? r.name : "", r.state.replace(/_/g, " ")].filter(Boolean).join(" · "), page: "Requests", personId: r.owner }));
    const leave: SearchHit[] = (await listLeave(tx, ctx)).filter(l => hit(l.type, l.name, l.start, l.end, "leave"))
      .map(l => ({ id: l.id, title: `${l.type}: ${l.start === l.end ? longDate(l.start) : `${longDate(l.start)} to ${longDate(l.end)}`}`, detail: [l.owner !== ctx.person.id ? l.name : "", String(l.status ?? "")].filter(Boolean).join(" · "), page: l.owner === ctx.person.id ? "My leave" : "Approvals", personId: l.owner }));
    return { query: q, people, documents, requests: [...staffRequests, ...leave].slice(0, LIMIT) };
  });
}
