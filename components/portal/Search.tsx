"use client";
import { useEffect, useRef, useState } from "react";
import { Search as SearchIcon } from "lucide-react";
import type { Post } from "./shared";

type Hit = { id: string; title: string; detail: string; page: string };
type Results = { query: string; people: Hit[]; documents: Hit[]; requests: Hit[] };

/** R4: one search box for people, documents and requests. It only returns what the signed-in person may already open. */
export function GlobalSearch({ post, go }: { post: Post; go: (page: string) => void }) {
  const [q, setQ] = useState("");
  const [res, setRes] = useState<Results | null>(null);
  const [open, setOpen] = useState(false);
  const [message, setMessage] = useState("");
  const box = useRef<HTMLDivElement>(null);
  const latest = useRef("");

  useEffect(() => {
    const text = q.trim();
    latest.current = text;
    if (text.length < 2) { setRes(null); setMessage(text ? "Type at least two letters." : ""); return; }
    const t = setTimeout(async () => {
      const r = await post({ action: "search", q: text }, { reload: false });
      if (latest.current !== text) return;                      // a newer search has been typed since
      if (!r || r.error) { setRes(null); setMessage(r?.error ?? "Search is not available right now."); return; }
      setRes(r); setMessage("");
    }, 250);
    return () => clearTimeout(t);
  }, [q]);   // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const away = (e: MouseEvent) => { if (box.current && !box.current.contains(e.target as Node)) setOpen(false); };
    document.addEventListener("mousedown", away);
    return () => document.removeEventListener("mousedown", away);
  }, []);

  const groups: [string, Hit[]][] = res ? [["People", res.people], ["Documents", res.documents], ["Requests and leave", res.requests]] : [];
  const total = groups.reduce((n, [, hits]) => n + hits.length, 0);
  const pick = (h: Hit) => { if (h.page) { go(h.page); setOpen(false); } };

  return (
    <div className="gsearch" ref={box} role="search" onKeyDown={e => { if (e.key === "Escape") { setOpen(false); (e.target as HTMLElement).blur?.(); } }}>
      <SearchIcon size={15} aria-hidden="true" />
      <input type="search" aria-label="Search people, documents and requests" placeholder="Search people, documents, requests" value={q}
        onChange={e => { setQ(e.target.value); setOpen(true); }} onFocus={() => setOpen(true)} />
      {open && q.trim() && (
        <div className="gsearch-results" aria-live="polite">
          {message && <p className="muted">{message}</p>}
          {res && total === 0 && <p className="muted">Nothing found for “{res.query}”.</p>}
          {groups.filter(([, hits]) => hits.length > 0).map(([label, hits]) => (
            <div key={label}>
              <h4>{label}</h4>
              <ul>{hits.map(h => (
                <li key={label + h.id}>
                  {h.page ? <button type="button" onClick={() => pick(h)}><b>{h.title}</b><small>{h.detail}{h.detail ? " · " : ""}open {h.page}</small></button>
                    : <div className="gsearch-static"><b>{h.title}</b><small>{h.detail}</small></div>}
                </li>))}</ul>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
