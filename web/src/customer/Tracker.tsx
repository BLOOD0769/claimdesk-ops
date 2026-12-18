import { useEffect, useState } from "react";
import {
  BadgeCheck, Building2, Check, CircleDashed, FilePlus2, Hand, Hourglass, Info, MessageSquareQuote,
  RefreshCw, Search, Sparkles, Wrench,
} from "lucide-react";
import { addDocuments, confirmClaim, getCustomerClaim, uploadPhoto } from "@shared/api/endpoints";
import { ApiError, errorMessage } from "@shared/api/client";
import type { CustomerClaim } from "@shared/api/types";
import { nextAction, payoutState, stages, type Actor } from "@shared/claim/journey";
import { customerWording } from "@shared/claim/status";
import { ActionError, Button, ClaimId, EmptyState, ErrorState, Field, Skeleton, StatusPill, useToast } from "@shared/ui";
import { CLAIM_TYPE_LABELS, day, docLabel, inr, when } from "@shared/format";
import { PhotoPicker } from "./PhotoPicker";
import { TRACK_KEY, type TrackTarget } from "./App";

function readTarget(claimParam: string): TrackTarget | null {
  try {
    const t = JSON.parse(sessionStorage.getItem(TRACK_KEY) || "null") as TrackTarget | null;
    if (t && (!claimParam || t.claimId === claimParam)) return t;
  } catch { /* ignore */ }
  return null;
}

export function Tracker({ claimParam, onFileNew }: { claimParam: string; onFileNew: () => void }) {
  const [target, setTarget] = useState<TrackTarget | null>(() => readTarget(claimParam));
  const [form, setForm] = useState({ claimId: claimParam || target?.claimId || "", policyNo: target?.policyNo || "" });
  const [formErr, setFormErr] = useState<{ claimId?: string; policyNo?: string }>({});
  const [claim, setClaim] = useState<CustomerClaim | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [loading, setLoading] = useState(false);

  async function load(t: TrackTarget, quiet = false) {
    if (!quiet) setLoading(true);
    setError(null);
    try {
      const c = await getCustomerClaim(t.claimId, t.policyNo);
      setClaim(c);
      sessionStorage.setItem(TRACK_KEY, JSON.stringify(t));
    } catch (e) {
      setError(e);
      if (!quiet) setClaim(null);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => { if (target) void load(target); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [target]);

  function submit(e: React.FormEvent) {
    e.preventDefault();
    const claimId = form.claimId.trim().toUpperCase();
    const policyNo = form.policyNo.trim().toUpperCase();
    const errs: typeof formErr = {};
    if (!claimId) errs.claimId = "Enter the claim ID from your receipt, like CL-0117.";
    if (!policyNo) errs.policyNo = "Enter the policy number the claim was filed under.";
    setFormErr(errs);
    if (errs.claimId || errs.policyNo) {
      document.getElementById(errs.claimId ? "trk-claim" : "trk-policy")?.focus();
      return;
    }
    setTarget({ claimId, policyNo });
  }

  const notFound = error instanceof ApiError && error.status === 404;
  const showForm = !claim || !target;

  return (
    <section className="tracker" aria-labelledby="trk-title">
      {showForm && (
        <>
          <div className="c-hero">
            <p className="eyebrow">Track a claim</p>
            <h1 id="trk-title">Where does my claim <span className="accent">stand?</span></h1>
            <p className="muted">We check the claim ID <em>and</em> the policy number together, so only you can see your claim.</p>
          </div>
          <form className="card stack" onSubmit={submit} noValidate>
            <Field label="Claim ID" id="trk-claim" error={formErr.claimId} required>
              {(a) => <input {...a} className="input mono" autoComplete="off" autoCapitalize="characters" placeholder="CL-0117"
                value={form.claimId} onChange={(e) => setForm({ ...form, claimId: e.target.value })} />}
            </Field>
            <Field label="Policy number" id="trk-policy" error={formErr.policyNo} required>
              {(a) => <input {...a} className="input mono" autoComplete="off" autoCapitalize="characters" placeholder="MP-1006"
                value={form.policyNo} onChange={(e) => setForm({ ...form, policyNo: e.target.value })} />}
            </Field>
            <Button type="submit" variant="primary" size="lg" loading={loading} icon={<Search size={18} aria-hidden />}>Show my claim</Button>
          </form>
          {loading && <TrackerSkeleton />}
          {notFound && (
            <EmptyState title="No claim matches those details" icon={<Search aria-hidden />}
              action={<Button variant="ghost" onClick={onFileNew} icon={<FilePlus2 size={18} aria-hidden />}>File a new claim instead</Button>}>
              Check both the claim ID (like CL-0117) and the policy number you filed under. We need both to protect your claim.
            </EmptyState>
          )}
          {error != null && !notFound && <ErrorState error={error} onRetry={() => target && void load(target)} />}
        </>
      )}
      {claim && target && (
        <ClaimView claim={claim} target={target} refreshing={loading}
          onRefresh={() => void load(target, true)} onChanged={setClaim}
          onSwitch={() => { setClaim(null); setTarget(null); sessionStorage.removeItem(TRACK_KEY); }}
          refreshError={error} />
      )}
    </section>
  );
}

function TrackerSkeleton() {
  return (
    <div className="stack" aria-label="Loading your claim" role="status">
      <Skeleton h={160} r={20} />
      <Skeleton h={110} r={16} />
      <Skeleton h={60} r={12} />
    </div>
  );
}

const ACTOR: Record<Actor, { label: string; icon: typeof Hand }> = {
  you: { label: "Your move", icon: Hand },
  claimdesk: { label: "With ClaimDesk", icon: Hourglass },
  workshop: { label: "With the workshop", icon: Wrench },
  done: { label: "Done", icon: BadgeCheck },
};

function ClaimView({ claim: c, target, refreshing, refreshError, onRefresh, onChanged, onSwitch }: {
  claim: CustomerClaim; target: TrackTarget; refreshing: boolean; refreshError: unknown;
  onRefresh: () => void; onChanged: (c: CustomerClaim) => void; onSwitch: () => void;
}) {
  const toast = useToast();
  const next = nextAction(c);
  const pay = payoutState(c);
  const journey = stages(c);
  const [busy, setBusy] = useState<string | null>(null);
  const [actionError, setActionError] = useState<{ error: unknown; retry: () => void } | null>(null);
  const [confirmWithdraw, setConfirmWithdraw] = useState(false);
  const [photo, setPhoto] = useState<File | null>(null);
  const [progress, setProgress] = useState<number | null>(null);
  const A = ACTOR[next.actor];

  const reload = async () => onChanged(await getCustomerClaim(target.claimId, target.policyNo));

  async function act(key: string, fn: () => Promise<unknown>, done: string) {
    setBusy(key);
    setActionError(null);
    try {
      await fn();
      await reload();
      toast(done);
    } catch (e) {
      setActionError({ error: e, retry: () => void act(key, fn, done) });
    } finally {
      setBusy(null);
    }
  }

  async function sendPhoto(f: File) {
    setPhoto(f);
    setProgress(0.02);
    setActionError(null);
    try {
      await uploadPhoto(c.claim_id, "damage", f, setProgress);
      await reload();
      toast("Photo attached. The officer and the workshop can see it.");
      setPhoto(null);
    } catch (e) {
      setActionError({ error: e, retry: () => void sendPhoto(f) });
    } finally {
      setProgress(null);
    }
  }

  return (
    <div className="claim-view">
      <header className="cv-head rise">
        <div className="cv-id">
          <ClaimId id={c.claim_id} copy />
          <StatusPill status={c.status} audience="customer" />
        </div>
        <h1 id="trk-title" className="cv-title">{c.policy.holder_first_name}'s {c.policy.make_model}</h1>
        <p className="muted">{CLAIM_TYPE_LABELS[c.claim_type]} on {day(c.incident_date)} · <span className="mono">{c.policy.reg_no}</span></p>
        <div className="cv-tools">
          <Button size="sm" variant="ghost" onClick={onRefresh} loading={refreshing} icon={<RefreshCw size={16} aria-hidden />}>Refresh</Button>
          <Button size="sm" variant="ghost" onClick={onSwitch}>Track another</Button>
        </div>
        {refreshError != null && !refreshing && (
          <p className="error" role="alert">Couldn't refresh: {errorMessage(refreshError)} Showing the last update.</p>
        )}
      </header>

      {/* 1. The next action: the most prominent thing on the screen. */}
      <section className="next-card rise" data-actor={next.actor} aria-labelledby="next-title">
        <span className="actor"><A.icon size={16} aria-hidden /> {A.label}</span>
        <h2 id="next-title">{next.title}</h2>
        <p>{next.body}</p>

        {next.cta === "send_docs" && (
          <ul className="doc-todo">
            {c.missing_documents.map((doc) => (
              <li key={doc}>
                <CircleDashed size={18} aria-hidden />
                <span>{docLabel(doc)}</span>
                <Button size="sm" variant="signal" loading={busy === doc}
                  onClick={() => void act(doc, () => addDocuments(c.claim_id, target.policyNo, [doc]), `${docLabel(doc)} marked as sent.`)}>
                  I've sent this
                </Button>
              </li>
            ))}
          </ul>
        )}

        {next.cta === "decide" && !confirmWithdraw && (
          <div className="decide">
            <Button variant="signal" size="lg" loading={busy === "proceed"}
              onClick={() => void act("proceed", () => confirmClaim(c.claim_id, target.policyNo, "proceed"), "Thanks. Your claim is going ahead.")}>
              Go ahead: claim {inr(c.estimated_payable_inr)}
            </Button>
            <Button size="lg" onClick={() => setConfirmWithdraw(true)}>Keep my bonus, withdraw</Button>
          </div>
        )}
        {next.cta === "decide" && confirmWithdraw && (
          <div className="decide confirm" role="group" aria-label="Confirm withdrawal">
            <p><strong>Withdraw {c.claim_id}?</strong> Your no-claim bonus stays. You can file again later.</p>
            <Button variant="danger" loading={busy === "withdraw"}
              onClick={() => void act("withdraw", () => confirmClaim(c.claim_id, target.policyNo, "withdraw"), "Withdrawn. Your no-claim bonus is intact.")}>
              Yes, withdraw
            </Button>
            <Button variant="ghost" onClick={() => setConfirmWithdraw(false)}>Cancel</Button>
          </div>
        )}

        {next.cta === "add_photo" && (
          <PhotoPicker kind="damage" title="Add a damage photo (optional)" hint="JPEG, PNG, WebP or GIF, up to 5 MB"
            file={photo} progress={progress} onChange={(f) => { if (f) void sendPhoto(f); else setPhoto(null); }} />
        )}

        {actionError && (
          <ActionError error={actionError.error} onRetry={actionError.retry} onDismiss={() => setActionError(null)} />
        )}
      </section>

      {/* 2. Payout: an estimate awaiting pricing never looks like money approved. */}
      <section className="payout rise" data-kind={pay.kind} aria-labelledby="pay-title">
        <div className="payout-top">
          <p className="eyebrow" id="pay-title">Your payout</p>
          {pay.kind === "estimated" && <span className="tag">Estimate</span>}
          {pay.kind === "approved" && <span className="tag tag-solid"><BadgeCheck size={14} aria-hidden /> Approved</span>}
          {pay.kind === "paid" && <span className="tag tag-solid"><Check size={14} aria-hidden /> Paid</span>}
        </div>
        {pay.amount != null ? (
          <p className="payout-amount num">{inr(pay.amount)}</p>
        ) : (
          <p className="payout-pending">{pay.kind === "with_workshop" ? <Wrench aria-hidden /> : pay.kind === "none" ? null : <Hourglass aria-hidden />}{pay.headline}</p>
        )}
        <p className="payout-detail">{pay.detail}</p>
        {c.payout_breakdown && pay.amount != null && pay.kind !== "paid" && (
          <details className="breakdown">
            <summary>How we got to {inr(pay.amount)}</summary>
            <table>
              <thead><tr><th scope="col">Item</th><th scope="col" className="r">Price</th><th scope="col" className="r">Depreciation</th><th scope="col" className="r">We pay</th></tr></thead>
              <tbody>
                {c.payout_breakdown.lines.map((l, i) => (
                  <tr key={i}><td>{l.item}</td><td className="r num">{inr(l.amount_inr)}</td>
                    <td className="r num">{l.depreciation_percent ? `−${l.depreciation_percent}%` : "—"}</td><td className="r num">{inr(l.payable_inr)}</td></tr>
                ))}
              </tbody>
              <tfoot>
                <tr><td colSpan={3}>Deductible (per claim)</td><td className="r num">−{inr(c.payout_breakdown.deductible_inr)}</td></tr>
                <tr className="total"><td colSpan={3}>{pay.kind === "approved" ? "Approved" : "Estimated"} payout</td><td className="r num">{inr(pay.amount)}</td></tr>
              </tfoot>
            </table>
            <p className="muted">{c.payout_breakdown.zero_dep_applied ? "Your zero-depreciation add-on covers depreciation." : "Parts lose value with age and material; labour and glass don't."}</p>
          </details>
        )}
      </section>

      {c.officer_reason && (
        <section className="officer rise">
          <MessageSquareQuote size={20} aria-hidden />
          <div><p className="eyebrow">From the claims team</p><p>{c.officer_reason}</p></div>
        </section>
      )}

      {/* 3. The journey */}
      <section className="journey" aria-labelledby="journey-title">
        <h2 id="journey-title" className="sec-h">Your claim's journey</h2>
        <ol className="rail" aria-label="Claim stages">
          {journey.map((s) => (
            <li key={s.key} data-state={s.state} aria-current={s.state === "current" ? "step" : undefined}>
              <span className="rail-dot">{s.state === "done" ? <Check size={14} aria-hidden /> : null}</span>
              <span className="rail-lbl">{s.label}</span>
              {s.note && <span className="rail-note">{s.note}</span>}
              <span className="sr-only">{s.state === "done" ? "done" : s.state === "current" ? "in progress" : s.state === "skipped" ? "not needed" : "to come"}</span>
            </li>
          ))}
        </ol>
        <ol className="events">
          {c.timeline.slice().reverse().map((ev, i) => (
            <li key={i} className={i === 0 ? "latest" : ""}>
              <span className="ev-when">{when(ev.at)} · {ev.by}</span>
              <span className="ev-what">{customerWording(ev.what)}</span>
            </li>
          ))}
        </ol>
      </section>

      <section className="facts">
        <div><Building2 size={18} aria-hidden /><span><strong>{c.garage.name}</strong><br /><span className="muted">{c.garage.city} · {c.garage.network ? "cashless network" : "pay & reimburse"}</span></span></div>
        <div><Info size={18} aria-hidden /><span><strong>Documents</strong><br /><span className="muted">
          {c.required_documents.map((d) => `${docLabel(d)} ${c.missing_documents.includes(d) ? "· missing" : "✓"}`).join(" · ")}
        </span></span></div>
        <div><Sparkles size={18} aria-hidden /><span><strong>Damage photo</strong><br /><span className="muted">{c.photo_attached ? "Attached. The officer and workshop can see it." : "None yet."}</span></span></div>
      </section>
    </div>
  );
}
