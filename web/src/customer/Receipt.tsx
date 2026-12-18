import { useEffect, useRef, useState } from "react";
import { ArrowRight, Plus, Share2 } from "lucide-react";
import { getCustomerClaim, uploadPhoto } from "@shared/api/endpoints";
import { errorMessage } from "@shared/api/client";
import type { CustomerClaim, FiledClaim, PhotoKind } from "@shared/api/types";
import { nextAction } from "@shared/claim/journey";
import { Button, ClaimId, Skeleton, StatusPill, useToast } from "@shared/ui";
import { CLAIM_TYPE_LABELS, day, docLabel } from "@shared/format";

const KIND_LABEL: Record<PhotoKind, string> = { damage: "Damage photo", driving_licence: "Driving licence", rc: "RC" };
type Upload = { kind: PhotoKind; file: File; progress: number; error?: string; done?: boolean };

interface Props {
  filed: FiledClaim;
  policyNo: string;
  photos: Record<PhotoKind, File | null>;
  onTrack: () => void;
  onFileAnother: () => void;
}

export function Receipt({ filed, policyNo, photos, onTrack, onFileAnother }: Props) {
  const toast = useToast();
  const [claim, setClaim] = useState<CustomerClaim | null>(null);
  const [uploads, setUploads] = useState<Upload[]>(() =>
    (Object.entries(photos) as [PhotoKind, File | null][])
      .filter(([, f]) => f).map(([kind, file]) => ({ kind, file: file!, progress: 0 })));
  const started = useRef(false);
  const titleRef = useRef<HTMLHeadingElement>(null);

  useEffect(() => { titleRef.current?.focus(); }, []);

  async function runUpload(u: Upload) {
    setUploads((xs) => xs.map((x) => (x.kind === u.kind ? { ...x, error: undefined, progress: 0.02 } : x)));
    try {
      await uploadPhoto(filed.claim_id, u.kind, u.file, (p) =>
        setUploads((xs) => xs.map((x) => (x.kind === u.kind ? { ...x, progress: p } : x))));
      setUploads((xs) => xs.map((x) => (x.kind === u.kind ? { ...x, progress: 1, done: true } : x)));
    } catch (e) {
      setUploads((xs) => xs.map((x) => (x.kind === u.kind ? { ...x, error: errorMessage(e) } : x)));
    }
  }

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    (async () => {
      for (const u of uploads) await runUpload(u);
      try { setClaim(await getCustomerClaim(filed.claim_id, policyNo)); } catch { /* receipt still stands */ }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const next = claim ? nextAction(claim) : null;
  const shareText = `My ClaimDesk claim ${filed.claim_id}${next ? `: ${next.title}` : ""}`;

  async function share() {
    try {
      if (navigator.share) { await navigator.share({ title: `Claim ${filed.claim_id}`, text: shareText }); return; }
      await navigator.clipboard.writeText(shareText);
      toast("Claim details copied. Paste them anywhere.");
    } catch { /* user cancelled share */ }
  }

  return (
    <section className="receipt-wrap" aria-labelledby="receipt-title">
      <div className="receipt pop">
        <div className="receipt-head">
          <span className="stamp" aria-hidden>Filed</span>
          <p className="eyebrow">Claim receipt</p>
          <h1 id="receipt-title" ref={titleRef} tabIndex={-1}>You're covered from here.</h1>
        </div>

        <div className="receipt-id">
          <span className="muted">Claim ID: keep it handy</span>
          <ClaimId id={filed.claim_id} copy className="ticket-xl" />
        </div>

        <div className="perf" aria-hidden />

        <dl className="receipt-rows">
          <div><dt>Status</dt><dd><StatusPill status={filed.status} audience="customer" /></dd></div>
          {claim && <div><dt>Car</dt><dd>{claim.policy.make_model} · <span className="mono">{claim.policy.reg_no}</span></dd></div>}
          {claim && <div><dt>Claim</dt><dd>{CLAIM_TYPE_LABELS[claim.claim_type]} · {day(claim.incident_date)}</dd></div>}
          {claim && <div><dt>Workshop</dt><dd>{claim.garage.name}, {claim.garage.city}</dd></div>}
          {filed.missing_documents.length > 0 && (
            <div><dt>Still to send</dt><dd>{filed.missing_documents.map(docLabel).join(", ")}</dd></div>
          )}
        </dl>

        {uploads.length > 0 && (
          <ul className="upload-list" aria-label="Photo uploads">
            {uploads.map((u) => (
              <li key={u.kind} data-done={u.done || undefined}>
                <span>{KIND_LABEL[u.kind]}</span>
                {u.error ? (
                  <span className="up-err" role="alert">{u.error} <Button size="sm" onClick={() => void runUpload(u)}>Retry</Button></span>
                ) : (
                  <span className="progress" role="progressbar" aria-label={`${KIND_LABEL[u.kind]} upload`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(u.progress * 100)}>
                    <span style={{ transform: `scaleX(${u.progress})` }} />
                  </span>
                )}
                <span className="num up-pct">{u.done ? "Sent" : `${Math.round(u.progress * 100)}%`}</span>
              </li>
            ))}
          </ul>
        )}

        <div className="receipt-next" data-actor={next?.actor}>
          <p className="eyebrow">What happens next</p>
          {next ? (<><strong>{next.title}</strong><p>{next.body}</p></>) : (<><Skeleton h={20} w="70%" /><Skeleton h={14} /></>)}
        </div>

        <div className="receipt-actions">
          <Button variant="primary" size="lg" block onClick={onTrack}>Track this claim <ArrowRight size={18} aria-hidden /></Button>
          <div className="row">
            <Button onClick={() => void share()} icon={<Share2 size={18} aria-hidden />}>Share</Button>
            <Button variant="ghost" onClick={onFileAnother} icon={<Plus size={18} aria-hidden />}>File another</Button>
          </div>
        </div>
      </div>
    </section>
  );
}
