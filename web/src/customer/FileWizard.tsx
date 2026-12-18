import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  ArrowLeft, ArrowRight, Car, CheckCircle2, CloudRain, MapPin, PanelTop,
  Search, ShieldCheck, Siren, Wrench,
} from "lucide-react";
import { getGarages, getHealth, getMeta, fileClaim, lookupPolicy } from "@shared/api/endpoints";
import { ApiError } from "@shared/api/client";
import type { FiledClaim, PhotoKind, Policy } from "@shared/api/types";
import { useAsync, useStoredState } from "@shared/hooks";
import { ActionError, Button, EmptyState, ErrorState, Field, Skeleton } from "@shared/ui";
import { CLAIM_TYPE_LABELS, day, docLabel } from "@shared/format";
import { PhotoPicker } from "./PhotoPicker";
import { Receipt } from "./Receipt";
import type { TrackTarget } from "./App";

const STEPS = ["Your policy", "What happened", "Workshop", "Documents", "Check & file"];

const TYPES = [
  { key: "accident", icon: Car, blurb: "Collision or damage, driving or parked" },
  { key: "theft", icon: Siren, blurb: "The car was stolen" },
  { key: "flood", icon: CloudRain, blurb: "Water damage from flooding or storms" },
  { key: "glass", icon: PanelTop, blurb: "Windscreen or windows only" },
] as const;

const CAUSES: [string, string][] = [
  ["collision", "Collision or impact"], ["fire", "Fire"], ["flood", "Flood or water"],
  ["glass", "Glass damage"], ["mechanical_breakdown", "Mechanical or electrical breakdown"],
  ["wear_and_tear", "Wear and tear"], ["other", "Something else"],
];
const CAUSE_FOR_TYPE: Record<string, string> = { accident: "collision", theft: "other", flood: "flood", glass: "glass" };

export interface WizardDraft {
  step: number;
  policyNo: string;
  regNo: string;
  policy: Policy | null;
  claimType: string;
  incidentDate: string;
  description: string;
  cause: string;
  licence: boolean;
  noAlcohol: boolean;
  notCommercial: boolean;
  garageId: string;
  garageFilter: string;
  docs: string[];
}

export const EMPTY_DRAFT: WizardDraft = {
  step: 0, policyNo: "", regNo: "", policy: null, claimType: "", incidentDate: "",
  description: "", cause: "collision", licence: true, noAlcohol: true, notCommercial: true,
  garageId: "", garageFilter: "", docs: [],
};
export const WIZARD_KEY = "cd.customer.wizard";

type Errors = Partial<Record<keyof WizardDraft | "lookup", string>>;
const PHOTO_SPECS: { kind: PhotoKind; title: string; hint: string }[] = [
  { kind: "damage", title: "Photo of the damage", hint: "Goes to the officer and the workshop. Speeds up pricing." },
  { kind: "driving_licence", title: "Driving licence", hint: "Officer only. The workshop never sees it." },
  { kind: "rc", title: "Registration certificate (RC)", hint: "Officer only. Proves the vehicle details." },
];

export function FileWizard({ onTrack }: { onTrack: (t: TrackTarget) => void }) {
  const [d, setD, clearDraft] = useStoredState<WizardDraft>(WIZARD_KEY, EMPTY_DRAFT);
  const [errors, setErrors] = useState<Errors>({});
  const [photos, setPhotos] = useState<Record<PhotoKind, File | null>>({ damage: null, driving_licence: null, rc: null });
  const [filed, setFiled] = useStoredState<{ resp: FiledClaim; policyNo: string } | null>("cd.customer.filed", null);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<unknown>(null);
  const [lookingUp, setLookingUp] = useState(false);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const formRef = useRef<HTMLFormElement>(null);

  const set = <K extends keyof WizardDraft>(k: K, v: WizardDraft[K]) => {
    setD((cur) => ({ ...cur, [k]: v }));
    if (errors[k]) setErrors((e) => ({ ...e, [k]: undefined }));
  };

  const meta = useAsync(() => getMeta(), []);
  const health = useAsync(() => getHealth(), []);
  const garages = useAsync(() => getGarages(), []);
  const today = health.data?.today;

  useEffect(() => { headingRef.current?.focus(); }, [d.step]);

  if (filed) {
    return (
      <Receipt
        filed={filed.resp} policyNo={filed.policyNo} photos={photos}
        onTrack={() => onTrack({ claimId: filed.resp.claim_id, policyNo: filed.policyNo })}
        onFileAnother={() => { setFiled(null); setPhotos({ damage: null, driving_licence: null, rc: null }); }}
      />
    );
  }

  const focusFirstError = () => requestAnimationFrame(() => {
    formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  });

  function validate(step: number): Errors {
    const e: Errors = {};
    if (step === 0) {
      if (!d.policyNo.trim()) e.policyNo = "Enter your policy number. It looks like MP-1006.";
      if (!d.regNo.trim()) e.regNo = "Enter the registration printed on your RC.";
      if (d.policyNo.trim() && d.regNo.trim() && !d.policy) e.lookup = "Tap “Find my policy” so we can confirm it's yours.";
    }
    if (step === 1) {
      if (!d.claimType) e.claimType = "Pick the option that best matches.";
      if (!d.incidentDate) e.incidentDate = "When did it happen? Pick the date.";
      else if (today && d.incidentDate > today) e.incidentDate = `The date can't be after today (${day(today)}).`;
      if (d.description.trim().length < 8) e.description = "A sentence about what happened helps the officer and the workshop.";
    }
    if (step === 2 && !d.garageId) e.garageId = "Choose where the car will be repaired.";
    return e;
  }

  function next() {
    const e = validate(d.step);
    setErrors(e);
    if (Object.values(e).some(Boolean)) { focusFirstError(); return; }
    set("step", Math.min(d.step + 1, STEPS.length - 1));
  }

  async function findPolicy() {
    const e: Errors = {};
    if (!d.policyNo.trim()) e.policyNo = "Enter your policy number. It looks like MP-1006.";
    if (!d.regNo.trim()) e.regNo = "Enter the registration printed on your RC.";
    if (e.policyNo || e.regNo) { setErrors(e); focusFirstError(); return; }
    setLookingUp(true);
    setErrors({});
    try {
      const policy = await lookupPolicy(d.policyNo.trim(), d.regNo.trim());
      setD((cur) => ({ ...cur, policy, policyNo: policy.policy_no, regNo: policy.reg_no }));
    } catch (err) {
      setD((cur) => ({ ...cur, policy: null }));
      setErrors({ lookup: err instanceof ApiError && err.status === 404 ? "not_found" : (err as Error).message });
    } finally {
      setLookingUp(false);
    }
  }

  async function submit() {
    if (!d.policy) { set("step", 0); return; }
    setSubmitting(true);
    setSubmitError(null);
    try {
      const resp = await fileClaim({
        policy_no: d.policy.policy_no,
        reg_no: d.policy.reg_no,
        claim_type: d.claimType,
        incident_date: d.incidentDate,
        garage_id: d.garageId,
        description: d.description.trim(),
        declarations: {
          driver_had_valid_licence: d.licence,
          alcohol_involved: !d.noAlcohol,
          commercial_use: !d.notCommercial,
          cause: d.cause,
        },
        documents_submitted: d.docs,
        // Customers describe; the workshop prices the repair.
        estimate: [],
      });
      setFiled({ resp, policyNo: d.policy.policy_no });
      clearDraft();
    } catch (err) {
      setSubmitError(err);
    } finally {
      setSubmitting(false);
    }
  }

  const required = (d.claimType && meta.data?.required_documents[d.claimType]) || [];
  const garage = garages.data?.find((g) => g.garage_id === d.garageId);

  return (
    <section className="wizard" aria-labelledby="wiz-title">
      <div className="c-hero">
        <p className="eyebrow">New claim · about 2 minutes</p>
        <h1 id="wiz-title">Sorry about the car. <span className="accent">Let's get it fixed.</span></h1>
      </div>

      <ol className="stepper" aria-label="Progress">
        {STEPS.map((s, i) => (
          <li key={s} data-state={i < d.step ? "done" : i === d.step ? "current" : "todo"} aria-current={i === d.step ? "step" : undefined}>
            <span className="dot">{i < d.step ? <CheckCircle2 size={16} aria-hidden /> : i + 1}</span>
            <span className="lbl">{s}</span>
          </li>
        ))}
      </ol>

      <form ref={formRef} className="card wiz-card" noValidate onSubmit={(e) => { e.preventDefault(); if (d.step === STEPS.length - 1) void submit(); else next(); }}>
        <h2 ref={headingRef} tabIndex={-1} className="wiz-h">
          <span className="muted mono">{d.step + 1}/{STEPS.length}</span> {STEPS[d.step]}
        </h2>

        {d.step === 0 && (
          <div className="stack rise" key="s0">
            <p className="muted">Both are on your policy document. Claims can only be filed on policies we've issued.</p>
            <Field label="Policy number" required error={errors.policyNo} hint="Example: MP-1006">
              {(a) => <input {...a} className="input mono" autoComplete="off" autoCapitalize="characters" value={d.policyNo}
                onChange={(e) => { set("policyNo", e.target.value); set("policy", null); }} />}
            </Field>
            <Field label="Vehicle registration" required error={errors.regNo} hint="Example: KA-03-LM-4321">
              {(a) => <input {...a} className="input mono" autoComplete="off" autoCapitalize="characters" value={d.regNo}
                onChange={(e) => { set("regNo", e.target.value); set("policy", null); }} />}
            </Field>
            {!d.policy && (
              <Button onClick={() => void findPolicy()} loading={lookingUp} icon={<Search size={18} aria-hidden />}>Find my policy</Button>
            )}
            {errors.lookup === "not_found" && (
              <div className="banner tone-risk" role="alert">
                <div>
                  <strong>We couldn't match that policy and registration</strong>
                  <span>Check both against your policy document; they must match exactly. New to us? You need a policy before you can claim. Your car is registered when you buy one.</span>
                </div>
              </div>
            )}
            {errors.lookup && errors.lookup !== "not_found" && (
              <ActionError error={new Error(errors.lookup)} onRetry={() => void findPolicy()} />
            )}
            {d.policy && (
              <div className="policy-card pop" role="status">
                <ShieldCheck size={28} aria-hidden />
                <div>
                  <strong>{d.policy.holder_first_name}'s {d.policy.make_model}</strong>
                  <span className="mono">{d.policy.policy_no} · {d.policy.reg_no}</span>
                  <span className="muted">Covered {day(d.policy.start_date)} to {day(d.policy.end_date)}{d.policy.zero_dep_addon ? " · zero-depreciation add-on" : ""}</span>
                </div>
              </div>
            )}
          </div>
        )}

        {d.step === 1 && (
          <div className="stack rise" key="s1">
            <fieldset className="type-grid" aria-describedby={errors.claimType ? "type-err" : undefined}>
              <legend className="field-label">What kind of loss?</legend>
              {TYPES.map(({ key, icon: Icon, blurb }) => (
                <label key={key} className="type-card" data-selected={d.claimType === key || undefined}>
                  <input type="radio" name="claimType" value={key} checked={d.claimType === key}
                    aria-invalid={errors.claimType ? true : undefined}
                    onChange={() => { set("claimType", key); set("cause", CAUSE_FOR_TYPE[key]); set("docs", []); }} />
                  <Icon size={26} aria-hidden />
                  <strong>{CLAIM_TYPE_LABELS[key]}</strong>
                  <span>{blurb}</span>
                </label>
              ))}
            </fieldset>
            {errors.claimType && <p className="error" id="type-err" role="alert">{errors.claimType}</p>}
            <Field label="Date of the incident" required error={errors.incidentDate}>
              {(a) => <input {...a} type="date" className="input" max={today} value={d.incidentDate} onChange={(e) => set("incidentDate", e.target.value)} />}
            </Field>
            <Field label="What happened, in your own words" required error={errors.description}
              hint="For example: reversed into a pole in a mall car park; the rear bumper cracked.">
              {(a) => <textarea {...a} className="textarea" rows={3} value={d.description} onChange={(e) => set("description", e.target.value)} />}
            </Field>
            <Field label="Main cause">
              {(a) => (
                <select {...a} className="select" value={d.cause} onChange={(e) => set("cause", e.target.value)}>
                  {CAUSES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                </select>
              )}
            </Field>
            <fieldset className="decl">
              <legend className="field-label">A few honest declarations</legend>
              <Toggle checked={d.licence} onChange={(v) => set("licence", v)}>The driver had a valid driving licence</Toggle>
              <Toggle checked={d.noAlcohol} onChange={(v) => set("noAlcohol", v)}>No alcohol or drugs were involved</Toggle>
              <Toggle checked={d.notCommercial} onChange={(v) => set("notCommercial", v)}>The car wasn't used commercially (like a taxi)</Toggle>
            </fieldset>
          </div>
        )}

        {d.step === 2 && (
          <div className="stack rise" key="s2">
            <p className="muted"><span className="pill tone-approved">Cashless</span> workshops bill us directly. Anywhere else, you pay and we reimburse.</p>
            <Field label="Search by city or name">
              {(a) => <input {...a} className="input" type="search" placeholder="Bengaluru, Pune…" value={d.garageFilter} onChange={(e) => set("garageFilter", e.target.value)} />}
            </Field>
            {errors.garageId && <p className="error" role="alert">{errors.garageId}</p>}
            <GarageList state={garages} filter={d.garageFilter} selected={d.garageId} invalid={!!errors.garageId}
              onSelect={(id) => set("garageId", id)} onClearFilter={() => set("garageFilter", "")} />
          </div>
        )}

        {d.step === 3 && (
          <div className="stack rise" key="s3">
            <p className="muted">Tick what you already have. Anything missing goes on your tracker so you know exactly what to send.</p>
            {meta.status === "error" && !meta.data ? <ErrorState error={meta.error} onRetry={meta.reload} /> : (
              <fieldset className="doc-checks">
                <legend className="field-label">Documents for a {CLAIM_TYPE_LABELS[d.claimType]?.toLowerCase()} claim</legend>
                {!meta.data && [0, 1, 2].map((i) => <Skeleton key={i} h={52} />)}
                {required.map((doc) => (
                  <label key={doc} className="doc-check">
                    <input type="checkbox" checked={d.docs.includes(doc)}
                      onChange={(e) => set("docs", e.target.checked ? [...d.docs, doc] : d.docs.filter((x) => x !== doc))} />
                    <span>{docLabel(doc)}</span>
                  </label>
                ))}
              </fieldset>
            )}
            <div className="field-label">Photos <span className="muted">(optional, uploaded after filing)</span></div>
            {PHOTO_SPECS.map((p) => (
              <PhotoPicker key={p.kind} {...p} file={photos[p.kind]} onChange={(f) => setPhotos((cur) => ({ ...cur, [p.kind]: f }))} />
            ))}
          </div>
        )}

        {d.step === 4 && (
          <div className="stack rise" key="s4">
            <dl className="review">
              <ReviewRow label="Policy" onEdit={() => set("step", 0)}>
                {d.policy?.holder_first_name}'s {d.policy?.make_model} · <span className="mono">{d.policy?.reg_no}</span>
              </ReviewRow>
              <ReviewRow label="What happened" onEdit={() => set("step", 1)}>
                {CLAIM_TYPE_LABELS[d.claimType]} on {day(d.incidentDate)}: “{d.description.trim()}”
              </ReviewRow>
              <ReviewRow label="Workshop" onEdit={() => set("step", 2)}>
                {garage ? `${garage.name}, ${garage.city}${garage.network ? " · cashless" : ""}` : d.garageId}
              </ReviewRow>
              <ReviewRow label="Documents" onEdit={() => set("step", 3)}>
                {d.docs.length ? d.docs.map(docLabel).join(", ") : "None yet"}
                {required.length > d.docs.length && <span className="muted"> · {required.length - d.docs.filter((x) => required.includes(x)).length} to send later</span>}
              </ReviewRow>
              <ReviewRow label="Photos" onEdit={() => set("step", 3)}>
                {Object.values(photos).filter(Boolean).length || "No"} photo{Object.values(photos).filter(Boolean).length === 1 ? "" : "s"}
              </ReviewRow>
            </dl>
            <div className="note-box">
              <Wrench size={20} aria-hidden />
              <p>No prices needed. Your workshop sends us a verified repair estimate and your payout is worked out from it.</p>
            </div>
            {submitError != null && (
              <ActionError error={submitError} onRetry={() => void submit()} onDismiss={() => setSubmitError(null)} />
            )}
          </div>
        )}

        <div className="wiz-nav">
          {d.step > 0 && (
            <Button variant="ghost" onClick={() => set("step", d.step - 1)} icon={<ArrowLeft size={18} aria-hidden />}>Back</Button>
          )}
          {d.step < STEPS.length - 1 ? (
            <Button type="submit" variant="primary" size="lg" className="grow">Continue <ArrowRight size={18} aria-hidden /></Button>
          ) : (
            <Button type="submit" variant="signal" size="lg" className="grow" loading={submitting}>
              {submitting ? "Filing your claim…" : "File my claim"}
            </Button>
          )}
        </div>
      </form>
    </section>
  );
}

function Toggle({ checked, onChange, children }: { checked: boolean; onChange: (v: boolean) => void; children: ReactNode }) {
  return (
    <label className="toggle">
      <input type="checkbox" role="switch" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span className="track" aria-hidden><span className="knob" /></span>
      <span>{children}</span>
    </label>
  );
}

function ReviewRow({ label, children, onEdit }: { label: string; children: ReactNode; onEdit: () => void }) {
  return (
    <div className="review-row">
      <dt>{label}</dt>
      <dd>{children}</dd>
      <button type="button" className="btn btn-sm btn-ghost" onClick={onEdit} aria-label={`Edit ${label.toLowerCase()}`}>Edit</button>
    </div>
  );
}

function GarageList({ state, filter, selected, invalid, onSelect, onClearFilter }: {
  state: ReturnType<typeof useAsync<Awaited<ReturnType<typeof getGarages>>>>;
  filter: string; selected: string; invalid: boolean;
  onSelect: (id: string) => void; onClearFilter: () => void;
}) {
  const list = useMemo(() => {
    const f = filter.trim().toLowerCase();
    return (state.data ?? [])
      .filter((g) => !f || g.city.toLowerCase().includes(f) || g.name.toLowerCase().includes(f))
      .sort((a, b) => Number(b.network) - Number(a.network));
  }, [state.data, filter]);

  if (state.status === "error" && !state.data) return <ErrorState error={state.error} onRetry={state.reload} title="Couldn't load workshops" />;
  if (!state.data) return <div className="stack">{[0, 1, 2, 3].map((i) => <Skeleton key={i} h={64} r={12} />)}</div>;
  if (!list.length) {
    return <EmptyState title={`No workshops match “${filter}”`} icon={<MapPin aria-hidden />}
      action={<Button onClick={onClearFilter}>Show all workshops</Button>}>Try a nearby city, or clear the search.</EmptyState>;
  }
  return (
    <div className="garage-list" role="radiogroup" aria-label="Workshop" aria-invalid={invalid || undefined}>
      {list.map((g) => (
        <label key={g.garage_id} className="garage-opt" data-selected={selected === g.garage_id || undefined}>
          <input type="radio" name="garage" value={g.garage_id} checked={selected === g.garage_id} onChange={() => onSelect(g.garage_id)}
            aria-invalid={invalid || undefined} />
          <span className="g-text"><strong>{g.name}</strong><span className="muted"><MapPin size={14} aria-hidden /> {g.city}</span></span>
          {g.network ? <span className="pill tone-approved">Cashless</span>
            : <span className="pill tone-closed">Pay & claim</span>}
        </label>
      ))}
    </div>
  );
}
