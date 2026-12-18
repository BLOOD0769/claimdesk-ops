import { useEffect, useRef, useState } from "react";
import {
  AlertOctagon, ArrowRightLeft, CheckCircle2, CircleAlert, Clock, Cpu, FileCheck2, FileX2, Image as ImageIcon,
  MousePointerClick, NotebookPen, Send, ShieldAlert, Timer, Wrench, XCircle,
} from "lucide-react";
import { addNote, changeStatus, getClaim, opsPhotoUrl, requestGarageEstimate } from "@shared/api/endpoints";
import type { ClaimDetail, Garage } from "@shared/api/types";
import { useAsync } from "@shared/hooks";
import { ActionError, Button, ClaimId, EmptyState, ErrorState, Field, Skeleton, StatusPill, useToast } from "@shared/ui";
import { APPROVED_LIKE, TERMINAL, statusInfo } from "@shared/claim/status";
import { CLAIM_TYPE_LABELS, day, docLabel, hours, inr, when } from "@shared/format";
import { Copilot } from "./Copilot";

interface Props {
  claimId: string;
  garages: Garage[];
  onChanged: () => void;
  onClose: () => void;
}

const SOURCE_LABEL = {
  garage_estimate: "Workshop's verified estimate",
  customer_estimate: "Prices filed with the claim (unverified)",
  insured_value: "Insured declared value (theft)",
  none: "Not priced yet",
} as const;

export function CasePane({ claimId, garages, onChanged, onClose }: Props) {
  const detail = useAsync((signal) => (claimId ? getClaim(claimId, signal) : Promise.resolve(null)), [claimId]);
  const paneRef = useRef<HTMLElement>(null);
  const [prefill, setPrefill] = useState<Prefill | null>(null);

  if (!claimId) {
    return (
      <section className="case case-empty" aria-label="Case">
        <EmptyState title="Pick a claim" icon={<MousePointerClick aria-hidden />}>
          Use <kbd>j</kbd>/<kbd>k</kbd> or click a row. The queue stays where you left it.
        </EmptyState>
      </section>
    );
  }
  if (detail.status === "error" && !detail.data) {
    return <section className="case" aria-label="Case"><ErrorState error={detail.error} onRetry={detail.reload} title={`Couldn't open ${claimId}`} /></section>;
  }
  if (!detail.data) {
    return (
      <section className="case" aria-busy="true" aria-label={`Loading ${claimId}`}>
        <div className="case-head"><Skeleton w={160} h={26} /><Skeleton w="60%" h={14} /></div>
        <div className="case-body">{[120, 180, 140, 220].map((h, i) => <Skeleton key={i} h={h} r={12} />)}</div>
      </section>
    );
  }

  const d = detail.data;
  const updated = (next: ClaimDetail) => { detail.setData(next); onChanged(); };

  return (
    <section className="case" ref={paneRef} tabIndex={-1} aria-label={`Case ${d.claim.claim_id}`}>
      <CaseHead d={d} onClose={onClose} />
      <nav className="case-nav" aria-label="Case sections">
        <a href="#why">Why</a><a href="#decide">Decide</a><a href="#money">Estimates & payout</a>
        <a href="#evidence">Evidence</a><a href="#copilot">Copilot</a><a href="#history">History</a>
      </nav>
      <div className="case-body">
        <Why d={d} />
        <Decide d={d} garages={garages} onUpdated={updated} prefill={prefill} />
        <Money d={d} />
        <Evidence d={d} />
        <Copilot claimId={d.claim.claim_id} terminal={TERMINAL.has(d.claim.status)} onNoted={updated}
          onApply={(status, reason) => setPrefill({ status, reason, n: Date.now() })} />
        <History d={d} onUpdated={updated} />
      </div>
    </section>
  );
}

function CaseHead({ d, onClose }: { d: ClaimDetail; onClose: () => void }) {
  const a = d.attention;
  return (
    <header className="case-head">
      <div className="case-title">
        <ClaimId id={d.claim.claim_id} copy />
        <StatusPill status={d.claim.status} />
        <span className={`wait-chip ${a.sla?.breached ? "hot" : ""}`}><Timer size={14} aria-hidden /> {hours(a.waiting_hours)} in status</span>
        <Button size="sm" variant="ghost" className="case-close" onClick={onClose} aria-label="Close case (Esc)">Close</Button>
      </div>
      <p className="case-sub">
        <strong>{d.policy.holder_first_name}</strong> · {d.policy.make_model} · <span className="mono">{d.policy.reg_no}</span> ·{" "}
        {CLAIM_TYPE_LABELS[d.claim.claim_type]} on {day(d.claim.incident_date)} · reported {when(d.claim.reported_at)}
      </p>
    </header>
  );
}

function Why({ d }: { d: ClaimDetail }) {
  const a = d.attention;
  const Icon = a.level === "urgent" ? AlertOctagon : a.level === "attention" ? CircleAlert : a.level === "closed" ? CheckCircle2 : Clock;
  return (
    <section id="why" className="panel why" data-level={a.level} aria-labelledby="why-h">
      <div className="why-top">
        <Icon size={22} aria-hidden />
        <div>
          <h2 id="why-h">{a.headline || "Nothing outstanding"}</h2>
          <p className="muted">Next: {a.next_step}{a.sla ? ` · SLA ${a.sla.limit_hours}h, ${a.sla.breached ? `breached by ${hours(-a.sla.remaining_hours)}` : `${hours(Math.max(0, a.sla.remaining_hours))} left`}` : ""}</p>
        </div>
      </div>
      {a.reasons.length > 1 && (
        <ul className="why-list">{a.reasons.slice(1).map((r, i) => <li key={i} data-code={r.code}>{r.text}</li>)}</ul>
      )}
      <div className="rule-card">
        <Cpu size={18} aria-hidden />
        {d.triage ? (
          <p>
            <span className="rule mono">{d.triage.rule ?? "Engine"}</span>
            {d.triage.reason}
            <span className="muted"> · engine, {when(d.triage.at)} · a human can override</span>
          </p>
        ) : <p className="muted">No engine decision recorded (seeded or manually triaged claim).</p>}
      </div>
    </section>
  );
}

interface Prefill { status: string; reason: string; n: number }

function Decide({ d, garages, onUpdated, prefill }: { d: ClaimDetail; garages: Garage[]; onUpdated: (n: ClaimDetail) => void; prefill: Prefill | null }) {
  const toast = useToast();
  const [target, setTarget] = useState("");
  const [reason, setReason] = useState(d.claim.officer_reason ?? "");
  const [reasonErr, setReasonErr] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<{ error: unknown; retry: () => void } | null>(null);
  const [garageId, setGarageId] = useState(d.garage.garage_id);
  const [garageNote, setGarageNote] = useState("");
  const decideRef = useRef<HTMLElement>(null);

  // Copilot "Apply" only prefills these controls; a human still confirms.
  useEffect(() => {
    if (!prefill) return;
    setTarget(prefill.status);
    setReason(prefill.reason);
    decideRef.current?.scrollIntoView({ block: "start" });
    toast("Copilot draft loaded into Decide. Review it, then confirm.");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [prefill?.n]);

  const allowed = d.allowed_next_statuses;
  const payable = d.payout_breakdown?.estimated_payable_inr ?? 0;
  const approving = APPROVED_LIKE.has(target);
  const canSendToGarage = !TERMINAL.has(d.claim.status) && d.claim.status !== "GARAGE_ESTIMATE_PENDING";

  async function run(key: string, fn: () => Promise<ClaimDetail>, ok: string) {
    setBusy(key);
    setErr(null);
    try {
      const next = await fn();
      onUpdated(next);
      toast(ok);
      setTarget("");
    } catch (e) {
      setErr({ error: e, retry: () => void run(key, fn, ok) });
    } finally {
      setBusy(null);
    }
  }

  function confirm() {
    if (target === "REJECTED" && !reason.trim()) {
      setReasonErr("The customer sees this reason. Say why the claim is rejected.");
      document.getElementById("decide-reason")?.focus();
      return;
    }
    setReasonErr(null);
    void run("status", () => changeStatus(d.claim.claim_id, target, reason.trim()),
      `${d.claim.claim_id} moved to ${statusInfo(target).ops}. The customer can see the update.`);
  }

  return (
    <section id="decide" ref={decideRef} className="panel" aria-labelledby="decide-h">
      <h2 id="decide-h" className="panel-h"><ArrowRightLeft size={18} aria-hidden /> Decide</h2>
      {allowed.length === 0 ? (
        <p className="muted">{statusInfo(d.claim.status).ops} is final. No further status changes.</p>
      ) : (
        <>
          <fieldset className="moves">
            <legend className="sr-only">Move this claim to</legend>
            {allowed.map((s) => {
              const info = statusInfo(s);
              const I = info.icon;
              return (
                <label key={s} className={`move tone-${info.tone}`} data-selected={target === s || undefined}>
                  <input type="radio" name="move" value={s} checked={target === s} onChange={() => setTarget(s)} />
                  <I size={15} aria-hidden /> {info.ops}
                </label>
              );
            })}
          </fieldset>
          {target && (
            <div className="move-form rise">
              {approving && (
                payable > 0 ? (
                  <p className="impact"><CheckCircle2 size={16} aria-hidden /> Approving pays <strong className="num">{inr(payable)}</strong> from the {SOURCE_LABEL[d.payout_source].toLowerCase()}.</p>
                ) : (
                  <p className="impact warn"><ShieldAlert size={16} aria-hidden /> No payable price yet: approving would pay ₹0. Send it to a workshop first.</p>
                )
              )}
              <Field label="Reason (the customer sees this)" id="decide-reason" error={reasonErr} hint="Internal detail belongs in a note.">
                {(a) => <textarea {...a} className="textarea" rows={2} value={reason} onChange={(e) => setReason(e.target.value)} />}
              </Field>
              <div className="row">
                <Button variant="signal" loading={busy === "status"} onClick={confirm}>Move to {statusInfo(target).ops}</Button>
                <Button variant="ghost" onClick={() => setTarget("")}>Cancel</Button>
              </div>
            </div>
          )}
        </>
      )}

      {canSendToGarage && (
        <div className="send-garage">
          <h3><Wrench size={16} aria-hidden /> Send to a workshop for a verified estimate</h3>
          <div className="row">
            <label className="sr-only" htmlFor="garage-pick">Workshop</label>
            <select id="garage-pick" className="select" value={garageId} onChange={(e) => setGarageId(e.target.value)}>
              {garages.map((g) => <option key={g.garage_id} value={g.garage_id}>{g.name}, {g.city}{g.network ? " · cashless" : ""}</option>)}
            </select>
            <label className="sr-only" htmlFor="garage-note">Note for the workshop</label>
            <input id="garage-note" className="input" placeholder="Note for the workshop (optional)" value={garageNote} onChange={(e) => setGarageNote(e.target.value)} />
            <Button loading={busy === "garage"} icon={<Send size={16} aria-hidden />}
              onClick={() => void run("garage", () => requestGarageEstimate(d.claim.claim_id, garageId, garageNote.trim()),
                `Sent to ${garages.find((g) => g.garage_id === garageId)?.name ?? "the workshop"}. It's in their queue now.`)}>
              Send for estimate
            </Button>
          </div>
        </div>
      )}
      {err && <ActionError error={err.error} onRetry={err.retry} onDismiss={() => setErr(null)} />}
    </section>
  );
}

function Money({ d }: { d: ClaimDetail }) {
  const pb = d.payout_breakdown;
  const filed = d.claim.estimate;
  const verified = d.claim.garage_request?.estimate ?? null;
  const filedTotal = d.estimate_total_inr;
  const verifiedTotal = d.claim.garage_request?.total_inr ?? null;
  const diff = filedTotal > 0 && verifiedTotal != null ? Math.round(((verifiedTotal - filedTotal) / filedTotal) * 100) : null;

  return (
    <section id="money" className="panel" aria-labelledby="money-h">
      <h2 id="money-h" className="panel-h">Estimates & payout</h2>
      <div className="compare">
        <div className="est-col">
          <h3>Filed with the claim</h3>
          {filed.length ? <EstTable lines={filed} total={filedTotal} /> : <p className="muted">No prices filed. Customers describe; workshops price.</p>}
        </div>
        <div className="est-col verified">
          <h3>Workshop verified {d.claim.garage_request && <span className="muted">· {d.claim.garage_request.garage_name}</span>}</h3>
          {verified ? <EstTable lines={verified} total={verifiedTotal ?? 0} />
            : d.claim.status === "GARAGE_ESTIMATE_PENDING" ? <p className="muted"><Wrench size={14} aria-hidden /> Requested {when(d.claim.garage_request?.requested_at)}. Waiting for the workshop.</p>
            : <p className="muted">Not requested.</p>}
          {diff !== null && (
            <p className={`diff ${Math.abs(diff) > 20 ? "hot" : ""}`}>{diff > 0 ? "+" : ""}{diff}% vs filed{Math.abs(diff) > 20 ? ". Check the repair scope" : ""}</p>
          )}
        </div>
      </div>

      <div className="waterfall">
        <p className="source"><span className={`src-dot src-${d.payout_source}`} aria-hidden />Payout source: <strong>{SOURCE_LABEL[d.payout_source]}</strong></p>
        {pb && d.payout_source !== "none" ? (
          <table>
            <tbody>
              <tr><th scope="row">Repair cost</th><td className="num">{inr(pb.gross_estimate_inr)}</td></tr>
              <tr><th scope="row">− Depreciation {pb.zero_dep_applied ? "(waived, zero-dep)" : pb.type === "theft" ? "" : "(by part & age)"}</th><td className="num">−{inr(pb.total_depreciation_inr)}</td></tr>
              <tr><th scope="row">− Deductible</th><td className="num">−{inr(pb.deductible_inr)}</td></tr>
              {pb.capped_at_idv && <tr><th scope="row">Capped at IDV</th><td className="num">{inr(pb.idv_inr)}</td></tr>}
              <tr className="total"><th scope="row">{d.claim.approved_amount_inr != null && APPROVED_LIKE.has(d.claim.status) ? "Approved payout" : "Estimated payout"}</th>
                <td className="num">{inr(d.claim.approved_amount_inr != null && APPROVED_LIKE.has(d.claim.status) ? d.claim.approved_amount_inr : pb.estimated_payable_inr)}</td></tr>
            </tbody>
          </table>
        ) : <p className="muted">No payout can be computed until someone prices the repair.</p>}
        {pb && pb.lines.length > 0 && d.payout_source !== "none" && (
          <details>
            <summary>Line-by-line depreciation</summary>
            <table className="lines">
              <thead><tr><th scope="col">Item</th><th scope="col">Part</th><th scope="col" className="num">Price</th><th scope="col" className="num">Dep.</th><th scope="col" className="num">Pays</th></tr></thead>
              <tbody>{pb.lines.map((l, i) => (
                <tr key={i}><td>{l.item}</td><td>{l.part_type}</td><td className="num">{inr(l.amount_inr)}</td><td className="num">{l.depreciation_percent}%</td><td className="num">{inr(l.payable_inr)}</td></tr>
              ))}</tbody>
            </table>
          </details>
        )}
      </div>
    </section>
  );
}

function EstTable({ lines, total }: { lines: { item: string; part_type: string; amount_inr: number }[]; total: number }) {
  return (
    <table className="est">
      <tbody>
        {lines.map((l, i) => <tr key={i}><td>{l.item}<span className="part">{l.part_type}</span></td><td className="num">{inr(l.amount_inr)}</td></tr>)}
        <tr className="total"><td>Total</td><td className="num">{inr(total)}</td></tr>
      </tbody>
    </table>
  );
}

function Evidence({ d }: { d: ClaimDetail }) {
  const c = d.claim;
  const decl = c.declarations;
  const photos = [
    { kind: "damage" as const, label: "Damage", meta: d.photo, note: "Officer + workshop" },
    { kind: "driving_licence" as const, label: "Licence", meta: d.doc_photos.driving_licence, note: "Officer only" },
    { kind: "rc" as const, label: "RC", meta: d.doc_photos.rc, note: "Officer only" },
  ];
  const inCover = c.incident_date >= d.policy.start_date && c.incident_date <= d.policy.end_date;
  return (
    <section id="evidence" className="panel" aria-labelledby="ev-h">
      <h2 id="ev-h" className="panel-h">Evidence</h2>
      <div className="photos">
        {photos.map((p) => p.meta ? (
          <a key={p.kind} className="ph" href={opsPhotoUrl(c.claim_id, p.kind)} target="_blank" rel="noreferrer">
            <img src={opsPhotoUrl(c.claim_id, p.kind)} alt={`${p.label} photo from the customer`} loading="lazy" width={160} height={120} />
            <span>{p.label} · {p.note}</span>
          </a>
        ) : (
          <div key={p.kind} className="ph none"><ImageIcon size={22} aria-hidden /><span>No {p.label.toLowerCase()} photo</span></div>
        ))}
      </div>
      <ul className="docs">
        {d.required_documents.map((doc) => {
          const has = c.documents_submitted.includes(doc);
          return <li key={doc} data-has={has || undefined}>{has ? <FileCheck2 size={15} aria-hidden /> : <FileX2 size={15} aria-hidden />}{docLabel(doc)}<span className="sr-only">{has ? " received" : " missing"}</span></li>;
        })}
      </ul>
      <dl className="facts-grid">
        <div><dt>Description</dt><dd>{c.description || "—"}</dd></div>
        <div><dt>Declarations</dt><dd>
          <Decl ok={decl.driver_had_valid_licence} yes="Valid licence" no="NO valid licence" />
          <Decl ok={!decl.alcohol_involved} yes="No alcohol" no="Alcohol involved" />
          <Decl ok={!decl.commercial_use} yes="Private use" no="Commercial use" />
          <Decl ok={!["mechanical_breakdown", "wear_and_tear"].includes(decl.cause)} yes={`Cause: ${decl.cause.replace(/_/g, " ")}`} no={`Excluded cause: ${decl.cause.replace(/_/g, " ")}`} />
        </dd></div>
        <div><dt>Cover</dt><dd><Decl ok={inCover} yes={`Active ${day(d.policy.start_date)} to ${day(d.policy.end_date)}`} no="Incident outside the policy period" /></dd></div>
        <div><dt>Policy</dt><dd className="mono">{d.policy.policy_no} · IDV {inr(d.policy.idv_inr)} · NCB {d.policy.ncb_percent}% · {d.policy.zero_dep_addon ? "zero-dep" : "standard"}</dd></div>
        <div><dt>Workshop</dt><dd>{d.garage.name}, {d.garage.city} · {d.garage.network ? "network" : "out of network"}</dd></div>
      </dl>
    </section>
  );
}

function Decl({ ok, yes, no }: { ok: boolean; yes: string; no: string }) {
  return <span className={`decl ${ok ? "ok" : "bad"}`}>{ok ? <CheckCircle2 size={14} aria-hidden /> : <XCircle size={14} aria-hidden />}{ok ? yes : no}</span>;
}

function History({ d, onUpdated }: { d: ClaimDetail; onUpdated: (n: ClaimDetail) => void }) {
  const toast = useToast();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const [fieldErr, setFieldErr] = useState<string | null>(null);

  async function save() {
    if (!text.trim()) { setFieldErr("Write the note first."); return; }
    setFieldErr(null);
    setBusy(true);
    setErr(null);
    try {
      onUpdated(await addNote(d.claim.claim_id, text.trim()));
      setText("");
      toast("Note saved. Internal only; the customer never sees it.");
    } catch (e) {
      setErr(e);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section id="history" className="panel" aria-labelledby="hist-h">
      <h2 id="hist-h" className="panel-h"><NotebookPen size={18} aria-hidden /> History & notes</h2>
      <div className="note-form">
        <Field label="Internal note" error={fieldErr} hint="Never shown to the customer.">
          {(a) => <textarea {...a} className="textarea" rows={2} value={text} onChange={(e) => setText(e.target.value)} />}
        </Field>
        <Button onClick={() => void save()} loading={busy}>Add note</Button>
        {err != null && <ActionError error={err} onRetry={() => void save()} onDismiss={() => setErr(null)} />}
      </div>
      {d.notes.length > 0 && (
        <ul className="notes">{d.notes.slice().reverse().map((n, i) => (
          <li key={i}><p>{n.text}</p><span className="muted">{n.author} · {when(n.at)}</span></li>
        ))}</ul>
      )}
      <ol className="audit">
        {d.events.slice().reverse().map((e, i) => (
          <li key={i} data-actor={e.actor} data-action={e.action}>
            <span className="a-when num">{when(e.at)}</span>
            <span className="a-actor">{e.actor}</span>
            <span className="a-what">{e.detail || e.action}</span>
          </li>
        ))}
      </ol>
    </section>
  );
}
