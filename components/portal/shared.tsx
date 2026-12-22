"use client";
// Shared types and helpers for the portal screens (design doc 06).
import { Fragment, useState } from "react";
import { Download } from "lucide-react";
import { csvCell } from "@/lib/csv";
import { xlsx, type Cell } from "@/lib/xlsx";

export type Role = "admin" | "manager" | "staff" | "viewer";
export type Person = {
  id: string; owner: string; name: string; email: string; role: Role; status: "Draft" | "In review" | "Complete"; admitted: boolean;
  phone?: string; title?: string; department?: string; departmentId?: string | null; start?: string; reportsToId?: string | null; worksWithId?: string | null;
  deactivated?: boolean; isManager?: boolean; directReports?: number; isFeeEarner?: boolean; employeeNo?: string; employmentStatus?: string; lastWorkingDay?: string; employmentType?: string;
};
export type Doc = { id: string; owner: string; category: string; name: string; status: string; reason?: string; replacement?: boolean };
export type CoverItem = { matterRef: string; itemType: string; due: string; location: string };
export type Leave = {
  id: string; owner: string; name: string; type: string; typeCode: string; start: string; end: string; startHalf?: string | null; endHalf?: string | null;
  days: number | null; note?: string; reason?: string; status: string; state: string; requestNo?: string; actions: string[];
  balanceAfter: number | null; clashCount: number; warnings: string[]; certificateRequired: boolean; certificateReceived: boolean; certificateDocumentId: string | null;
  cover: { name: string; personId: string; handoverConfirmed: boolean; received: boolean; items: CoverItem[] } | null;
};
export type Balance = {
  code: string; label: string; cycleStart: string; cycleEnd: string; entitlement: number; available: number; projected: number;
  taken: number; reserved: number; accrued: number; carriedIn: number; carriedExpires: string | null;
  statement: { date: string; kind: string; days: number; reason: string }[];
};
export type CalEntry = { id: string; name: string; start: string; end: string; coveredBy?: string; worksWith?: string };
export type Category = { code: string; label: string; description: string; appliesWhen: string; required: boolean };
export type Colleague = { id: string; name: string; department: string; isFeeEarner: boolean; title: string };
export type HrData = {
  me: Person; people: Person[]; colleagues: Colleague[]; documents: Doc[]; leave: Leave[]; calendar: CalEntry[]; today: string;
  departments: { id: string; name: string }[]; leaveTypes: { id: string; code: string; label: string; category: string; allowsHalfDay: boolean; requiresCover: boolean }[];
  categories: Category[]; firm: { name: string; primary: string; accent: string };
  nav: string[]; can: { onBehalf: boolean; payroll: boolean; imports: boolean };
  balances: Balance[]; holidays: { date: string; name: string }[]; closures: { name: string; start: string; end: string }[];
  acknowledgements: { id: string; title: string; issuedAt: string; acknowledgedAt: string | null; text: string }[];
  delegations: { id: string; delegatorId: string; delegateId: string; start: string; end: string }[];
  directory: { id: string; name: string; title: string; department: string; email: string; reportsToId: string | null }[];
  allDepartments: { id: string; name: string; isActive: boolean; people: number }[];
  onboardingCategories: { id: string; code: string; label: string; description: string; appliesWhen: string; isRequired: boolean; documents: number }[];
  dashboard: Record<string, any> | null; team: { approvalsWaiting: number; oldestDays: number; teamAwayThisWeek: number; teamSize: number } | null;
  demo?: boolean; settings: any; emergencyContact: { name: string; relationship: string; phone: string } | null;
  // Later releases (R2/R3)
  payrollInputs: any[]; agreements: any[]; payrollInputKinds: Record<string, string>; agreementKinds: Record<string, string>;
  requests: any[]; reviews: any[]; assets: { assets: any[]; mine: any[] }; policies: any[]; announcements: any[]; offboardings: any[];
  reminders: { text: string; page: string; level: "info" | "warn" | "alert" }[];
  requestKinds: Record<string, string>; letterTemplates: Record<string, string>; credentialKinds: Record<string, string>;
};

/** Which release each later feature belongs to (scope register). R1 is the go-live scope; the rest is shown in the demo with a label. */
export const RELEASE: Record<string, "R2" | "R3"> = {
  Requests: "R2", Policies: "R2", Performance: "R2", Credentials: "R2", Offboarding: "R2", Roster: "R2",
  Assets: "R3", "HR cases": "R3", Announcements: "R3",
};
export function Rel({ r }: { r?: string }) { return r ? <span className="rel" title={`Planned for release ${r.slice(1)} — shown in the demo`}>{r}</span> : null; }

export const get = async (q: string) => {
  const r = await fetch(`/api/hr?${q}`);
  if (r.status === 401) { window.location.assign("/signin?expired=1"); throw new Error("You have been signed out."); }
  const j = await r.json().catch(() => ({ error: "The portal could not be reached. Check your connection and try again." }));
  if (!r.ok) throw Object.assign(new Error(j.error ?? "Something went wrong. Please try again."), { code: j.code as string | undefined });
  return j;
};
export const STATE_LABEL: Record<string, string> = {
  pending_approval: "Pending", pending_manager: "With manager", pending_hr: "With HR", approved: "Approved", declined: "Declined", cancelled: "Cancelled", paid: "Paid",
  open: "Open", in_progress: "In progress", completed: "Complete", self_assessment: "Self-assessment", manager_review: "Manager review", employee_ack: "To acknowledge",
  locked: "Complete", confirmed: "Confirmed", extended: "Extended", terminated: "Ended",
};
export const ACTION_LABEL: Record<string, string> = {
  approve: "Approve", approve_manager: "Approve (manager)", decline: "Decline", cancel: "Withdraw", mark_paid: "Mark paid", start: "Start", complete: "Complete",
  submit_self: "Submit self-assessment", submit_feedback: "Submit feedback", acknowledge: "Acknowledge", confirm: "Confirm appointment", extend: "Extend probation", terminate: "End employment",
};

export type Post = (body: FormData | Record<string, unknown>, opts?: { reload?: boolean; showError?: boolean }) => Promise<any>;

const DAY = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** "Mon 14 Dec 2026" (doc 06 §5). */
export function longDate(s?: string | null) {
  if (!s) return "—";
  const d = new Date(`${s.slice(0, 10)}T00:00:00Z`);
  return `${DAY[d.getUTCDay()]} ${d.getUTCDate()} ${MON[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}
export const shortDate = (s?: string | null) => (s ? longDate(s).split(" ").slice(1).join(" ") : "—");
export const range = (a: string, b: string) => (a === b ? longDate(a) : `${longDate(a)} → ${longDate(b)}`);
export const days = (n: number | null | undefined) => (n == null ? "—" : `${Number(n).toFixed(n % 1 ? 1 : 0)} ${Number(n) === 1 ? "day" : "days"}`);
export const nameOf = (list: { id: string; name: string }[], id?: string | null) => list.find(x => x.id === id)?.name ?? "—";

export function Badge({ s }: { s: string }) {
  const green = ["Verified", "Approved", "Complete", "Acknowledged", "Handed over", "Accepted", "succeeded", "Valid", "Paid", "Confirmed", "Office", "Returned"];
  const red = ["Rejected", "Declined", "Cover declined", "failed", "Certificate needed", "Lapsed", "Ended", "Deactivated", "Overdue"];
  const amber = ["Pending", "Awaiting cover", "In review", "Handover due", "Not acknowledged", "On notice", "Expiring", "With manager", "With HR", "Self-assessment", "Manager review", "To acknowledge", "Open", "In progress", "Extended", "Away"];
  return <span className={"badge " + (green.includes(s) ? "green" : red.includes(s) ? "red" : amber.includes(s) ? "amber" : "")}>{s}</span>;
}

export function Field({ name, label, type = "text", def = "", req = false, ...rest }: { name: string; label: string; type?: string; def?: string | number; req?: boolean } & React.InputHTMLAttributes<HTMLInputElement>) {
  return <label>{label}<input name={name} type={type} defaultValue={def} required={req} {...rest} /></label>;
}

export function download(fileName: string, content: string | Uint8Array, mime = "text/csv") {
  const url = URL.createObjectURL(new Blob([content as BlobPart], { type: mime }));
  const a = document.createElement("a");
  a.href = url; a.download = fileName; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

export const KIND_LABEL: Record<string, string> = {
  opening: "Opening balance", accrual: "Earned", taken: "Taken", reversal: "Cancelled — returned", adjustment: "Adjustment",
  carry_over_in: "Carried in", carry_over_out: "Carried out", forfeiture: "Forfeited", payout: "Paid out", closure: "Firm closure",
};

/** U11: search and paging for long lists. Shows `size` rows and a "Show more" button; searching resets to the first page. */
export function usePaged<T>(rows: T[], text: (row: T) => string, size = 25) {
  const [q, setQ] = useState("");
  const [n, setN] = useState(size);
  const needle = q.trim().toLowerCase();
  const found = needle ? rows.filter(r => text(r).toLowerCase().includes(needle)) : rows;
  return {
    shown: found.slice(0, n), total: found.length,
    search: <input className="search" type="search" aria-label="Search" placeholder="Search…" value={q} onChange={e => { setQ(e.target.value); setN(size); }} />,
    more: found.length > n ? <div className="inline"><button onClick={() => setN(n + size)}>Show more</button><small>Showing {n} of {found.length}</small></div> : null,
  };
}

/**
 * Q1: every report downloads as CSV or Excel. `rows` has the header first; a function is called only when a button
 * is pressed. The CSV is escaped and guarded against formulas the same way as the server's exports.
 */
export function Export({ name, rows, sheet }: { name: string; rows: Cell[][] | (() => Cell[][]); sheet?: string }) {
  const get = () => (typeof rows === "function" ? rows() : rows);
  return (<span className="exportbtns">
    <button type="button" onClick={() => download(`${name}.csv`, get().map(r => r.map(csvCell).join(",")).join("\n") + "\n")} aria-label={`Download ${sheet ?? name} as CSV`}><Download size={14} /> CSV</button>
    <button type="button" onClick={() => download(`${name}.xlsx`, xlsx(sheet ?? name, get()), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")} aria-label={`Download ${sheet ?? name} as Excel`}><Download size={14} /> Excel</button>
  </span>);
}

/** Issued documents and letters are stored as light markdown: "# heading" lines and **bold**. Shown as text, never as HTML. */
export function Rich({ text }: { text: string }) {
  const bold = (line: string) => line.split(/(\*\*[^*]+\*\*)/).map((part, j) => part.startsWith("**") ? <b key={j}>{part.slice(2, -2)}</b> : part);
  return <>{text.split("\n").map((line, i) => {
    const h = line.match(/^#{1,3}\s+(.*)$/);
    return <Fragment key={i}>{h ? <b>{h[1]}</b> : bold(line)}<br /></Fragment>;
  })}</>;
}
