import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Keyboard, RefreshCw, Search, X } from "lucide-react";
import { getGarages, getMeta, getQueue } from "@shared/api/endpoints";
import type { QueueClaim } from "@shared/api/types";
import { useAsync, useQueryParams } from "@shared/hooks";
import { Button, Logo } from "@shared/ui";
import { statusInfo } from "@shared/claim/status";
import { Queue } from "./Queue";
import { CasePane } from "./CasePane";

export type Bucket = "needs" | "waiting" | "open" | "closed" | "all";
const BUCKETS: { key: Bucket; label: string; test: (c: QueueClaim) => boolean }[] = [
  { key: "needs", label: "Needs us", test: (c) => c.attention.owner === "ops" || c.attention.owner === "settlement" },
  { key: "waiting", label: "Waiting on others", test: (c) => c.attention.owner === "customer" || c.attention.owner === "garage" },
  { key: "open", label: "All open", test: (c) => c.attention.owner !== "closed" },
  { key: "closed", label: "Closed", test: (c) => c.attention.owner === "closed" },
  { key: "all", label: "Everything", test: () => true },
];
const LEVEL_RANK = { urgent: 0, attention: 1, waiting: 2, clear: 3, closed: 4 } as const;

export function App() {
  const [p, setP] = useQueryParams(["claim", "q", "bucket", "status", "type", "sort"] as const);
  const bucket = (BUCKETS.some((b) => b.key === p.bucket) ? p.bucket : "needs") as Bucket;
  const sort = p.sort || "priority";
  const [q, setQ] = useState(p.q);
  const [debouncedQ, setDebouncedQ] = useState(p.q);
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const t = window.setTimeout(() => { setDebouncedQ(q); setP({ q }); }, 220);
    return () => window.clearTimeout(t);
  }, [q, setP]);

  const meta = useAsync(() => getMeta(), []);
  const garages = useAsync(() => getGarages(), []);
  const queue = useAsync(
    (signal) => getQueue({ q: debouncedQ, status: p.status, type: p.type, sort: sort === "priority" ? "waiting" : sort }, signal),
    [debouncedQ, p.status, p.type, sort],
    // Rows stay put while a new filter loads: no flicker, and a failed
    // refresh says so in a banner above the (clearly stale) list.
    { keepDataOnChange: true },
  );

  const all = queue.data?.claims ?? [];
  const counts = useMemo(() => Object.fromEntries(BUCKETS.map((b) => [b.key, all.filter(b.test).length])), [all]);
  const visible = useMemo(() => {
    const test = BUCKETS.find((b) => b.key === bucket)!.test;
    const list = all.filter(test);
    if (sort === "priority") {
      list.sort((a, b) => LEVEL_RANK[a.attention.level] - LEVEL_RANK[b.attention.level]
        || b.attention.waiting_hours - a.attention.waiting_hours);
    }
    return list;
  }, [all, bucket, sort]);

  const select = useCallback((id: string) => setP({ claim: id }), [setP]);
  const filtered = Boolean(p.q || p.status || p.type);
  const clearFilters = () => { setQ(""); setDebouncedQ(""); setP({ q: "", status: "", type: "" }); };

  // Global shortcuts: / search · j/k or arrows move · Esc back to queue · r refresh
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement;
      const typing = el.closest("input, textarea, select, [contenteditable]");
      if (e.key === "Escape") {
        if (typing) { (el as HTMLElement).blur(); }
        listRef.current?.focus();
        return;
      }
      if (typing || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "/") { e.preventDefault(); searchRef.current?.focus(); return; }
      if (e.key === "r") { e.preventDefault(); queue.reload(); return; }
      if (["j", "k", "ArrowDown", "ArrowUp"].includes(e.key) && !el.closest(".case")) {
        e.preventDefault();
        if (!visible.length) return;
        const i = visible.findIndex((c) => c.claim_id === p.claim);
        const step = e.key === "j" || e.key === "ArrowDown" ? 1 : -1;
        const nextI = i < 0 ? 0 : Math.min(visible.length - 1, Math.max(0, i + step));
        select(visible[nextI].claim_id);
        listRef.current?.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [visible, p.claim, select, queue]);

  return (
    <div className="ops theme-ops">
      <a className="skip-link" href="#queue">Skip to queue</a>
      <header className="cmd">
        <Logo sub="Ops · claims command" size={28} />
        <div className="cmd-search">
          <Search size={18} aria-hidden />
          <label htmlFor="ops-q" className="sr-only">Search claims</label>
          <input id="ops-q" ref={searchRef} className="input" type="search" autoComplete="off"
            placeholder="Claim, policy, holder or registration" value={q} onChange={(e) => setQ(e.target.value)} />
          <kbd aria-hidden>/</kbd>
        </div>
        <div className="cmd-filters">
          <label className="sr-only" htmlFor="ops-status">Status</label>
          <select id="ops-status" className="select" value={p.status} onChange={(e) => setP({ status: e.target.value })}>
            <option value="">Any status</option>
            {(meta.data?.statuses ?? []).map((s) => <option key={s} value={s}>{statusInfo(s).ops}</option>)}
          </select>
          <label className="sr-only" htmlFor="ops-type">Claim type</label>
          <select id="ops-type" className="select" value={p.type} onChange={(e) => setP({ type: e.target.value })}>
            <option value="">Any type</option>
            {(meta.data?.claim_types ?? ["accident", "theft", "flood", "glass"]).map((t) => <option key={t} value={t}>{t}</option>)}
          </select>
          <label className="sr-only" htmlFor="ops-sort">Sort</label>
          <select id="ops-sort" className="select" value={sort} onChange={(e) => setP({ sort: e.target.value === "priority" ? "" : e.target.value })}>
            <option value="priority">Priority, then longest waiting</option>
            <option value="waiting">Longest waiting</option>
            <option value="newest">Newest first</option>
            <option value="updated">Recently updated</option>
            <option value="oldest">Oldest first</option>
          </select>
          {filtered && <Button size="sm" variant="ghost" onClick={clearFilters} icon={<X size={16} aria-hidden />}>Clear</Button>}
          <Button size="sm" variant="ghost" onClick={queue.reload} aria-label="Refresh queue (r)"
            icon={<RefreshCw size={16} aria-hidden className={queue.status === "loading" ? "spin" : ""} />} />
          <details className="keys">
            <summary aria-label="Keyboard shortcuts"><Keyboard size={18} aria-hidden /></summary>
            <dl>
              <dt><kbd>j</kbd> <kbd>k</kbd> / <kbd>↑</kbd> <kbd>↓</kbd></dt><dd>Move through the queue</dd>
              <dt><kbd>/</kbd></dt><dd>Search</dd>
              <dt><kbd>Esc</kbd></dt><dd>Back to the queue</dd>
              <dt><kbd>r</kbd></dt><dd>Refresh</dd>
            </dl>
          </details>
        </div>
      </header>

      <nav className="buckets" aria-label="Queue views">
        {BUCKETS.map((b) => (
          <button key={b.key} type="button" aria-current={bucket === b.key ? "true" : undefined} onClick={() => setP({ bucket: b.key === "needs" ? "" : b.key })}>
            {b.label} <span className="count num">{queue.data ? counts[b.key] : "·"}</span>
          </button>
        ))}
      </nav>

      <div className="split">
        <Queue
          ref={listRef} state={queue} claims={visible} selected={p.claim} onSelect={select}
          filtered={filtered} bucket={bucket} onClearFilters={clearFilters}
          onShowAll={() => setP({ bucket: "all" })}
        />
        <CasePane
          key={p.claim || "none"} claimId={p.claim} garages={garages.data ?? []}
          onChanged={queue.reload} onClose={() => { setP({ claim: "" }); listRef.current?.focus(); }}
        />
      </div>
    </div>
  );
}
