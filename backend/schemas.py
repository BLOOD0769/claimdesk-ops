"""HTTP models for the claim filing and SLA contract."""

from typing import Annotated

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
