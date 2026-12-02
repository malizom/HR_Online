import test from "node:test";
import assert from "node:assert/strict";
import { workforceError, approvedTimeByMatter } from "../modules/hr/workforce.ts";

const today = "2026-12-02";
const time = { kind: "matter_time", dateFrom: today, matterRef: "LIT-01", details: { reason: "Drafting", client: "Demo client", minutes: "45", billing: "Billable" } };
const correction = { kind: "attendance_correction", dateFrom: today, details: { reason: "Missed clock-out", startTime: "23:00", endTime: "06:00", endDay: "Following day" } };
test("valid time and attendance requests", () => {
  assert.equal(workforceError(time, today), undefined);
  assert.equal(workforceError(correction, today), undefined);
  assert.equal(workforceError({ ...correction, kind: "shift_change", dateFrom: "2026-12-09" }, today), undefined);
});
test("rejects impossible dates, missing identifiers, invalid billing and invalid durations", () => {
  for (const entry of [
    { ...time, dateFrom: "2026-02-30" }, { ...time, dateFrom: "2026-12-03" }, { ...time, matterRef: "" },
    ...[{ minutes: "0" }, { minutes: "1441" }, { minutes: "2.5" }, { billing: "unknown" }, { client: "" }].map(detail => ({ ...time, details: { ...time.details, ...detail } })),
    ...[{ endDay: "Same day" }, { startTime: "25:00" }, { endTime: "23:30" }, { reason: " " }].map(detail => ({ ...correction, details: { ...correction.details, ...detail } }))
  ]) assert.ok(workforceError(entry, today));
  assert.equal(workforceError({ kind: "training", details: {} }, today), undefined);
});
test("monthly matter totals include approved records only and preserve billing classification", () => {
  const log = { ...time, state: "approved" };
  const totals = approvedTimeByMatter([log, { ...log, state: "cancelled" }, { ...log, dateFrom: "2026-11-02" },
    { ...log, kind: "overtime" }, { ...log, details: { ...log.details, billing: "Non-billable", minutes: "15" } }], "2026-12");
  assert.deepEqual(totals, [{ client: "Demo client", matter: "LIT-01", billable: 45, nonBillable: 15 }]);
});
