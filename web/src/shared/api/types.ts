// Friendly names for the generated OpenAPI types (schema.d.ts).
import type { components } from "./schema";

type S = components["schemas"];

export type Meta = S["Meta"];
export type Policy = S["Policy"];
export type Garage = S["Garage"];
export type FiledClaim = S["FiledClaim"];
export type ClaimSubmission = S["ClaimSubmission"];
export type CustomerClaim = S["CustomerClaim"];
export type PayoutBreakdown = S["PayoutBreakdown"];
export type PayoutLine = S["PayoutLine"];
export type TimelineEntry = S["TimelineEntry"];
export type EstimateLine = S["EstimateLineOut"];
export type QueueClaim = S["QueueClaim"];
export type ClaimQueue = S["ClaimQueue"];
export type ClaimDetail = S["ClaimDetail"];
export type ClaimRecord = S["ClaimRecord"];
export type Attention = S["Attention"];
export type AttentionLevel = S["Attention"]["level"];
export type Owner = S["Attention"]["owner"];
export type TriageSummary = S["TriageSummary"];
export type PayoutSource = S["QueueClaim"]["payout_source"];
export type AuditEvent = S["AuditEvent"];
export type PhotoMeta = S["PhotoMeta"];
export type GarageJob = S["GarageJob"];
export type GarageJobs = S["GarageJobs"];
export type GarageEstimateResult = S["GarageEstimateResult"];
export type GarageEstimateLineIn = S["GarageEstimateLineIn"];
export type DocumentsResult = S["DocumentsResult"];
export type ConfirmationResult = S["ConfirmationResult"];
export type PhotoUploadResult = S["PhotoUploadResult"];
export type FilingDraft = S["FilingDraft"];
export type FilingTurn = S["FilingTurn"];
export type CopilotBriefResult = S["CopilotBriefResult"];
export type CopilotBrief = S["CopilotBrief"];
export type Recommendation = S["Recommendation"];
export type RecommendationResult = S["RecommendationResult"];
export type StatusChange = S["StatusChange"];

export type ClaimType = "accident" | "theft" | "flood" | "glass";
export type PhotoKind = "damage" | "driving_licence" | "rc";
