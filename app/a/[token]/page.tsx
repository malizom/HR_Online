import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { currentFirm } from "@/lib/tenancy";
import { UserError } from "@/lib/storage";
import { describeEmailAction, performEmailAction } from "@/modules/leave/email-actions";

export const dynamic = "force-dynamic";
export const metadata = { robots: { index: false, follow: false }, referrer: "no-referrer" as const };

/**
 * R2: the page an approver lands on from the Approve or Decline link in a leave email.
 * It never decides anything by being opened; the approver confirms with the button.
 */
export default async function EmailDecision({ params, searchParams }: { params: Promise<{ token: string }>; searchParams: Promise<{ done?: string; error?: string }> }) {
  const firm = await currentFirm();
  const { token } = await params;
  const { done, error } = await searchParams;
  if (!firm) return <Shell title="No workspace here"><p>This address is not connected to a People portal.</p></Shell>;
  const d = await describeEmailAction(firm, token);

  async function decide(form: FormData) {
    "use server";
    const f = await currentFirm();
    if (!f) redirect("/signin");
    const h = await headers();
    const origin = `${(h.get("x-forwarded-proto") ?? "http").split(",")[0].trim() === "https" ? "https" : "http"}://${(h.get("x-forwarded-host") || h.get("host") || "").split(",")[0].trim()}/`;
    let outcome = "";
    try { outcome = (await performEmailAction(f, token, String(form.get("comment") ?? ""), origin)).action; }
    catch (e) {
      if (!(e instanceof UserError)) throw e;
      redirect(`/a/${token}?error=${encodeURIComponent(e.message)}`);
    }
    redirect(`/a/${token}?done=${outcome}`);
  }

  if (!d.ok) return <Shell title="This link can no longer be used"><p>{d.message}</p><p><a className="button" href="/">Open the People Portal</a></p></Shell>;
  const summary = <p><b>{d.requester}</b> · {d.type} · {d.start === d.end ? d.start : `${d.start} to ${d.end}`} · {d.days} working day{d.days === 1 ? "" : "s"}</p>;
  if (done) return <Shell title={done === "approve" ? "Leave approved" : "Leave declined"}>{summary}<p>{d.requester} has been told. You can close this page.</p></Shell>;
  if (!d.waiting) return <Shell title="Nothing to decide">{summary}<p>{d.message}</p><p><a className="button" href="/">Open the People Portal</a></p></Shell>;
  const approving = d.action === "approve";
  return (
    <Shell title={approving ? "Approve this leave?" : "Decline this leave?"}>
      {summary}
      <p className="muted">You are deciding as {d.approver}.</p>
      {error && <div role="alert" className="error">{error}</div>}
      <form action={decide}>
        <label>{approving ? "Comment (optional)" : "Reason for declining"}
          <textarea name="comment" rows={3} required={!approving} maxLength={500} /></label>
        <button className="primary" type="submit">{approving ? "Approve leave" : "Decline leave"}</button>
      </form>
      <p className="muted">Changed your mind? Close this page and nothing happens. To see the full request, <a href="/">open the People Portal</a>.</p>
    </Shell>
  );
}

function Shell({ title, children }: { title: string; children: React.ReactNode }) {
  return <main className="signin"><div className="card"><h1>{title}</h1>{children}</div></main>;
}
