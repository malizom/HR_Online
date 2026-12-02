// Time entries use a local work date and integer minutes so billing never rounds through the legacy decimal hours field.
export const workforceLabels = {
  matter_time: "Matter time entry",
  attendance_correction: "Attendance correction request",
  shift_change: "Shift change request",
} as const;

type Submission = {
  kind: string;
  dateFrom?: string;
  matterRef?: string;
  details: Record<string, string>;
};

export function workforceError({ kind, dateFrom, matterRef, details }: Submission, today: string): string | undefined {
  if (!Object.hasOwn(workforceLabels, kind)) return;
  if (!dateFrom || !/^\d{4}-\d{2}-\d{2}$/.test(dateFrom)) return "Choose a valid work date.";
  const instant = new Date(dateFrom + "T00:00:00Z");
  if (!Number.isFinite(instant.getTime()) || instant.toISOString().slice(0, 10) !== dateFrom) return "Choose a valid work date.";
  if (kind !== "shift_change" && dateFrom > today) return "Work already performed requires today's date or earlier.";
  if (!details.reason?.trim() || details.reason.length > 500) return "Describe the work or requested change in up to 500 characters.";
  if (kind === "matter_time") {
    if (!matterRef?.trim() || !details.client?.trim() || details.client.length > 120) return "Enter the client and matter reference.";
    if (!/^\d{1,4}$/.test(details.minutes) || Number(details.minutes) < 1 || Number(details.minutes) > 1440) return "Enter between 1 and 1,440 whole minutes.";
    if (!["Billable", "Non-billable"].includes(details.billing)) return "Select a billing classification.";
    return;
  }
  const time = /^([01]\d|2[0-3]):[0-5]\d$/;
  if (!time.test(details.startTime) || !time.test(details.endTime)) return "Enter valid start and end times.";
  if (!["Same day", "Following day"].includes(details.endDay)) return "Select the day the shift ends.";
  if (details.endDay === "Same day" && details.endTime <= details.startTime) return "End time must follow start time.";
  if (details.endDay === "Following day" && details.endTime > details.startTime) return "The interval cannot exceed 24 hours.";
}

type TimeRecord = { kind: string; state: string; dateFrom: string | null; matterRef: string; details: Record<string, string> };

export function approvedTimeByMatter(records: TimeRecord[], month: string) {
  const groups = new Map<string, { client: string; matter: string; billable: number; nonBillable: number }>();
  for (const record of records) {
    if (record.kind !== "matter_time" || record.state !== "approved" || record.dateFrom?.slice(0, 7) !== month) continue;
    const { client, minutes, billing } = record.details;
    const key = JSON.stringify([client, record.matterRef]);
    const group = groups.get(key) ?? { client, matter: record.matterRef, billable: 0, nonBillable: 0 };
    if (billing === "Billable") group.billable += Number(minutes);
    else group.nonBillable += Number(minutes);
    groups.set(key, group);
  }
  return [...groups.values()].sort((a, b) => a.client.localeCompare(b.client) || a.matter.localeCompare(b.matter));
}
