/**
 * R2: approve or decline a leave request straight from the email.
 *
 * The email carries two links. Each holds a signed token naming one request, one approver and one action, valid for
 * seven days. Opening a link only shows a confirmation page; the decision is made when the approver presses the button
 * there (mail scanners follow links, so a link must never act on its own). The decision then runs through the same
 * command as the portal's buttons, as that approver, so every rule still applies: they must still be the person the
 * request is waiting for, a medical certificate is still needed, a decline still needs a reason.
 */
import { and, eq, isNull } from "drizzle-orm";
import { schema, withFirm } from "@/lib/db";
import { signToken, verifyToken } from "@/lib/crypto";
import { UserError } from "@/lib/storage";
import type { Firm } from "@/lib/tenancy";
import { audit } from "../audit";
import type { Ctx } from "../identity/actor";
import { displayName } from "../people";
import { longDate } from "./engine";
import { decideLeave } from "./index";

const PURPOSE = "leave-decision";
const TTL_SECONDS = 7 * 24 * 3600;
type Claim = { r: string; p: string; a: "approve" | "decline" };

export function decisionLinks(firmId: string, portalUrl: string, requestId: string, approverId: string) {
  if (!portalUrl) return {};
  const link = (a: Claim["a"]) => new URL(`a/${signToken(firmId, PURPOSE, { r: requestId, p: approverId, a }, TTL_SECONDS)}`, portalUrl).toString();
  return { approveLink: link("approve"), declineLink: link("decline") };
}

const INVALID = "This link is not valid or has expired. Sign in to the People Portal to decide the request.";

async function load(firm: Firm, token: string) {
  const claim = verifyToken<Claim>(firm.id, PURPOSE, token);
  if (!claim || !["approve", "decline"].includes(claim.a)) return null;
  return withFirm(firm.id, async tx => {
    const [row] = await tx.select({ r: schema.leaveRequests, type: schema.leaveTypes, w: schema.workflowInstances }).from(schema.leaveRequests)
      .innerJoin(schema.leaveTypes, eq(schema.leaveTypes.id, schema.leaveRequests.leaveTypeId))
      .innerJoin(schema.workflowInstances, eq(schema.workflowInstances.id, schema.leaveRequests.workflowInstanceId)).where(eq(schema.leaveRequests.id, claim.r));
    const [approver] = await tx.select().from(schema.people).where(and(eq(schema.people.id, claim.p), eq(schema.people.status, "active"), isNull(schema.people.deactivatedAt)));
    if (!row || !approver) return null;
    const [owner] = await tx.select().from(schema.people).where(eq(schema.people.id, row.r.personId));
    const [report] = await tx.select({ id: schema.people.id }).from(schema.people).where(eq(schema.people.reportsToId, approver.id)).limit(1);
    return { claim, row, approver, owner, isManager: !!report || approver.role === "manager" };
  });
}

/** What the confirmation page shows. Never throws: a bad link is described, not an error page. */
export async function describeEmailAction(firm: Firm, token: string) {
  const x = await load(firm, token);
  if (!x) return { ok: false as const, message: INVALID };
  const waiting = x.row.w.state === "pending_approval" && x.row.w.assigneeId === x.approver.id;
  return {
    ok: true as const, action: x.claim.a, approver: displayName(x.approver), requester: displayName(x.owner), type: x.row.type.label,
    start: longDate(x.row.r.startDate), end: longDate(x.row.r.endDate), days: Number(x.row.r.workingDays), waiting,
    message: waiting ? "" : x.row.w.state === "pending_approval" ? "This request is now with someone else to decide." : `This request has already been ${x.row.w.state.replace(/_/g, " ")}. Nothing more is needed.`,
  };
}

/** The approver pressed the button on the confirmation page. */
export async function performEmailAction(firm: Firm, token: string, comment: string | undefined, portalUrl: string) {
  const x = await load(firm, token);
  if (!x) throw new UserError(INVALID, 403);
  const ctx: Ctx = { firm, person: x.approver, isManager: x.isManager, actor: { firmId: firm.id, personId: x.approver.id, kind: "person" } };
  await decideLeave(ctx, x.claim.r, x.claim.a, comment?.trim() || undefined, { portalUrl });
  await withFirm(firm.id, tx => audit(tx, ctx.actor, "leave.email_decision", "leave_request", x.claim.r, { action: x.claim.a }));
  return { action: x.claim.a, requester: displayName(x.owner) };
}
