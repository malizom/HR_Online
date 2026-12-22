// Access matrix: every admin-only read and write is refused for staff, managers and reception; nobody reads another
// person's private data. Requires the dev server with a fresh demo seed. Usage: node tests/e2e/access-audit.mjs
import { chromium } from "playwright";
const BASE = process.env.E2E_BASE ?? "http://demo.localhost:3000";
const DIRECT = BASE.replace("demo.localhost", "localhost");
const browser = await chromium.launch();
async function session(email) {
  const ctx = await browser.newContext(); const page = await ctx.newPage();
  await page.goto(`${BASE}/signin`); await page.fill('input[name="email"]', email); await page.click('button:has-text("Sign in (dev)")');
  await page.waitForSelector("nav button", { timeout: 30000 });
  const cookie = (await ctx.cookies()).map(c => `${c.name}=${c.value}`).join("; ");
  const get = async q => { const r = await fetch(`${DIRECT}/api/hr${q}`, { headers: { cookie } }); const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = t.slice(0, 80); } return { status: r.status, body: j }; };
  const post = async body => { const r = await fetch(`${DIRECT}/api/hr`, { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json().catch(() => ({})) }; };
  return { get, post, cookie };
}
const admin = await session("tamlyn.hulley@demo.test");
const S = (await admin.get("")).body;
const id = n => S.people.find(p => p.email.startsWith(n)).id;
const sarah = id("sarah."), pieter = id("pieter."), eduan = id("eduan."), ivan = id("ivan.");
const matodzi = id("matodzi."), robyn = id("robyn.");
// A private document of Sarah's, uploaded by Sarah, that nobody else but HR may open.
const sarahSession = await session("sarah.secretary@demo.test");
const sarahDoc = await (async () => {
  const fd = new FormData(); fd.set("file", new File([Buffer.from("%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n")], "id.pdf", { type: "application/pdf" })); fd.set("category", "ID");
  return (await (await fetch(`${DIRECT}/api/hr`, { method: "POST", headers: { cookie: sarahSession.cookie }, body: fd })).json()).id;
})();
if (!sarahDoc) throw new Error("could not upload the fixture document");
await admin.post({ action: "delegate", delegatorId: matodzi, delegateId: robyn, start: "2027-08-02", end: "2027-08-06" });
const S2 = (await admin.get("")).body;
// Records that belong to, and are assigned to, people outside every tester's team (Matodzi's own leave; HR-owned items).
const othersLeave = S2.leave.find(l => l.owner === matodzi && l.state === "pending_approval");
const othersRequest = S2.requests.find(r => ![pieter, eduan].includes(r.owner) && r.state !== "completed");
const IDOR = [
  ...(othersLeave ? [{ action: "decision", id: othersLeave.id, status: "approved" }, { action: "decision", id: othersLeave.id, status: "cancelled" }, { action: "handover", id: othersLeave.id }] : []),
  ...(othersRequest ? [{ action: "request-decision", id: othersRequest.id, op: "approve" }, { action: "request-decision", id: othersRequest.id, op: "cancel" },
    { action: "request-receipt", id: othersRequest.id, documentId: sarahDoc }, { action: "training-complete", id: othersRequest.id }] : []),
  { action: "payroll-input-decision", id: S2.payrollInputs[0].id, op: "approve" },
  { action: "revoke-delegation", id: S2.delegations.find(d => d.delegatorId === matodzi).id },
  { action: "offboarding", id: S2.offboardings[0].id, op: "check", key: "letter" },
  { action: "review", id: S2.reviews.find(r => r.state !== "locked")?.id ?? S2.reviews[0].id, reviewAction: "lock" },
  { action: "credential-verify", id: "00000000-0000-4000-8000-000000000000" },
];
const D = "2027-06-07";
const ADMIN_WRITES = [
  { action: "branding", brandName: "Hacked", primaryColour: "#000000", accentColour: "#000000" },
  { action: "policy", policyId: S.settings.policies[0].id, effectiveFrom: "2027-07-01", entitlement: 99 },
  { action: "holiday", date: D, name: "Fake" },
  { action: "closure-preview", name: "X", start: D, end: D }, { action: "closure", name: "X", start: D, end: D },
  { action: "route", personId: pieter, approverId: sarah },
  { action: "person", id: pieter, changes: { role: "admin" } },
  { action: "person", id: sarah, changes: { reportsToId: pieter } },
  { action: "particulars", id: sarah }, { action: "notice", id: sarah, lastWorkingDay: D },
  { action: "import", kind: "staff", csv: "first_name,last_name,work_email\nA,B,a@b.test\n", apply: true },
  { action: "payroll", from: "2026-10-01", to: "2026-10-31" },
  { action: "leave-liability", asAt: "2026-11-03" }, { action: "time-record", from: "2026-10-01", to: "2026-10-31" },
  { action: "person", id: pieter, changes: { worksWithId: sarah } },
  { action: "add", firstName: "A", lastName: "B", email: "new@demo.test" },
  { action: "onboard", id: id("thabo.") }, { action: "document", id: sarahDoc, status: "Verified" },
  { action: "hr-contact", id: sarah, phone: "000" }, { action: "hr-sensitive", id: sarah, idNumber: "1" },
  { action: "hr-history", personId: sarah, kind: "promotion", effectiveDate: D, summary: "x" },
  { action: "credential", personId: sarah, kind: "fidelity_fund", expiresOn: D }, { action: "asset", op: "create", tag: "X1", description: "x" },
  { action: "case", op: "open", personId: sarah, kind: "grievance", summary: "x" },
  { action: "announcement", title: "x", body: "y" }, { action: "policy-publish", title: "x", body: "y" },
  { action: "letter", personId: sarah, kind: "employment_confirmation" },
  { action: "offboarding-start", personId: sarah, lastWorkingDay: D, reason: "resignation" },
  { action: "payroll-changes", from: "2026-10-01", to: "2026-10-31" },
  { action: "attendance", personId: sarah, date: "2026-11-02", status: "office" },
  { action: "agreement", personId: sarah, kind: "confidentiality", title: "x", body: "y" },
  { action: "reactivate", id: sarah }, { action: "invite-all" },
  { action: "department", name: "Shadow department" },
  { action: "retention-hold", personId: sarah, reason: "Shadow hold on records" },
  { action: "document-category", label: "Shadow document" },
  { action: "email-wording", key: "leave.cancelled", subject: "Shadow", text: "Shadow wording" },
  { action: "retention", class: "employment_record", years: 9 },
  { action: "policy-publish", title: "Fake notice", body: "Not a real notice.", notice: "bcea_rights" }, { action: "review-start", personId: sarah, period: "2026 H2", due: D },
  { action: "delegate", delegatorId: matodzi, delegateId: pieter, start: D, end: D },
  { action: "leave", type: "annual", start: D, end: D, personId: sarah },
  ...IDOR,
];
const ADMIN_READS = ["?view=retention", "?view=email-wording", `?view=person&id=${sarah}`, "?view=audit", `?view=profile&id=${sarah}&reveal=1`, "?view=credentials", "?view=cases", `?file=${sarahDoc}`];
let bad = 0;
const flag = (who, what, r) => { bad++; console.log(`✗ ${who}: ${what} -> ${r.status} ${JSON.stringify(r.body).slice(0, 160)}`); };
for (const [who, email] of [["staff", "pieter.paralegal@demo.test"], ["manager", "eduan.kapp@demo.test"], ["reception", "naledi.reception@demo.test"], ["new starter", "thabo.newstarter@demo.test"]]) {
  const s = await session(email);
  for (const q of ADMIN_READS) {
    const r = await s.get(q);
    const text = JSON.stringify(r.body);
    // The profile view answers for colleagues at directory level; what matters is that nothing private comes with it.
    const leaked = /idNumber|bank|salary|taxNumber|homeAddress|\b\d{13}\b/i.test(text) && r.status === 200;
    if (q.includes("view=profile") ? leaked || (r.status === 200 && (r.body.canSeePrivate || (r.body.documents ?? []).length)) : r.status < 400) flag(who, `GET ${q.split("&")[0]}`, r);
    if (r.status >= 500) flag(who, `GET ${q} server error`, r);
  }
  for (const w of ADMIN_WRITES) {
    const r = await s.post(w);
    if (r.status < 400 || r.status >= 500) flag(who, `POST ${w.action}${w.op ? ":" + w.op : ""}`, r);
  }
  // Reports: managers get their team only; staff and reception get nothing.
  const rep = await s.get("?view=reports");
  if (who === "manager" ? rep.body.scope !== "team" : rep.status < 400) flag(who, "GET ?view=reports", rep);
  // R4: search returns only the searcher's own documents, and reception gets people only.
  const found = (await s.post({ action: "search", q: "id.pdf" })).body;
  if ((found.documents ?? []).length) flag(who, "search returned another person's document", { status: 200, body: found.documents });
  const anyone = (await s.post({ action: "search", q: "sarah" })).body;
  if (who === "reception" && ((anyone.documents ?? []).length || (anyone.requests ?? []).length)) flag(who, "search returned documents or requests to reception", { status: 200, body: anyone });
  const st = (await s.get("")).body;
  if ((st.documents ?? []).some(d => d.owner !== S.people.find(p => p.email === email).id)) flag(who, "state lists other people's documents", { status: 200, body: "" });
  if (st.settings || st.dashboard) flag(who, "state includes HR settings/dashboard", { status: 200, body: "" });
  // The directory everyone may read holds work details only.
  const personal = (st.directory ?? []).flatMap(d => Object.keys(d)).filter(k => !["id", "name", "title", "department", "email", "reportsToId"].includes(k));
  if (personal.length) flag(who, `directory exposes ${[...new Set(personal)].join(", ")}`, { status: 200, body: "" });
  if (who === "reception" && (st.directory ?? []).length) flag(who, "reception was given the staff directory", { status: 200, body: "" });
  const others = (st.leave ?? []).filter(l => l.owner !== S.people.find(p => p.email === email).id && (l.reason || l.reasonPrivate));
  if (who !== "manager" && others.length) flag(who, "state shows other people's leave reasons", { status: 200, body: others[0] });
  console.log(`${who}: ${ADMIN_READS.length} reads, ${ADMIN_WRITES.length} writes checked; people visible ${st.people?.length ?? 0}, leave rows ${st.leave?.length ?? 0}`);
}
const anon = await fetch(`${DIRECT}/api/hr`); if (anon.status !== 401) flag("anonymous", "GET state", { status: anon.status, body: "" });
const anonPost = await fetch(`${DIRECT}/api/hr`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }); if (anonPost.status !== 401) flag("anonymous", "POST", { status: anonPost.status, body: "" });
console.log(bad ? `${bad} problem(s)` : "access matrix clean");
await browser.close(); process.exit(bad ? 1 : 0);
