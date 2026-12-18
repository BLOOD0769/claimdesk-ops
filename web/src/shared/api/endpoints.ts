// Typed wrappers over the existing REST routes. Same paths, same bodies
// the vanilla portals sent — only the types are new.
import { API_BASE, request, uploadBytes } from "./client";
import type {
  ClaimDetail, ClaimQueue, ClaimSubmission, ConfirmationResult, CopilotBriefResult,
  CustomerClaim, DocumentsResult, FiledClaim, FilingDraft, FilingTurn, Garage,
  GarageEstimateLineIn, GarageEstimateResult, GarageJobs, Meta, PhotoKind,
  PhotoUploadResult, Policy, RecommendationResult,
} from "./types";

const enc = encodeURIComponent;

// ---------- reference data ----------
export const getMeta = () => request<Meta>("/api/meta");
/** `today` is the dataset's day: incident dates can't be after it. */
export const getHealth = () => request<{ ok: boolean; claims: number; today: string }>("/api/health");
export const getGarages = () => request<{ garages: Garage[] }>("/api/garages").then((d) => d.garages);
export const lookupPolicy = (policyNo: string, regNo: string) =>
  request<{ policy: Policy }>(`/api/policies?policy_no=${enc(policyNo)}&reg_no=${enc(regNo)}`).then((d) => d.policy);

// ---------- customer ----------
export const fileClaim = (body: Omit<ClaimSubmission, "declarations"> & { declarations: ClaimSubmission["declarations"] }) =>
  request<FiledClaim>("/api/claims", { method: "POST", body });
export const getCustomerClaim = (claimId: string, policyNo: string) =>
  request<CustomerClaim>(`/api/customer/claims/${enc(claimId)}?policy_no=${enc(policyNo)}`);
export const addDocuments = (claimId: string, policyNo: string, documents: string[]) =>
  request<DocumentsResult>(`/api/claims/${enc(claimId)}/documents`, {
    method: "POST", body: { documents, policy_no: policyNo },
  });
export const confirmClaim = (claimId: string, policyNo: string, decision: "proceed" | "withdraw") =>
  request<ConfirmationResult>(`/api/customer/claims/${enc(claimId)}/confirmation`, {
    method: "POST", body: { policy_no: policyNo, decision },
  });
export const uploadPhoto = (claimId: string, kind: PhotoKind, file: File, onProgress?: (f: number) => void) =>
  uploadBytes<PhotoUploadResult>(
    `/api/claims/${enc(claimId)}/photo?kind=${kind}&filename=${enc(file.name)}`, file, { onProgress });

// ---------- ops ----------
export interface QueueQuery { q?: string; status?: string; type?: string; sort?: string }
export const getQueue = (query: QueueQuery, signal?: AbortSignal) => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) if (v) p.set(k, v);
  return request<ClaimQueue>(`/api/claims?${p}`, { signal });
};
export const getClaim = (claimId: string, signal?: AbortSignal) =>
  request<ClaimDetail>(`/api/claims/${enc(claimId)}`, { signal });
export const changeStatus = (claimId: string, status: string, reason: string) =>
  request<ClaimDetail>(`/api/claims/${enc(claimId)}`, { method: "PATCH", body: { status, reason, actor: "ops" } });
export const addNote = (claimId: string, text: string, author = "Ops team") =>
  request<ClaimDetail>(`/api/claims/${enc(claimId)}/notes`, { method: "POST", body: { text, author } });
export const requestGarageEstimate = (claimId: string, garageId: string, note: string) =>
  request<ClaimDetail>(`/api/claims/${enc(claimId)}/garage-request`, {
    method: "POST", body: { garage_id: garageId, note, actor: "ops" },
  });
/** Ops reads any photo kind straight from the open ops surface. */
export const opsPhotoUrl = (claimId: string, kind: PhotoKind = "damage") =>
  `${API_BASE}/api/claims/${enc(claimId)}/photo?kind=${kind}`;
export const copilotBrief = (claimId: string) =>
  request<CopilotBriefResult>(`/api/agent/copilot/${enc(claimId)}/brief`);
export const copilotRecommend = (claimId: string) =>
  request<RecommendationResult>(`/api/agent/copilot/${enc(claimId)}/recommend`, { method: "POST", body: {} });

// ---------- garage ----------
const garageHeaders = (garageId: string) => ({ "X-Garage-Id": garageId });
export const getGarageJobs = (garageId: string) =>
  request<GarageJobs>("/api/garage/jobs", { headers: garageHeaders(garageId) });
export const submitGarageEstimate = (garageId: string, claimId: string, lines: GarageEstimateLineIn[], note: string) =>
  request<GarageEstimateResult>(`/api/garage/jobs/${enc(claimId)}/estimate`, {
    method: "POST", headers: garageHeaders(garageId), body: { lines, note },
  });
/** <img> can't send X-Garage-Id, so the workshop fetches the bytes itself. */
export async function garagePhotoUrl(garageId: string, claimId: string): Promise<string | null> {
  const r = await fetch(`${API_BASE}/api/claims/${enc(claimId)}/photo?kind=damage`, { headers: garageHeaders(garageId) });
  if (!r.ok) return null;
  return URL.createObjectURL(await r.blob());
}

// ---------- AI filing assistant (drafts only; filing goes through the core) ----------
export const filingChat = (text: string, draft: Partial<FilingDraft> | null) =>
  request<FilingTurn>("/api/agent/filing/chat", { method: "POST", body: { text, draft } });
export const filingSet = (draft: Partial<FilingDraft> | null, patch: Record<string, unknown>) =>
  request<FilingTurn>("/api/agent/filing/set", { method: "POST", body: { draft, patch } });
export const filingSubmit = (draft: Partial<FilingDraft>) =>
  request<FiledClaim>("/api/agent/filing/submit", { method: "POST", body: { draft } });
