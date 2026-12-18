// The one vocabulary for claim states across all three portals.
// Ops sees the precise status; customers see plain words. Every state has
// a tone (colour family) AND an icon AND a label — never colour alone.
import {
  Archive, BadgeCheck, Banknote, FileQuestion, Gavel, Hourglass, Inbox, Scale,
  ShieldAlert, Undo2, Wrench, XCircle, Zap, type LucideIcon,
} from "lucide-react";

export type Tone = "action" | "review" | "garage" | "approved" | "paid" | "risk" | "closed";

interface StatusInfo {
  ops: string;
  customer: string;
  tone: Tone;
  customerTone?: Tone;
  icon: LucideIcon;
}

export const STATUS: Record<string, StatusInfo> = {
  SUBMITTED: { ops: "Submitted", customer: "Received", tone: "review", icon: Inbox },
  DOCS_PENDING: { ops: "Docs pending", customer: "Documents needed", tone: "action", icon: FileQuestion },
  MANUAL_REVIEW: { ops: "Manual review", customer: "In review", tone: "review", icon: Hourglass },
  SENIOR_REVIEW: { ops: "Senior review", customer: "Senior review", tone: "review", icon: Scale },
  GARAGE_ESTIMATE_PENDING: { ops: "At workshop", customer: "At the workshop", tone: "garage", icon: Wrench },
  CUSTOMER_CONFIRMATION_PENDING: { ops: "Customer deciding", customer: "Your decision", tone: "action", icon: Gavel },
  FAST_TRACK_APPROVED: { ops: "Fast-track approved", customer: "Approved", tone: "approved", icon: Zap },
  APPROVED: { ops: "Approved", customer: "Approved", tone: "approved", icon: BadgeCheck },
  // Rejections are only RECOMMENDED until a human confirms: the backend
  // never tells the customer, so the customer portal says "In review".
  REJECT_RECOMMENDED: { ops: "Reject recommended", customer: "In review", tone: "risk", customerTone: "review", icon: ShieldAlert },
  REJECTED: { ops: "Rejected", customer: "Rejected", tone: "risk", icon: XCircle },
  SETTLED: { ops: "Settled", customer: "Paid", tone: "paid", icon: Banknote },
  AUTO_CLOSED: { ops: "Auto-closed", customer: "Closed", tone: "closed", icon: Archive },
  WITHDRAWN: { ops: "Withdrawn", customer: "Withdrawn", tone: "closed", icon: Undo2 },
};

const FALLBACK: StatusInfo = { ops: "Unknown", customer: "In progress", tone: "review", icon: Hourglass };

export const statusInfo = (status: string) => STATUS[status] ?? { ...FALLBACK, ops: status };

export const TERMINAL = new Set(["REJECTED", "SETTLED", "AUTO_CLOSED", "WITHDRAWN"]);
export const APPROVED_LIKE = new Set(["FAST_TRACK_APPROVED", "APPROVED", "SETTLED"]);

/**
 * The customer timeline's text comes from the audit log and can name raw
 * status codes ("Moved from MANUAL_REVIEW to APPROVED — …"). Show the
 * customer's words for them; everything else passes through untouched.
 */
export function customerWording(text: string) {
  return text.replace(/\b[A-Z][A-Z_]{3,}\b/g, (code) => STATUS[code]?.customer ?? code);
}
