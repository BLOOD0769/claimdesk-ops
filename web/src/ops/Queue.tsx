import { forwardRef, useEffect } from "react";
import { CircleCheck, Inbox, SearchX, Timer } from "lucide-react";
import type { ClaimQueue, QueueClaim } from "@shared/api/types";
import type { AsyncState } from "@shared/hooks";
import { Button, EmptyState, ErrorState, Skeleton, StatusPill } from "@shared/ui";
import { hours, inr } from "@shared/format";
import type { Bucket } from "./App";

interface Props {
  state: AsyncState<ClaimQueue> & { reload: () => void };
  claims: QueueClaim[];
  selected: string;
  onSelect: (id: string) => void;
  filtered: boolean;
  bucket: Bucket;
  onClearFilters: () => void;
  onShowAll: () => void;
}

const OWNER_LABEL = { ops: "Us", settlement: "Us · settle", customer: "Customer", garage: "Workshop", closed: "Closed" } as const;

export const Queue = forwardRef<HTMLDivElement, Props>(function Queue(
  { state, claims, selected, onSelect, filtered, bucket, onClearFilters, onShowAll }, ref,
) {
  // Keep the selected row in view when it changes (keyboard or deep link).
  useEffect(() => {
    if (!selected) return;
    document.getElementById(`q-${selected}`)?.scrollIntoView({ block: "nearest" });
  }, [selected, claims.length]);

  if (state.status === "error" && !state.data) {
    return <section className="queue" id="queue"><ErrorState error={state.error} onRetry={state.reload} title="Queue didn't load" /></section>;
  }
  if (!state.data) {
    return (
      <section className="queue" id="queue" aria-busy="true" aria-label="Loading queue">
        {Array.from({ length: 9 }, (_, i) => (
          <div key={i} className="q-row skeleton-row"><Skeleton w="38%" h={14} /><Skeleton w="80%" h={12} /></div>
        ))}
      </section>
    );
  }

  return (
    <section className="queue" id="queue" aria-label="Claims queue">
      {state.status === "error" && (
        <div className="banner tone-risk q-banner" role="alert">
          <span>Refresh failed. Showing the last loaded queue.</span>
          <Button size="sm" onClick={state.reload}>Retry</Button>
        </div>
      )}
      {!claims.length ? (
        filtered ? (
          <EmptyState title="No claims match" icon={<SearchX aria-hidden />} action={<Button onClick={onClearFilters}>Clear search & filters</Button>}>
            Try a claim ID like CL-0117, a policy number, a first name or a registration.
          </EmptyState>
        ) : bucket === "needs" ? (
          <EmptyState title="Nothing needs us right now" icon={<CircleCheck aria-hidden />} action={<Button onClick={onShowAll}>Show every claim</Button>}>
            Every open claim is waiting on a customer or a workshop.
          </EmptyState>
        ) : (
          <EmptyState title="This view is empty" icon={<Inbox aria-hidden />} action={<Button onClick={onShowAll}>Show every claim</Button>} />
        )
      ) : (
        <div
          ref={ref} className="q-list" role="listbox" tabIndex={0} aria-label="Claims, use j and k or arrow keys to move"
          aria-activedescendant={selected ? `q-${selected}` : undefined}
          onKeyDown={(e) => {
            if (e.key === "Enter" && selected) {
              e.preventDefault();
              document.querySelector<HTMLElement>(".case")?.focus();
            }
          }}
        >
          {claims.map((c) => {
            const a = c.attention;
            const sla = a.sla;
            return (
              <div
                key={c.claim_id} id={`q-${c.claim_id}`} role="option" aria-selected={c.claim_id === selected}
                className="q-row" data-level={a.level} onClick={() => onSelect(c.claim_id)}
              >
                <div className="q-line1">
                  <span className="q-id mono">{c.claim_id}</span>
                  <span className="q-who">{c.holder_first_name} · {c.make_model}</span>
                  <span className={`q-wait num ${sla?.breached ? "hot" : sla && sla.remaining_hours <= 12 ? "warm" : ""}`}
                    title={sla ? `SLA ${sla.limit_hours}h${sla.breached ? " · breached" : ` · ${sla.remaining_hours}h left`}` : "Time in this status"}>
                    <Timer size={13} aria-hidden /> {hours(a.waiting_hours)}
                  </span>
                </div>
                <div className="q-line2">
                  <StatusPill status={c.status} />
                  <span className="q-why">{a.headline}</span>
                </div>
                <div className="q-line3">
                  <span className={`owner owner-${a.owner}`}>{OWNER_LABEL[a.owner]}</span>
                  {c.triage?.rule && <span className="rule mono">{c.triage.rule}</span>}
                  {a.reasons.length > 1 && <span className="more">+{a.reasons.length - 1} more</span>}
                  <span className="q-money num">
                    {c.payout_source === "none" ? <span className="muted">unpriced</span>
                      : <>{inr(c.approved_amount_inr ?? c.estimated_payable_inr)}<span className="src">{c.payout_source === "garage_estimate" ? "workshop" : c.payout_source === "insured_value" ? "IDV" : "filed"}</span></>}
                  </span>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
});
