"""HTTP models for the claim filing and SLA contract."""

from typing import Annotated, Any, Literal

from pydantic import BaseModel, ConfigDict, Field, StrictBool, StrictInt, StrictStr

FiniteNumber = StrictInt | Annotated[float, Field(strict=True, allow_inf_nan=False)]


class Declarations(BaseModel):
    model_config = ConfigDict(extra="allow")

    driver_had_valid_licence: StrictBool
    alcohol_involved: StrictBool
    commercial_use: StrictBool
    cause: StrictStr


class EstimateLine(BaseModel):
    model_config = ConfigDict(extra="allow")

    item: StrictStr
    part_type: StrictStr
    amount_inr: FiniteNumber


class ClaimSubmission(BaseModel):
    # Types describe the payload. The filing core still checks insurance rules.
    claim_id: StrictStr | None = None
    policy_no: StrictStr
    reg_no: StrictStr | None = None
    claim_type: StrictStr
    incident_date: StrictStr
    reported_at: StrictStr | None = None
    garage_id: StrictStr
    description: StrictStr = ""
    declarations: Declarations
    documents_submitted: list[StrictStr] | None = None
    estimate: list[EstimateLine] | None = None


class FiledClaim(BaseModel):
    claim_id: str
    status: str
    flags: list[str]
    estimated_payable_inr: int
    missing_documents: list[str]
    notifications: list[str]


class SlaRequest(BaseModel):
    now: StrictStr | None = None


class SlaAction(BaseModel):
    claim_id: str
    action: str


class SlaResult(BaseModel):
    actions: list[SlaAction]


class ErrorDetail(BaseModel):
    code: str
    message: str


class ApiError(BaseModel):
    error: ErrorDetail


# ---------------------------------------------------------------------------
# Response shapes for the portal screens.
#
# These models DOCUMENT what each endpoint already returns: they are wired
# into OpenAPI with `responses=` (never `response_model=`), so FastAPI does
# not filter or coerce the live payloads. api_schema_check.py validates real
# responses against them (extra fields forbidden) so the docs, the generated
# TypeScript types and the server cannot drift apart silently.
# ---------------------------------------------------------------------------

Owner = Literal["ops", "customer", "garage", "settlement", "closed"]
Level = Literal["urgent", "attention", "waiting", "clear", "closed"]
PayoutSource = Literal["garage_estimate", "customer_estimate", "insured_value", "none"]


class Doc(BaseModel):
    model_config = ConfigDict(extra="forbid")


class Health(Doc):
    ok: bool
    claims: int
    today: str


class Meta(Doc):
    statuses: list[str]
    claim_types: list[str]
    part_types: list[str]
    causes: list[str]
    doc_codes: list[str]
    required_documents: dict[str, list[str]]


class Policy(Doc):
    policy_no: str
    holder_first_name: str
    city: str
    make_model: str
    reg_no: str
    first_registration_date: str
    idv_inr: int
    start_date: str
    end_date: str
    zero_dep_addon: bool
    ncb_percent: int
    base_od_premium_inr: int


class PolicyLookup(Doc):
    policy: Policy


class Garage(Doc):
    garage_id: str
    name: str
    city: str
    network: bool


class GarageList(Doc):
    garages: list[Garage]


class EstimateLineOut(Doc):
    item: str
    part_type: str
    amount_inr: int | float


class PayoutLine(Doc):
    item: str
    part_type: str
    amount_inr: int | float
    depreciation_percent: int | float
    depreciation_inr: int | float
    payable_inr: int | float


class PayoutBreakdown(Doc):
    type: Literal["repair", "theft"]
    zero_dep_applied: bool | None
    lines: list[PayoutLine]
    gross_estimate_inr: int | float
    total_depreciation_inr: int | float
    deductible_inr: int
    estimated_payable_inr: int
    capped_at_idv: bool
    idv_inr: int | None = None
    source: Literal["garage_estimate"] | None = None


class DeclarationsOut(BaseModel):
    model_config = ConfigDict(extra="allow")

    driver_had_valid_licence: bool
    alcohol_involved: bool
    commercial_use: bool
    cause: str


class GarageRequestOut(Doc):
    garage_id: str
    garage_name: str
    requested_at: str
    requested_by: str
    note: str
    estimate: list[EstimateLineOut] | None
    submitted_at: str | None
    total_inr: int | None


class ClaimRecord(Doc):
    claim_id: str
    policy_no: str
    claim_type: str
    incident_date: str
    reported_at: str
    garage_id: str
    description: str
    declarations: DeclarationsOut
    documents_submitted: list[str]
    estimate: list[EstimateLineOut]
    status: str
    status_updated_at: str | None
    reminders_sent: int
    last_reminder_at: str | None
    approved_amount_inr: int | None
    estimated_payable_inr: int | None
    officer_reason: str | None
    flags: list[str]
    garage_request: GarageRequestOut | None


class AttentionReason(Doc):
    code: str
    text: str


class SlaClock(Doc):
    limit_hours: int
    remaining_hours: int
    breached: bool


class Attention(Doc):
    """Why the claim needs attention and whose move it is (ops-only)."""
    owner: Owner
    level: Level
    headline: str
    reasons: list[AttentionReason]
    waiting_hours: int
    sla: SlaClock | None
    next_step: str


class TriageSummary(Doc):
    """The engine's latest decision: rule code (R1-R8) and its reason."""
    rule: str | None
    reason: str
    at: str | None


class QueueClaim(ClaimRecord):
    holder_first_name: str
    make_model: str
    reg_no: str
    garage_name: str
    garage_network: bool
    estimate_total_inr: int
    missing_documents: list[str]
    attention: Attention
    triage: TriageSummary | None
    payout_source: PayoutSource


class ClaimQueue(Doc):
    claims: list[QueueClaim]
    count: int


class AuditEvent(Doc):
    at: str
    actor: str
    action: str
    detail: str


class NoteOut(Doc):
    at: str
    author: str
    text: str


class PhotoMeta(Doc):
    filename: str
    content_type: str
    size_bytes: int
    uploaded_at: str


class DocPhotos(Doc):
    driving_licence: PhotoMeta | None
    rc: PhotoMeta | None


class GarageRef(Doc):
    garage_id: str
    name: str
    city: str
    network: bool


class ClaimDetail(Doc):
    claim: ClaimRecord
    policy: Policy
    garage: GarageRef
    required_documents: list[str]
    missing_documents: list[str]
    estimate_total_inr: int
    estimated_payable_inr: int | None
    payout_breakdown: PayoutBreakdown | None
    officer_reason: str | None
    events: list[AuditEvent]
    notes: list[NoteOut]
    photo: PhotoMeta | None
    doc_photos: DocPhotos
    attention: Attention
    triage: TriageSummary | None
    allowed_next_statuses: list[str]
    payout_source: PayoutSource


class OpsTimeline(Doc):
    claim_id: str
    status: str
    events: list[AuditEvent]


class CustomerPolicy(Doc):
    policy_no: str
    holder_first_name: str
    make_model: str
    reg_no: str


class CustomerGarage(Doc):
    name: str
    city: str
    network: bool


class TimelineEntry(Doc):
    at: str
    what: str
    by: str


class CustomerClaim(Doc):
    """The customer's allowlisted view (two-factor: claim ID + policy no)."""
    claim_id: str
    status: str
    claim_type: str
    incident_date: str
    description: str
    policy: CustomerPolicy
    garage: CustomerGarage
    documents_submitted: list[str]
    required_documents: list[str]
    missing_documents: list[str]
    estimate: list[EstimateLineOut]
    estimate_total_inr: int
    estimated_payable_inr: int | None
    payout_breakdown: PayoutBreakdown | None
    approved_amount_inr: int | None
    officer_reason: str | None
    photo_attached: bool
    timeline: list[TimelineEntry]


class DocumentsResult(Doc):
    ok: bool
    documents_submitted: list[str]
    missing_documents: list[str]


class ConfirmationResult(Doc):
    ok: bool
    status: str


class UploadedPhoto(Doc):
    kind: str
    filename: str
    content_type: str
    size_bytes: int


class PhotoUploadResult(Doc):
    ok: bool
    photo: UploadedPhoto


class GarageIdentity(Doc):
    garage_id: str
    name: str
    city: str


class GarageJob(Doc):
    claim_id: str
    claim_type: str
    incident_date: str
    description: str
    documents_submitted: list[str]
    customer_estimate: list[EstimateLineOut]
    customer_estimate_total_inr: int
    requested_at: str | None
    note: str | None
    estimate_submitted: bool
    holder_first_name: str
    make_model: str
    reg_no: str
    first_registration_date: str
    photo: PhotoMeta | None
    garage_name: str


class GarageJobs(Doc):
    garage: GarageIdentity
    jobs: list[GarageJob]
    count: int


class GarageEstimateResult(Doc):
    ok: bool
    claim_id: str
    total_inr: int
    estimated_payable_inr: int
    status: str


class Ok(Doc):
    ok: bool


class DraftDeclarations(Doc):
    driver_had_valid_licence: bool | None = None
    alcohol_involved: bool | None = None
    commercial_use: bool | None = None
    cause: str | None = None


class FilingDraft(Doc):
    policy_no: str | None = None
    claim_type: str | None = None
    incident_date: str | None = None
    garage_id: str | None = None
    description: str = ""
    declarations: DraftDeclarations = Field(default_factory=DraftDeclarations)
    documents_submitted: list[str] = Field(default_factory=list)
    estimate: list[EstimateLineOut] = Field(default_factory=list)


class GarageOption(Doc):
    garage_id: str
    name: str
    city: str
    network: bool | int


class FilingTurn(Doc):
    draft: FilingDraft
    reply: str
    problems: list[str]
    missing: list[str]
    ready: bool
    garage_options: list[GarageOption]


class BriefClaim(Doc):
    claim_id: str
    policy_no: str
    claim_type: str
    incident_date: str
    reported_at: str
    garage_id: str
    description: str
    declarations: DeclarationsOut
    documents_submitted: list[str]
    estimate: list[EstimateLineOut]
    status: str
    flags: list[str]
    officer_reason: str | None


class BriefPolicy(Doc):
    holder: str
    city: str
    make_model: str
    reg_no: str
    idv_inr: int
    cover_start: str
    cover_end: str
    zero_dep_addon: bool
    ncb_percent: int
    base_od_premium_inr: int


class PriorClaim(Doc):
    claim_id: str
    claim_type: str
    incident_date: str
    status: str
    created_at: str | None


class CopilotBrief(Doc):
    claim: BriefClaim
    policy: BriefPolicy
    garage: GarageRef
    customer_estimate_total_inr: int
    payout_breakdown: PayoutBreakdown | None
    estimated_payable_inr: int | None
    approved_amount_inr: int | None
    missing_documents: list[str]
    garage_request: GarageRequestOut | None
    photo: PhotoMeta | None
    events: list[AuditEvent]
    internal_notes: list[NoteOut]
    prior_claims_on_policy: list[PriorClaim]
    allowed_next_statuses: list[str]


class CopilotBriefResult(Doc):
    claim_id: str
    brief: CopilotBrief
    llm_available: bool


class Recommendation(Doc):
    recommended_status: str | None
    status_allowed: bool
    reasons: list[str]
    clause_references: list[str]
    customer_message: str
    risk_notes: list[str]
    generated_at: str
    model: str


class RecommendationResult(Doc):
    claim_id: str
    recommendation: Recommendation


# ---------------------------------------------------------------------------
# Request bodies the handlers parse by hand (their own validation and error
# wording stay authoritative). Documented in OpenAPI via server.REQUEST_DOCS.
# ---------------------------------------------------------------------------


class StatusChange(BaseModel):
    status: str
    reason: str | None = None
    actor: str | None = None


class NoteIn(BaseModel):
    text: str
    author: str | None = None
    actor: str | None = None


class DocumentsIn(BaseModel):
    documents: list[str]
    policy_no: str


class ConfirmationIn(BaseModel):
    policy_no: str
    decision: Literal["proceed", "withdraw"]


class GarageRequestIn(BaseModel):
    garage_id: str
    note: str | None = None
    actor: str | None = None


class GarageEstimateLineIn(BaseModel):
    item: str
    part_type: str
    amount_inr: int


class GarageEstimateIn(BaseModel):
    lines: list[GarageEstimateLineIn]
    note: str | None = None


class FilingChatIn(BaseModel):
    text: str
    draft: FilingDraft | None = None


class FilingSetIn(BaseModel):
    draft: FilingDraft | None = None
    patch: dict[str, Any]


class FilingSubmitIn(BaseModel):
    draft: FilingDraft
