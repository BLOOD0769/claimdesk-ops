// Common form, status and state components for all three portals.
import {
  createContext, useCallback, useContext, useEffect, useId, useRef, useState,
  type ButtonHTMLAttributes, type ReactNode,
} from "react";
import { AlertTriangle, Check, Copy, Inbox, Loader2, RotateCw, WifiOff } from "lucide-react";
import { statusInfo } from "../claim/status";
import { ApiError } from "../api/client";

// ---------------------------------------------------------------- Button
type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: "primary" | "signal" | "ghost" | "danger" | "default";
  size?: "sm" | "md" | "lg";
  block?: boolean;
  loading?: boolean;
  icon?: ReactNode;
};

export function Button({ variant = "default", size = "md", block, loading, icon, children, className = "", disabled, ...rest }: ButtonProps) {
  const cls = ["btn", variant !== "default" && `btn-${variant}`, size !== "md" && `btn-${size}`, block && "btn-block", className]
    .filter(Boolean).join(" ");
  return (
    <button type="button" className={cls} disabled={disabled || loading} aria-busy={loading || undefined} {...rest}>
      {loading ? <Loader2 size={18} className="spin" aria-hidden /> : icon}
      {children}
    </button>
  );
}

// ---------------------------------------------------------------- StatusPill
export function StatusPill({ status, audience = "ops" }: { status: string; audience?: "ops" | "customer" }) {
  const info = statusInfo(status);
  const tone = audience === "customer" ? info.customerTone ?? info.tone : info.tone;
  const Icon = info.icon;
  return (
    <span className={`pill tone-${tone}`} data-status={status}>
      <Icon aria-hidden strokeWidth={2.4} />
      {audience === "customer" ? info.customer : info.ops}
    </span>
  );
}

// ---------------------------------------------------------------- ClaimId
export function ClaimId({ id, copy = false, className = "" }: { id: string; copy?: boolean; className?: string }) {
  const [copied, setCopied] = useState(false);
  if (!copy) return <span className={`ticket ${className}`}>{id}</span>;
  return (
    <button
      type="button" className={`ticket ticket-copy ${className}`}
      aria-label={copied ? `Claim ID ${id} copied` : `Copy claim ID ${id}`}
      onClick={() => {
        navigator.clipboard?.writeText(id).catch(() => undefined);
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1600);
      }}
    >
      {id}
      {copied ? <Check size={14} aria-hidden /> : <Copy size={14} aria-hidden />}
    </button>
  );
}

// ---------------------------------------------------------------- Field
interface FieldProps {
  label: string;
  hint?: ReactNode;
  error?: string | null;
  required?: boolean;
  className?: string;
  /** Stable id for the control (for focus management); defaults to a generated one. */
  id?: string;
  children: (a11y: { id: string; "aria-describedby"?: string; "aria-invalid"?: boolean; "aria-required"?: boolean }) => ReactNode;
}

export function Field({ label, hint, error, required, className = "", id: fixedId, children }: FieldProps) {
  const autoId = useId();
  const id = fixedId ?? autoId;
  const hintId = hint ? `${id}-hint` : undefined;
  const errId = error ? `${id}-err` : undefined;
  const describedBy = [errId, hintId].filter(Boolean).join(" ") || undefined;
  return (
    <div className={`field ${className}`}>
      <label htmlFor={id}>{label}{required && <span aria-hidden className="req"> *</span>}</label>
      {children({ id, "aria-describedby": describedBy, "aria-invalid": error ? true : undefined, "aria-required": required || undefined })}
      {error && <p className="error" id={errId} role="alert"><AlertTriangle size={16} aria-hidden />{error}</p>}
      {hint && <p className="hint" id={hintId}>{hint}</p>}
    </div>
  );
}

// ---------------------------------------------------------------- loading / empty / error
export function Skeleton({ w = "100%", h = 16, r }: { w?: string | number; h?: number; r?: number }) {
  return <span className="skeleton" aria-hidden style={{ display: "block", width: w, height: h, borderRadius: r }} />;
}

export function EmptyState({ title, children, action, icon }: { title: string; children?: ReactNode; action?: ReactNode; icon?: ReactNode }) {
  return (
    <div className="state" role="status">
      <div className="state-icon">{icon ?? <Inbox aria-hidden />}</div>
      <h3>{title}</h3>
      {children && <p>{children}</p>}
      {action}
    </div>
  );
}

export function ErrorState({ error, onRetry, title }: { error: unknown; onRetry?: () => void; title?: string }) {
  const offline = error instanceof ApiError && error.status === 0;
  const message = error instanceof Error ? error.message : "Something went wrong.";
  return (
    <div className="state state-error" role="alert">
      <div className="state-icon">{offline ? <WifiOff aria-hidden /> : <AlertTriangle aria-hidden />}</div>
      <h3>{title ?? (offline ? "You're offline from ClaimDesk" : "That didn't load")}</h3>
      <p>{message}</p>
      {onRetry && <Button onClick={onRetry} icon={<RotateCw size={18} aria-hidden />}>Try again</Button>}
    </div>
  );
}

/** Inline error for a failed action, with retry when retrying can help. */
export function ActionError({ error, onRetry, onDismiss }: { error: unknown; onRetry?: () => void; onDismiss?: () => void }) {
  const recoverable = !(error instanceof ApiError) || error.recoverable;
  const message = error instanceof Error ? error.message : String(error);
  return (
    <div className="banner tone-risk" role="alert">
      <AlertTriangle size={18} aria-hidden />
      <div>
        <strong>{recoverable ? "Not sent yet. Your entries are safe" : "Please check this"}</strong>
        <span>{message}</span>
      </div>
      {recoverable && onRetry && <Button size="sm" onClick={onRetry} icon={<RotateCw size={16} aria-hidden />}>Retry</Button>}
      {!recoverable && onDismiss && <Button size="sm" variant="ghost" onClick={onDismiss}>Dismiss</Button>}
    </div>
  );
}

// ---------------------------------------------------------------- toast
interface ToastItem { id: number; text: string; error?: boolean }
const ToastCtx = createContext<(text: string, opts?: { error?: boolean }) => void>(() => undefined);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);
  const next = useRef(1);
  const push = useCallback((text: string, opts?: { error?: boolean }) => {
    const id = next.current++;
    setItems((xs) => [...xs.slice(-2), { id, text, error: opts?.error }]);
    window.setTimeout(() => setItems((xs) => xs.filter((x) => x.id !== id)), opts?.error ? 6000 : 3800);
  }, []);
  return (
    <ToastCtx.Provider value={push}>
      {children}
      <div className="toast-region" aria-live="polite" aria-atomic="false">
        {items.map((t) => (
          <div key={t.id} className={`toast ${t.error ? "error" : ""}`} role={t.error ? "alert" : "status"}>
            {t.error ? <AlertTriangle size={18} aria-hidden /> : <Check size={18} aria-hidden />}
            {t.text}
          </div>
        ))}
      </div>
    </ToastCtx.Provider>
  );
}
export const useToast = () => useContext(ToastCtx);

// ---------------------------------------------------------------- Logo
/** The ClaimDesk mark: a claim ticket with a notch and a tick. */
export function Logo({ size = 32, label = true, sub }: { size?: number; label?: boolean; sub?: string }) {
  return (
    <span className="logo">
      <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden>
        <path d="M6 3h20a3 3 0 0 1 3 3v7a3 3 0 0 0 0 6v7a3 3 0 0 1-3 3H6a3 3 0 0 1-3-3v-7a3 3 0 0 0 0-6V6a3 3 0 0 1 3-3Z" fill="var(--ink-950)" />
        <path d="M10.5 16.5l3.6 3.6 7.6-8.2" fill="none" stroke="var(--marigold)" strokeWidth="3.2" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
      {label && (
        <span className="logo-words">
          <span className="logo-name">ClaimDesk</span>
          {sub && <span className="logo-sub">{sub}</span>}
        </span>
      )}
    </span>
  );
}

// ---------------------------------------------------------------- Money
export function Money({ value, className = "" }: { value: number | null | undefined; className?: string }) {
  return <span className={`num ${className}`}>₹{new Intl.NumberFormat("en-IN").format(Math.round(Number(value ?? 0)))}</span>;
}

// ---------------------------------------------------------------- focus helper
/** Move focus to an element when `when` flips true (route/step changes). */
export function useFocusOn<T extends HTMLElement>(when: unknown) {
  const ref = useRef<T>(null);
  useEffect(() => { if (when) ref.current?.focus(); }, [when]);
  return ref;
}
