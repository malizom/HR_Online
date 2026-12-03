import { eq, sql } from "drizzle-orm";
import { schema, withFirm } from "@/lib/db";
import { createRequest, decideRequest } from "@/modules/hr";
import type { Ctx } from "@/modules/identity/actor";
import { todayIn } from "@/modules/leave";
import { addDays } from "@/modules/leave/engine";

export async function seedWorkforceDemo(firm: Ctx["firm"]) {
  if (firm.slug !== "demo") return;
  await withFirm(firm.id, async tx => {
    // Serialise concurrent demo starts. Each domain command commits its own audited change.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${firm.id + ":workforce-demo"}, 0))`);
    const people = await tx.select().from(schema.people);
    const person = people.find(p => p.workEmail === "sarah.secretary@demo.test");
    const manager = people.find(p => p.id === person?.reportsToId);
    if (!person || !manager) return;
    const actor = (p: typeof person): Ctx => ({ firm, person: p, actor: { firmId: firm.id, personId: p.id, kind: "person" }, isManager: p.role === "manager" });
    const today = todayIn(firm.timezone);
    const rows = await tx.select({ request: schema.hrRequests, state: schema.workflowInstances.state })
      .from(schema.hrRequests).innerJoin(schema.workflowInstances, eq(schema.workflowInstances.id, schema.hrRequests.workflowInstanceId))
      .where(eq(schema.hrRequests.personId, person.id));
    const cases = [
      { key: "bundle", kind: "matter_time", title: "Prepared the hearing bundle", dateFrom: today, matterRef: "DEMO/DR/001", details: { client: "Example Legal Client", billing: "Billable", minutes: "90" } },
      { key: "index", kind: "matter_time", title: "Indexed internal working papers", dateFrom: today, matterRef: "DEMO/DR/001", details: { client: "Example Legal Client", billing: "Non-billable", minutes: "30" } },
      { key: "finish", kind: "attendance_correction", title: "Correct the recorded finish time", dateFrom: today, details: { startTime: "08:00", endTime: "16:30", endDay: "Same day" } },
      { key: "hearing", kind: "shift_change", title: "Provide overnight hearing support", dateFrom: addDays(today, 7), details: { startTime: "18:00", endTime: "02:00", endDay: "Following day" } },
    ];
    for (const item of cases) {
      const match = rows.find(({ request }) => (request.details as Record<string,string>).demoScenario === item.key && request.kind === item.kind);
      if (match && (item.kind !== "matter_time" || match.state !== "pending_approval")) continue;
      const request = match?.request ?? await createRequest(actor(person), { ...item,
        details: { ...item.details, reason: item.title, demoScenario: item.key } });
      if (item.kind === "matter_time") await decideRequest(actor(manager), request.id, "approve");
    }
  });
}
