// Staff documents: upload, HR review, download (doc 02 §4). Downloads and S-class reads are access-logged.
import { cancelQueued, enqueue } from "../notifications";
import { todayIn, workingDaysAfter } from "../leave";
import { displayName } from "../people";
import { and, asc, desc, eq, isNull, ne } from "drizzle-orm";
import { schema, withFirm, type Tx } from "@/lib/db";
import { getBytes, putDocument, UserError } from "@/lib/storage";
import { audit, logAccess } from "../audit";
import type { Ctx } from "../identity/actor";

export async function listCategories(tx: Tx) {
  return tx.select().from(schema.documentCategories).orderBy(asc(schema.documentCategories.sort));
}

export async function uploadDocument(ctx: Ctx, file: File, categoryCode: string, portalUrl = "") {
  if (ctx.person.role === "viewer") throw new UserError("Calendar viewers cannot make changes.", 403);
  // Validate the category before anything is stored, so a refused upload leaves no file behind.
  await withFirm(ctx.firm.id, async tx => {
    const [cat] = await tx.select().from(schema.documentCategories).where(eq(schema.documentCategories.code, categoryCode));
    if (!cat) throw new UserError("Unknown document category.");
    if (cat.appliesWhen === "admitted" && !ctx.person.isAdmittedAttorney) throw new UserError(`${cat.label} applies to admitted attorneys only.`);
    if (!cat.acceptedMime.includes(file.type)) throw new UserError("That file type is not accepted for this document.");
  });
  const stored = await putDocument(ctx.firm.id, ctx.person.id, file);
  return withFirm(ctx.firm.id, async tx => {
    const [cat] = await tx.select().from(schema.documentCategories).where(eq(schema.documentCategories.code, categoryCode));
    if (!cat) throw new UserError("Unknown document category.");
    const [doc] = await tx.insert(schema.documents).values({
      firmId: ctx.firm.id, personId: ctx.person.id, categoryId: cat.id, fileName: file.name.slice(0, 200),
      mime: stored.mime, sizeBytes: stored.size, blobPath: stored.blobPath, sha256: stored.sha256, createdBy: ctx.person.id,
    }).returning();
    // Onboarding categories hold one current document each: a new upload replaces whatever was there, verified or not,
    // so HR always reviews the newest copy. Other categories (receipts, certificates, contracts) keep every upload;
    // there, only a rejected upload is replaced.
    const replaced = await tx.update(schema.documents).set({ status: "superseded", supersededById: doc.id, updatedAt: new Date() }).where(and(
      eq(schema.documents.personId, ctx.person.id), eq(schema.documents.categoryId, cat.id), ne(schema.documents.id, doc.id),
      cat.isRequired ? ne(schema.documents.status, "superseded") : eq(schema.documents.status, "rejected"))).returning({ id: schema.documents.id });
    for (const r of replaced) await cancelQueued(tx, `doc-review:${r.id}:`);
    // After onboarding, replacing a required document does not reopen onboarding (the person keeps their access and
    // can still request leave). Instead HR is told at once and reminded at 3 and 5 working days until they decide.
    if (cat.isRequired && ctx.person.onboardingStatus === "complete") {
      const admins = await tx.select({ id: schema.people.id }).from(schema.people)
        .where(and(eq(schema.people.role, "admin"), eq(schema.people.status, "active"), isNull(schema.people.deactivatedAt), ne(schema.people.id, ctx.person.id)));
      const today = todayIn(ctx.firm.timezone);
      const payload = { person: displayName(ctx.person), category: cat.label, file: doc.fileName, link: portalUrl };
      for (const a of admins) {
        await enqueue(tx, { firmId: ctx.firm.id, recipientId: a.id, templateKey: "document.replaced", payload, dedupeKey: `doc-replaced:${doc.id}:${a.id}` });
        for (const days of [3, 5]) await enqueue(tx, { firmId: ctx.firm.id, recipientId: a.id, templateKey: "document.review_reminder", payload: { ...payload, days },
          dedupeKey: `doc-review:${doc.id}:${days}:${a.id}`, sendAfter: await workingDaysAfter(tx, today, days) });
      }
    }
    await audit(tx, ctx.actor, "document.upload", "document", doc.id, { category: cat.code });
    return doc;
  });
}

export async function reviewDocument(ctx: Ctx, documentId: string, status: "verified" | "rejected", reason?: string) {
  if (ctx.person.role !== "admin") throw new UserError("Not allowed.", 403);
  await withFirm(ctx.firm.id, async tx => {
    const [d] = await tx.select().from(schema.documents).where(eq(schema.documents.id, documentId));
    if (!d) throw new UserError("Document not found.", 404);
    if (d.status === "superseded") throw new UserError("This document has been replaced by a newer upload.");
    if (status === "rejected" && !reason?.trim()) throw new UserError("Give a reason so the person knows what to fix.");
    await tx.update(schema.documents).set({ status, reviewedBy: ctx.person.id, reviewedAt: new Date(), rejectionReason: status === "rejected" ? (reason ?? null) : null, updatedAt: new Date() })
      .where(eq(schema.documents.id, d.id));
    await audit(tx, ctx.actor, `document.${status}`, "document", d.id);
    await cancelQueued(tx, `doc-review:${d.id}:`);
    if (status === "rejected") await enqueue(tx, { firmId: ctx.firm.id, recipientId: d.personId, templateKey: "document.rejected",
      payload: { file: d.fileName, reason }, dedupeKey: `doc-rejected:${d.id}` });
  });
}

export async function downloadDocument(ctx: Ctx, documentId: string) {
  const doc = await withFirm(ctx.firm.id, async tx => {
    const [d] = await tx.select().from(schema.documents).where(eq(schema.documents.id, documentId));
    if (!d) throw new UserError("Document not found.", 404);
    if (d.personId !== ctx.person.id && ctx.person.role !== "admin" && !(await isReceiptForApprover(tx, d.id, ctx.person.id))) throw new UserError("Not allowed.", 403);
    await logAccess(tx, ctx.actor, "document", d.id, "download");
    return d;
  });
  return { doc, bytes: await getBytes(ctx.firm.id, doc.blobPath) };
}

/** K1: the person assigned to decide an expense claim may open that claim's receipt, and nothing else of the claimant's. */
async function isReceiptForApprover(tx: Tx, documentId: string, personId: string) {
  const rows = await tx.select({ id: schema.hrRequests.id }).from(schema.hrRequests)
    .innerJoin(schema.workflowInstances, eq(schema.workflowInstances.id, schema.hrRequests.workflowInstanceId))
    .where(and(eq(schema.hrRequests.receiptDocumentId, documentId), eq(schema.workflowInstances.assigneeId, personId), ne(schema.hrRequests.personId, personId)));
  return rows.length > 0;
}

export async function listDocuments(tx: Tx, scope: { all: boolean; personId: string }) {
  const q = tx.select({ d: schema.documents, code: schema.documentCategories.code, required: schema.documentCategories.isRequired }).from(schema.documents)
    .innerJoin(schema.documentCategories, eq(schema.documentCategories.id, schema.documents.categoryId))
    .where(scope.all ? ne(schema.documents.status, "superseded") : and(eq(schema.documents.personId, scope.personId), ne(schema.documents.status, "superseded")))
    .orderBy(desc(schema.documents.createdAt));
  return q;
}

/**
 * Where a person stands on the documents every staff member must submit (CV, ID, proof of banking, qualifications, and
 * LPC registration for admitted attorneys). One current document per category; "missing" when none has been uploaded.
 */
export async function requiredDocuments(tx: Tx, person: { id: string; isAdmittedAttorney: boolean }) {
  const cats = (await listCategories(tx)).filter(c => c.isRequired && (c.appliesWhen !== "admitted" || person.isAdmittedAttorney));
  const docs = await tx.select().from(schema.documents).where(and(eq(schema.documents.personId, person.id), ne(schema.documents.status, "superseded"))).orderBy(desc(schema.documents.createdAt));
  return cats.map(c => ({ code: c.code, label: c.label, status: (docs.find(d => d.categoryId === c.id)?.status ?? "missing") as "missing" | "pending" | "verified" | "rejected" }));
}
