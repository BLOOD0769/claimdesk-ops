import { useState } from "react";
import { Bot, ClipboardList, Sparkles, ThumbsDown, Wand2 } from "lucide-react";
import { addNote, copilotBrief, copilotRecommend } from "@shared/api/endpoints";
import { ApiError } from "@shared/api/client";
import type { ClaimDetail, CopilotBriefResult, Recommendation } from "@shared/api/types";
import { ActionError, Button, StatusPill, useToast } from "@shared/ui";
import { inr } from "@shared/format";

interface Props {
  claimId: string;
  terminal: boolean;
  onApply: (status: string, reason: string) => void;
  onNoted: (d: ClaimDetail) => void;
}

/** The copilot suggests; it never writes. Apply prefills Decide, a human confirms. */
export function Copilot({ claimId, terminal, onApply, onNoted }: Props) {
  const toast = useToast();
  const [brief, setBrief] = useState<CopilotBriefResult | null>(null);
  const [rec, setRec] = useState<Recommendation | null>(null);
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState<"brief" | "rec" | "reject" | null>(null);
  const [err, setErr] = useState<{ error: unknown; retry: () => void } | null>(null);
  const [unavailable, setUnavailable] = useState<string | null>(null);

  async function loadBrief() {
    setBusy("brief"); setErr(null);
    try { setBrief(await copilotBrief(claimId)); }
    catch (e) { setErr({ error: e, retry: () => void loadBrief() }); }
    finally { setBusy(null); }
  }

  async function ask() {
    setBusy("rec"); setErr(null);
    try {
      if (!brief) setBrief(await copilotBrief(claimId));
      const r = (await copilotRecommend(claimId)).recommendation;
      setRec(r);
      setMsg(r.customer_message);
    } catch (e) {
      if (e instanceof ApiError && e.code === "llm_not_configured") setUnavailable(e.message);
      else setErr({ error: e, retry: () => void ask() });
    } finally { setBusy(null); }
  }

  async function reject() {
    if (!rec) return;
    setBusy("reject"); setErr(null);
    try {
      onNoted(await addNote(claimId,
        `Copilot suggestion REJECTED by officer. It recommended: ${rec.recommended_status ?? "(no valid status)"}. Reasons were: ${rec.reasons.join(" | ") || "—"}.`,
        "Ops (copilot audit)"));
      setRec(null);
      toast("Rejection noted on the claim's internal notes.");
    } catch (e) { setErr({ error: e, retry: () => void reject() }); }
    finally { setBusy(null); }
  }

  const b = brief?.brief;
  return (
    <section id="copilot" className="panel copilot" aria-labelledby="cop-h">
      <h2 id="cop-h" className="panel-h"><Sparkles size={18} aria-hidden /> Reviewer copilot <span className="muted">· suggests only, you decide</span></h2>
      <div className="row">
        <Button size="sm" onClick={() => void loadBrief()} loading={busy === "brief"} icon={<ClipboardList size={16} aria-hidden />}>Case brief</Button>
        <Button size="sm" variant="primary" onClick={() => void ask()} loading={busy === "rec"} disabled={terminal || !!unavailable}
          icon={<Wand2 size={16} aria-hidden />}>Ask for a recommendation</Button>
      </div>

      {unavailable && (
        <div className="banner tone-action" role="status">
          <Bot size={18} aria-hidden />
          <div><strong>Copilot offline on this deployment</strong><span>{unavailable} Decide manually from the brief and the evidence above.</span></div>
        </div>
      )}

      {b && (
        <dl className="brief">
          <div><dt>Flags</dt><dd>{b.claim.flags.join(", ") || "none"}</dd></div>
          <div><dt>Engine payable</dt><dd className="num">{b.estimated_payable_inr == null ? "—" : inr(b.estimated_payable_inr)}{b.payout_breakdown?.source ? " (workshop)" : ""}</dd></div>
          <div><dt>Docs missing</dt><dd>{b.missing_documents.join(", ") || "none"}</dd></div>
          <div><dt>Prior claims</dt><dd>{b.prior_claims_on_policy.map((p) => `${p.claim_id} ${p.status.toLowerCase()}`).join(" · ") || "none"}</dd></div>
          <div className="wide"><dt>Allowed next</dt><dd className="allowed">{b.allowed_next_statuses.length ? b.allowed_next_statuses.map((s) => <StatusPill key={s} status={s} />) : "terminal"}</dd></div>
          {!brief?.llm_available && <p className="muted wide">No LLM key here: the brief works; recommendations need GEMINI_API_KEY.</p>}
        </dl>
      )}

      {rec && (
        <div className="rec rise">
          <p className="rec-head">
            {rec.status_allowed && rec.recommended_status
              ? <>Recommends <StatusPill status={rec.recommended_status} /></>
              : <strong>No valid move suggested. The model's pick isn't allowed from here, so it's withheld.</strong>}
            <span className="muted"> · {rec.model}</span>
          </p>
          {rec.reasons.length > 0 && <ul>{rec.reasons.map((r, i) => <li key={i}>{r}</li>)}</ul>}
          {rec.clause_references.length > 0 && <p className="muted">Cites: {rec.clause_references.join(" · ")}</p>}
          {rec.risk_notes.length > 0 && <div className="risk"><strong>Double-check:</strong><ul>{rec.risk_notes.map((r, i) => <li key={i}>{r}</li>)}</ul></div>}
          {rec.customer_message && (
            <div className="field">
              <label htmlFor="cop-msg">Draft message for the customer (editable)</label>
              <textarea id="cop-msg" className="textarea" rows={3} value={msg} onChange={(e) => setMsg(e.target.value)} />
            </div>
          )}
          <div className="row">
            {rec.status_allowed && rec.recommended_status && (
              <Button variant="signal" size="sm" onClick={() => onApply(rec.recommended_status!, msg.trim() || `Copilot recommended ${rec.recommended_status}`)}>
                Load into Decide
              </Button>
            )}
            <Button size="sm" variant="ghost" loading={busy === "reject"} onClick={() => void reject()} icon={<ThumbsDown size={16} aria-hidden />}>Reject & note it</Button>
          </div>
        </div>
      )}
      {err && <ActionError error={err.error} onRetry={err.retry} onDismiss={() => setErr(null)} />}
    </section>
  );
}
