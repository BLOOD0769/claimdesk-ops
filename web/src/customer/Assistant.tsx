import { useEffect, useRef, useState } from "react";
import { ArrowRight, Bot, RotateCcw, SendHorizonal, Sparkles } from "lucide-react";
import { filingChat, filingSet, filingSubmit } from "@shared/api/endpoints";
import { ApiError, errorMessage } from "@shared/api/client";
import type { FiledClaim, FilingDraft } from "@shared/api/types";
import { useStoredState } from "@shared/hooks";
import { Button } from "@shared/ui";
import { CLAIM_TYPE_LABELS, day } from "@shared/format";
import { Receipt } from "./Receipt";
import { EMPTY_DRAFT, WIZARD_KEY, type WizardDraft } from "./FileWizard";
import type { TrackTarget } from "./App";

type Msg = { who: "bot" | "you" | "warn"; text: string };
interface ChatState {
  log: Msg[];
  draft: Partial<FilingDraft> | null;
  missing: string[];
  garages: { garage_id: string; name: string; city: string }[];
}
const GREETING: Msg = {
  who: "bot",
  text: "Hi, sorry about the car trouble. Tell me what happened in your own words, for example: “last night someone hit my parked car, policy MP-1006”. I'll draft the claim and ask for anything missing.",
};
const START: ChatState = { log: [GREETING], draft: null, missing: [], garages: [] };
const MISSING_LABEL: Record<string, string> = {
  policy_no: "policy number", claim_type: "type of loss", incident_date: "date", garage_id: "workshop",
};

export function Assistant({ onTrack, onUseForm }: { onTrack: (t: TrackTarget) => void; onUseForm: () => void }) {
  const [chat, setChat, resetChat] = useStoredState<ChatState>("cd.customer.chat", START);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [offline, setOffline] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [filed, setFiled] = useState<{ resp: FiledClaim; policyNo: string } | null>(null);
  const logRef = useRef<HTMLOListElement>(null);

  useEffect(() => { logRef.current?.lastElementChild?.scrollIntoView({ block: "nearest" }); }, [chat.log.length]);

  const say = (m: Msg) => setChat((c) => ({ ...c, log: [...c.log, m] }));
  const ready = !!chat.draft && chat.missing.length === 0;

  async function send(message: string) {
    if (!message.trim() || busy) return;
    setBusy(true);
    setFailed(null);
    say({ who: "you", text: message.trim() });
    try {
      const turn = await filingChat(message.trim(), chat.draft);
      setText("");
      setChat((c) => ({
        log: [...c.log, { who: "bot", text: turn.reply }, ...turn.problems.filter((p) => p !== turn.reply).map((p) => ({ who: "warn" as const, text: p }))],
        draft: turn.draft, missing: turn.missing, garages: turn.garage_options,
      }));
    } catch (e) {
      if (e instanceof ApiError && e.code === "llm_not_configured") {
        setOffline(e.message);
        setText("");
      } else {
        // Keep what they typed in the box so retry is one tap.
        setText(message);
        setFailed(errorMessage(e));
        setChat((c) => ({ ...c, log: c.log.slice(0, -1) }));
      }
    } finally {
      setBusy(false);
    }
  }

  async function chip(patch: Record<string, unknown>) {
    setBusy(true);
    try {
      const turn = await filingSet(chat.draft, patch);
      setChat((c) => ({ log: [...c.log, { who: "bot", text: turn.reply }], draft: turn.draft, missing: turn.missing, garages: turn.garage_options }));
    } catch (e) {
      say({ who: "warn", text: errorMessage(e) });
    } finally {
      setBusy(false);
    }
  }

  async function file() {
    if (!chat.draft) return;
    setBusy(true);
    setFailed(null);
    try {
      const resp = await filingSubmit(chat.draft);
      setFiled({ resp, policyNo: chat.draft.policy_no ?? "" });
      resetChat();
    } catch (e) {
      setFailed(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  /** Hand everything typed so far to the manual wizard. */
  function useForm() {
    const said = chat.log.filter((m) => m.who === "you").map((m) => m.text).join(" ").trim() || text.trim();
    const policy = chat.draft?.policy_no || said.match(/MP-\d{3,5}/i)?.[0]?.toUpperCase() || "";
    let base: WizardDraft = EMPTY_DRAFT;
    try { base = { ...EMPTY_DRAFT, ...JSON.parse(sessionStorage.getItem(WIZARD_KEY) || "{}") }; } catch { /* fresh */ }
    const handoff: WizardDraft = {
      ...base,
      policyNo: base.policyNo || policy,
      description: base.description || chat.draft?.description || said,
      claimType: base.claimType || chat.draft?.claim_type || "",
      incidentDate: base.incidentDate || chat.draft?.incident_date || "",
      garageId: base.garageId || chat.draft?.garage_id || "",
    };
    sessionStorage.setItem(WIZARD_KEY, JSON.stringify(handoff));
    onUseForm();
  }

  if (filed) {
    return <Receipt filed={filed.resp} policyNo={filed.policyNo} photos={{ damage: null, driving_licence: null, rc: null }}
      onTrack={() => onTrack({ claimId: filed.resp.claim_id, policyNo: filed.policyNo })} onFileAnother={() => setFiled(null)} />;
  }

  const d = chat.draft;
  const garageName = d?.garage_id ? chat.garages.find((g) => g.garage_id === d.garage_id)?.name ?? d.garage_id : null;

  return (
    <section className="assistant" aria-labelledby="as-title">
      <div className="c-hero">
        <p className="eyebrow"><Sparkles size={14} aria-hidden /> Filing assistant</p>
        <h1 id="as-title">Just tell us <span className="accent">what happened.</span></h1>
        <p className="muted">The assistant drafts; the claim is filed through exactly the same checks as the form. Your words are sent to an AI model.</p>
      </div>

      {offline && (
        <div className="banner tone-action" role="status">
          <Bot size={20} aria-hidden />
          <div>
            <strong>The assistant isn't available right now</strong>
            <span>Nothing is lost. The form files exactly the same claim, and we'll carry over what you typed.</span>
          </div>
          <Button variant="primary" size="sm" onClick={useForm}>Continue in the form <ArrowRight size={16} aria-hidden /></Button>
        </div>
      )}

      <div className="chat card">
        <ol className="chat-log" ref={logRef} aria-live="polite" aria-label="Conversation">
          {chat.log.map((m, i) => <li key={i} className={`bubble ${m.who}`}>{m.text}</li>)}
          {busy && <li className="bubble bot typing" aria-label="Assistant is typing"><span /><span /><span /></li>}
        </ol>

        {d && (
          <div className="draft" aria-label="Draft claim">
            <p className="eyebrow">Draft so far</p>
            <dl>
              <div><dt>Policy</dt><dd className="mono">{d.policy_no ?? "—"}</dd></div>
              <div><dt>Type</dt><dd>{d.claim_type ? CLAIM_TYPE_LABELS[d.claim_type] : "—"}</dd></div>
              <div><dt>When</dt><dd>{d.incident_date ? day(d.incident_date) : "—"}</dd></div>
              <div><dt>Workshop</dt><dd>{garageName ?? "—"}</dd></div>
            </dl>
            {chat.missing.length > 0 && <p className="muted">Still needed: {chat.missing.map((m) => MISSING_LABEL[m] ?? m).join(", ")}</p>}
            <div className="chips">
              {!d.claim_type && (["accident", "theft", "flood", "glass"] as const).map((t) => (
                <button key={t} type="button" className="chip" disabled={busy} onClick={() => void chip({ claim_type: t })}>{CLAIM_TYPE_LABELS[t]}</button>
              ))}
              {!d.garage_id && chat.garages.slice(0, 4).map((g) => (
                <button key={g.garage_id} type="button" className="chip" disabled={busy} onClick={() => void chip({ garage_id: g.garage_id })}>{g.name} · {g.city}</button>
              ))}
            </div>
            {ready && <Button variant="signal" size="lg" block loading={busy} onClick={() => void file()}>File this claim</Button>}
          </div>
        )}

        {failed && <p className="error" role="alert">{failed} Your message is still in the box. Send it again when ready.</p>}

        <form className="chat-input" onSubmit={(e) => { e.preventDefault(); void send(text); }}>
          <label htmlFor="chat-text" className="sr-only">Message</label>
          <input id="chat-text" className="input" autoComplete="off" value={text} onChange={(e) => setText(e.target.value)}
            placeholder="Last night someone hit my parked car, policy MP-1006" disabled={!!offline} />
          <Button type="submit" variant="primary" aria-label="Send" loading={busy} disabled={!!offline} icon={<SendHorizonal size={18} aria-hidden />} />
        </form>
        <div className="chat-foot">
          <Button size="sm" variant="ghost" onClick={() => { resetChat(); setOffline(null); setFailed(null); }} icon={<RotateCcw size={16} aria-hidden />}>Start over</Button>
          <Button size="sm" variant="ghost" onClick={useForm}>Prefer the form?</Button>
        </div>
      </div>
    </section>
  );
}
