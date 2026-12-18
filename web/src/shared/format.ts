const inrFmt = new Intl.NumberFormat("en-IN", { maximumFractionDigits: 0 });

export const inr = (n: number | null | undefined) => `₹${inrFmt.format(Math.round(Number(n ?? 0)))}`;

/** Server timestamps are IST with no zone suffix ("2026-12-12T18:00:00"). */
export function parseIst(iso: string | null | undefined): Date | null {
  if (!iso) return null;
  const d = new Date(iso.length === 10 ? `${iso}T00:00:00+05:30` : `${iso}+05:30`);
  return Number.isNaN(d.getTime()) ? null : d;
}

export function when(iso: string | null | undefined): string {
  const d = parseIst(iso);
  if (!d) return "—";
  return d.toLocaleString("en-IN", {
    day: "numeric", month: "short", hour: "numeric", minute: "2-digit", timeZone: "Asia/Kolkata",
  });
}

export function day(iso: string | null | undefined): string {
  const d = parseIst(iso);
  if (!d) return "—";
  return d.toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: "Asia/Kolkata" });
}

/** 0 -> "<1h", 5 -> "5h", 50 -> "2d 2h", 400 -> "16d". */
export function hours(h: number): string {
  if (h < 1) return "<1h";
  if (h < 24) return `${h}h`;
  const d = Math.floor(h / 24);
  const r = h % 24;
  return d >= 7 || r === 0 ? `${d}d` : `${d}d ${r}h`;
}

export const titleCase = (s: string) => s.replace(/_/g, " ").toLowerCase().replace(/^\w/, (c) => c.toUpperCase());

export const DOC_LABELS: Record<string, string> = {
  RC: "Registration certificate (RC)",
  DRIVING_LICENCE: "Driving licence",
  REPAIR_ESTIMATE: "Repair estimate",
  PHOTOS: "Photos of the damage",
  FIR: "Police FIR copy",
  BOTH_KEYS: "Both car keys",
};
export const docLabel = (code: string) => DOC_LABELS[code] ?? titleCase(code);

export const CLAIM_TYPE_LABELS: Record<string, string> = {
  accident: "Accident", theft: "Theft", flood: "Flood", glass: "Glass",
};
