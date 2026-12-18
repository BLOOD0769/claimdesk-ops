import { useEffect, useRef, useState } from "react";
import { ArrowLeft, Camera, Maximize2, MessageSquare, Plus, Send, Trash2, X } from "lucide-react";
import { submitGarageEstimate } from "@shared/api/endpoints";
import type { GarageEstimateResult, GarageJob } from "@shared/api/types";
import { useStoredState } from "@shared/hooks";
import { ActionError, Button, ClaimId } from "@shared/ui";
import { CLAIM_TYPE_LABELS, day, inr } from "@shared/format";
import { usePhoto } from "./App";

const PART_TYPES = ["plastic", "metal", "glass", "paint", "labour", "rubber", "fibreglass"] as const;
const QUICK: { item: string; part: string }[] = [
  { item: "Front bumper", part: "plastic" }, { item: "Rear bumper", part: "plastic" },
  { item: "Headlamp", part: "glass" }, { item: "Windscreen", part: "glass" },
  { item: "Bonnet", part: "metal" }, { item: "Door panel", part: "metal" },
  { item: "Paint", part: "paint" }, { item: "Labour", part: "labour" },
];

interface Line { id: number; item: string; part_type: string; amount: string }
interface Draft { lines: Line[]; note: string }
type LineErr = Partial<Record<"item" | "amount", string>>;

const toAmount = (s: string) => Number(String(s).replace(/[^\d]/g, "")) || 0;

export function JobEditor({ garageId, job, onBack, onSent }: {
  garageId: string; job: GarageJob; onBack: () => void; onSent: (r: GarageEstimateResult) => void;
}) {
  // Don't re-enter what ClaimDesk already has: prefill from the filed estimate.
  const initial: Draft = {
    lines: job.customer_estimate.length
      ? job.customer_estimate.map((l, i) => ({ id: i + 1, item: l.item, part_type: l.part_type, amount: String(l.amount_inr) }))
      : [],
    note: "",
  };
  // Unsent edits survive errors, reloads and a dead battery: kept per workshop + job.
  const [draft, setDraft, clearDraft] = useStoredState<Draft>(`cd.garage.draft.${garageId}.${job.claim_id}`, initial, "local");
  const [errors, setErrors] = useState<Record<number, LineErr>>({});
  const [formErr, setFormErr] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [sendErr, setSendErr] = useState<unknown>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const photoDialog = useRef<HTMLDialogElement>(null);
  const focusId = useRef<number | null>(null);
  const photo = usePhoto(garageId, job);

  const total = draft.lines.reduce((s, l) => s + toAmount(l.amount), 0);
  const nextId = () => Math.max(0, ...draft.lines.map((l) => l.id)) + 1;

  useEffect(() => {
    if (focusId.current == null) return;
    document.getElementById(`amt-${focusId.current}`)?.focus();
    focusId.current = null;
  }, [draft.lines.length]);

  const update = (id: number, patch: Partial<Line>) => {
    setDraft((d) => ({ ...d, lines: d.lines.map((l) => (l.id === id ? { ...l, ...patch } : l)) }));
    if (errors[id]) setErrors((e) => ({ ...e, [id]: {} }));
    setFormErr(null);
  };
  const add = (item = "", part = "plastic") => {
    const id = nextId();
    focusId.current = item ? id : null;
    setDraft((d) => ({ ...d, lines: [...d.lines, { id, item, part_type: part, amount: "" }] }));
    setFormErr(null);
    if (!item) requestAnimationFrame(() => document.getElementById(`item-${id}`)?.focus());
  };
  const remove = (id: number) => setDraft((d) => ({ ...d, lines: d.lines.filter((l) => l.id !== id) }));

  function validate() {
    const errs: Record<number, LineErr> = {};
    for (const l of draft.lines) {
      const e: LineErr = {};
      if (!l.item.trim()) e.item = "Name the part or job";
      if (toAmount(l.amount) <= 0) e.amount = "Enter a price above ₹0";
      if (e.item || e.amount) errs[l.id] = e;
    }
    setErrors(errs);
    if (!draft.lines.length) { setFormErr("Add at least one part or job."); return false; }
    const first = Object.entries(errs)[0];
    if (first) {
      const [id, e] = first;
      document.getElementById(`${e.item ? "item" : "amt"}-${id}`)?.focus();
      return false;
    }
    return true;
  }

  async function send() {
    setSending(true);
    setSendErr(null);
    try {
      const result = await submitGarageEstimate(garageId, job.claim_id,
        draft.lines.map((l) => ({ item: l.item.trim(), part_type: l.part_type, amount_inr: toAmount(l.amount) })), draft.note.trim());
      dialog.current?.close();
      clearDraft();
      onSent(result);
    } catch (e) {
      setSendErr(e);
    } finally {
      setSending(false);
    }
  }

  return (
    <article className="editor" aria-labelledby="job-h">
      <div className="ed-top">
        <Button variant="ghost" onClick={onBack} icon={<ArrowLeft size={20} aria-hidden />}>Jobs</Button>
        <ClaimId id={job.claim_id} />
      </div>

      <section className="damage">
        {photo ? (
          <button type="button" className="damage-photo" onClick={() => photoDialog.current?.showModal()} aria-label="Enlarge damage photo">
            <img src={photo} alt={`Damage on ${job.make_model}, from the customer`} />
            <span className="zoom"><Maximize2 size={18} aria-hidden /> Tap to enlarge</span>
          </button>
        ) : (
          <div className="damage-photo none"><Camera size={28} aria-hidden /><span>No photo from the customer. Inspect the car.</span></div>
        )}
        <div className="damage-text">
          <h1 id="job-h">{job.make_model}</h1>
          <p className="mono muted">{job.reg_no} · first registered {day(job.first_registration_date)}</p>
          <p className="muted">{CLAIM_TYPE_LABELS[job.claim_type]} on {day(job.incident_date)} · {job.holder_first_name}</p>
          <blockquote>{job.description || "No description given."}</blockquote>
          {job.note && <p className="team-note"><MessageSquare size={16} aria-hidden /> <span><strong>Claims team:</strong> {job.note}</span></p>}
        </div>
      </section>

      <section className="lines" aria-labelledby="lines-h">
        <div className="lines-head">
          <h2 id="lines-h">Your estimate</h2>
          <span className="muted">{job.customer_estimate.length ? "Prefilled from the claim. Check each price." : "One line per part or job, at today's price."}</span>
        </div>
        <div className="quick" role="group" aria-label="Quick add">
          {QUICK.map((q) => (
            <button key={q.item} type="button" className="quick-chip" onClick={() => add(q.item, q.part)}>
              <Plus size={16} aria-hidden /> {q.item}
            </button>
          ))}
        </div>

        <ol className="line-list">
          {draft.lines.map((l, i) => {
            const e = errors[l.id] ?? {};
            return (
              <li key={l.id} className="line rise">
                <span className="line-n num" aria-hidden>{i + 1}</span>
                <div className="line-fields">
                  <label className="sr-only" htmlFor={`item-${l.id}`}>Line {i + 1} part or job</label>
                  <input id={`item-${l.id}`} className="input" placeholder="Part or job" value={l.item}
                    aria-invalid={e.item ? true : undefined} aria-describedby={e.item ? `item-err-${l.id}` : undefined}
                    onChange={(ev) => update(l.id, { item: ev.target.value })} />
                  {e.item && <span className="error" id={`item-err-${l.id}`}>{e.item}</span>}
                  <div className="parts" role="radiogroup" aria-label={`Line ${i + 1} part type`}>
                    {PART_TYPES.map((pt) => (
                      <label key={pt} className="part" data-selected={l.part_type === pt || undefined}>
                        <input type="radio" name={`pt-${l.id}`} value={pt} checked={l.part_type === pt} onChange={() => update(l.id, { part_type: pt })} />
                        {pt}
                      </label>
                    ))}
                  </div>
                  <div className="amount">
                    <span aria-hidden>₹</span>
                    <label className="sr-only" htmlFor={`amt-${l.id}`}>Line {i + 1} price in rupees</label>
                    <input id={`amt-${l.id}`} className="input num" inputMode="numeric" placeholder="0" value={l.amount}
                      aria-invalid={e.amount ? true : undefined} aria-describedby={e.amount ? `amt-err-${l.id}` : undefined}
                      onChange={(ev) => update(l.id, { amount: ev.target.value.replace(/[^\d]/g, "") })} />
                  </div>
                  {e.amount && <span className="error" id={`amt-err-${l.id}`}>{e.amount}</span>}
                </div>
                <button type="button" className="line-del" onClick={() => remove(l.id)} aria-label={`Remove line ${i + 1}${l.item ? `, ${l.item}` : ""}`}>
                  <Trash2 size={20} aria-hidden />
                </button>
              </li>
            );
          })}
        </ol>
        <Button block size="lg" onClick={() => add()} icon={<Plus size={20} aria-hidden />}>Add another line</Button>
        {formErr && <p className="error" role="alert">{formErr}</p>}

        <div className="field">
          <label htmlFor="ed-note">Note for the claims team <span className="muted">(optional)</span></label>
          <textarea id="ed-note" className="textarea" rows={2} placeholder="Parts availability, hidden damage found…"
            value={draft.note} onChange={(e) => setDraft((d) => ({ ...d, note: e.target.value }))} />
        </div>
      </section>

      <div className="totalbar">
        <div>
          <span className="muted">{draft.lines.length} line{draft.lines.length === 1 ? "" : "s"} · total</span>
          <strong className="num" aria-live="polite">{inr(total)}</strong>
        </div>
        <Button variant="signal" size="lg" onClick={() => { if (validate()) { setSendErr(null); dialog.current?.showModal(); } }}>
          Review & send
        </Button>
      </div>

      <dialog ref={dialog} className="sheet" aria-labelledby="pv-h" onClose={() => setSending(false)}>
        <div className="sheet-head">
          <h2 id="pv-h">Send this estimate?</h2>
          <button type="button" className="line-del" onClick={() => dialog.current?.close()} aria-label="Close preview"><X size={22} aria-hidden /></button>
        </div>
        <p className="muted">{job.claim_id} · {job.make_model} · <span className="mono">{job.reg_no}</span></p>
        <table className="pv">
          <tbody>
            {draft.lines.map((l) => (
              <tr key={l.id}><td>{l.item}<span className="pv-part">{l.part_type}</span></td><td className="num">{inr(toAmount(l.amount))}</td></tr>
            ))}
          </tbody>
          <tfoot><tr><td>Workshop total</td><td className="num">{inr(total)}</td></tr></tfoot>
        </table>
        {draft.note.trim() && <p className="pv-note"><strong>Note:</strong> {draft.note.trim()}</p>}
        <p className="muted">ClaimDesk applies depreciation and the deductible. You price the actual repair. Once sent, the estimate can't be changed here.</p>
        {sendErr != null && <ActionError error={sendErr} onRetry={() => void send()} onDismiss={() => setSendErr(null)} />}
        <div className="sheet-actions">
          <Button variant="signal" size="lg" block loading={sending} onClick={() => void send()} icon={<Send size={18} aria-hidden />}>
            {sending ? "Sending…" : `Send ${inr(total)} to ClaimDesk`}
          </Button>
          <Button size="lg" block variant="ghost" onClick={() => dialog.current?.close()}>Keep editing</Button>
        </div>
      </dialog>

      {photo && (
        <dialog ref={photoDialog} className="photo-sheet" aria-label="Damage photo">
          <img src={photo} alt={`Damage on ${job.make_model}`} />
          <Button onClick={() => photoDialog.current?.close()} icon={<X size={18} aria-hidden />}>Close</Button>
        </dialog>
      )}
    </article>
  );
}
