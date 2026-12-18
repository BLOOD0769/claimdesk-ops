import { useEffect, useState } from "react";
import { Camera, ChevronRight, Clock, MessageSquare, RefreshCw, Wrench } from "lucide-react";
import { garagePhotoUrl, getGarageJobs, getGarages } from "@shared/api/endpoints";
import type { GarageEstimateResult, GarageJob } from "@shared/api/types";
import { useAsync, useQueryParams, useStoredState } from "@shared/hooks";
import { Button, EmptyState, ErrorState, Logo, Skeleton } from "@shared/ui";
import { CLAIM_TYPE_LABELS, hours, parseIst } from "@shared/format";
import { JobEditor } from "./JobEditor";

export function App() {
  const garages = useAsync(() => getGarages(), []);
  const [storedId, setGarageId] = useStoredState("cd.garage.id", "", "local");
  const [p, setP] = useQueryParams(["job"] as const);
  const [sent, setSent] = useState<{ result: GarageEstimateResult; at: Date; job: GarageJob } | null>(null);

  // Default to the first workshop so the portal lands straight in a queue.
  // Derived, not written back by an effect: an effect raced a pick made the
  // instant the list arrived and silently switched the workshop back.
  const known = garages.data?.some((g) => g.garage_id === storedId);
  const garageId = known ? storedId : garages.data?.[0]?.garage_id ?? "";

  const jobs = useAsync(() => (garageId ? getGarageJobs(garageId) : Promise.resolve(null)), [garageId]);
  const job = jobs.data?.jobs.find((j) => j.claim_id === p.job) ?? null;

  return (
    <div className="g-shell">
      <a className="skip-link" href="#main">Skip to content</a>
      <header className="g-top">
        <Logo sub="Workshop" size={30} />
        <div className="g-picker">
          <label htmlFor="garage-id" className="sr-only">Workshop</label>
          <select id="garage-id" className="select" value={garageId} disabled={!garages.data}
            onChange={(e) => { setGarageId(e.target.value); setP({ job: "" }); setSent(null); }}>
            {!garages.data && <option>Loading workshops…</option>}
            {garages.data?.map((g) => <option key={g.garage_id} value={g.garage_id}>{g.name} · {g.city}</option>)}
          </select>
        </div>
      </header>

      <main id="main" className="g-main">
        {garages.status === "error" && !garages.data ? (
          <ErrorState error={garages.error} onRetry={garages.reload} title="Couldn't load workshops" />
        ) : sent ? (
          <Sent sent={sent} remaining={jobs.data?.jobs.length ?? 0} onBack={() => { setSent(null); setP({ job: "" }, "push"); }} />
        ) : p.job ? (
          jobs.status === "error" && !jobs.data ? <ErrorState error={jobs.error} onRetry={jobs.reload} />
            : !jobs.data ? <EditorSkeleton />
            : job ? (
              <JobEditor key={`${garageId}:${job.claim_id}`} garageId={garageId} job={job}
                onBack={() => setP({ job: "" }, "push")}
                onSent={(result) => { setSent({ result, at: new Date(), job }); jobs.reload(); }} />
            ) : (
              <EmptyState title="That job isn't in your queue" icon={<Wrench aria-hidden />}
                action={<Button onClick={() => setP({ job: "" })}>Back to jobs</Button>}>
                It may have been priced already, or sent to another workshop.
              </EmptyState>
            )
        ) : (
          <JobList state={jobs} garageId={garageId} onOpen={(id) => setP({ job: id }, "push")} />
        )}
      </main>
    </div>
  );
}

function JobList({ state, garageId, onOpen }: {
  state: ReturnType<typeof useAsync<Awaited<ReturnType<typeof getGarageJobs>> | null>>;
  garageId: string;
  onOpen: (id: string) => void;
}) {
  if (state.status === "error" && !state.data) return <ErrorState error={state.error} onRetry={state.reload} title="Jobs didn't load" />;
  if (!state.data) {
    return (
      <div className="g-list" aria-busy="true" aria-label="Loading jobs">
        {[0, 1, 2].map((i) => <div key={i} className="job-card"><Skeleton w={96} h={96} r={14} /><div className="stack"><Skeleton w="50%" h={18} /><Skeleton h={14} /><Skeleton w="70%" h={14} /></div></div>)}
      </div>
    );
  }
  const { jobs, garage } = state.data;
  return (
    <section aria-labelledby="jobs-h">
      <div className="g-head">
        <div>
          <p className="eyebrow">{garage.name}</p>
          <h1 id="jobs-h">{jobs.length ? <>{jobs.length} car{jobs.length === 1 ? "" : "s"} to price</> : "All priced"}</h1>
        </div>
        <Button onClick={state.reload} loading={state.status === "loading"} icon={<RefreshCw size={18} aria-hidden />} aria-label="Refresh jobs" />
      </div>
      {!jobs.length ? (
        <EmptyState title="No cars waiting for an estimate" icon={<Wrench aria-hidden />}
          action={<Button onClick={state.reload} icon={<RefreshCw size={18} aria-hidden />}>Check again</Button>}>
          When the claims team sends a car to {garage.name}, it shows up here.
        </EmptyState>
      ) : (
        <ul className="g-list">
          {jobs.map((j) => <JobCard key={j.claim_id} job={j} garageId={garageId} onOpen={() => onOpen(j.claim_id)} />)}
        </ul>
      )}
    </section>
  );
}

function JobCard({ job, garageId, onOpen }: { job: GarageJob; garageId: string; onOpen: () => void }) {
  const url = usePhoto(garageId, job);
  const sentAt = parseIst(job.requested_at);
  const ago = sentAt ? Math.max(0, Math.floor((Date.now() - sentAt.getTime()) / 3_600_000)) : null;
  return (
    <li>
      <button type="button" className="job-card" onClick={onOpen}>
        {url ? <img src={url} alt="" className="job-thumb" width={96} height={96} />
          : <span className="job-thumb none"><Camera size={24} aria-hidden /><span>No photo</span></span>}
        <span className="job-text">
          <span className="job-top"><span className="ticket">{job.claim_id}</span><span className="muted">{CLAIM_TYPE_LABELS[job.claim_type]}</span></span>
          <strong>{job.make_model}</strong>
          <span className="mono muted">{job.reg_no}</span>
          <span className="job-desc">{job.description || "No damage description."}</span>
          {job.note && <span className="job-note"><MessageSquare size={14} aria-hidden /> {job.note}</span>}
          {ago != null && <span className="muted job-ago"><Clock size={14} aria-hidden /> sent {hours(ago)} ago</span>}
        </span>
        <ChevronRight size={22} aria-hidden className="job-go" />
      </button>
    </li>
  );
}

export function usePhoto(garageId: string, job: GarageJob) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!job.photo) return;
    let alive = true;
    let made: string | null = null;
    garagePhotoUrl(garageId, job.claim_id).then((u) => { made = u; if (alive) setUrl(u); }).catch(() => undefined);
    return () => { alive = false; if (made) URL.revokeObjectURL(made); };
  }, [garageId, job.claim_id, job.photo]);
  return url;
}

function EditorSkeleton() {
  return <div className="stack" aria-busy="true" aria-label="Loading job"><Skeleton h={220} r={18} /><Skeleton h={80} r={14} /><Skeleton h={80} r={14} /></div>;
}

function Sent({ sent, remaining, onBack }: { sent: { result: GarageEstimateResult; at: Date; job: GarageJob }; remaining: number; onBack: () => void }) {
  return (
    <section className="sent pop" aria-labelledby="sent-h" role="status">
      <div className="sent-check" aria-hidden><svg viewBox="0 0 52 52" width="72" height="72"><circle cx="26" cy="26" r="24" /><path d="M15 27l7 7 15-16" /></svg></div>
      <p className="eyebrow">Delivered to ClaimDesk ops</p>
      <h1 id="sent-h">Estimate received</h1>
      <p>Your estimate for <span className="ticket">{sent.result.claim_id}</span> ({sent.job.make_model}) reached the claims team at{" "}
        {sent.at.toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit" })}. An officer reviews it next.</p>
      <dl className="sent-rows">
        <div><dt>Workshop total</dt><dd className="num">₹{new Intl.NumberFormat("en-IN").format(sent.result.total_inr)}</dd></div>
        <div><dt>Claim is now</dt><dd>In officer review</dd></div>
      </dl>
      <Button variant="primary" size="lg" block onClick={onBack}>{remaining ? `Next job (${remaining} waiting)` : "Back to jobs"}</Button>
    </section>
  );
}
