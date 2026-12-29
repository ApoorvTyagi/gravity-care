from datetime import date, datetime, timezone
import re
from typing import Annotated, Any, Literal

from pydantic import AliasChoices, BaseModel, BeforeValidator, Field, StrictBool, StringConstraints


def as_utc(value: Any) -> str:
    if not isinstance(value, str) or "T" not in value:
        raise ValueError("Expected an ISO 8601 timestamp with a UTC offset")
    parsed = datetime.fromisoformat(value)
    if parsed.utcoffset() is None:
        raise ValueError("Expected an explicit UTC offset")
    try:
        return parsed.astimezone(timezone.utc).isoformat(timespec="microseconds")
    except OverflowError:
        raise ValueError("Timestamp is outside the supported UTC range") from None


def calendar_date(value: Any) -> str:
    if not isinstance(value, str) or not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", value):
        raise ValueError("Expected a calendar date in YYYY-MM-DD form")
    return date.fromisoformat(value).isoformat()


def normalize_phone(value: Any) -> str:
    if not isinstance(value, str) or not re.fullmatch(r"[0-9+ ().-]{10,24}", value):
        raise ValueError("Expected a North American phone number")
    digits = re.sub(r"[^0-9]", "", value)
    if len(digits) == 11 and digits.startswith("1"):
        digits = digits[1:]
    if len(digits) != 10:
        raise ValueError("Expected a North American phone number")
    return digits


UtcTime = Annotated[str, BeforeValidator(as_utc)]
CalendarDate = Annotated[str, BeforeValidator(calendar_date)]
Phone = Annotated[str, BeforeValidator(normalize_phone)]
Identifier = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=100)]
Source = Annotated[str, StringConstraints(pattern=r"^[a-z0-9][a-z0-9_-]{0,39}$")]
Measure = Annotated[str, StringConstraints(pattern=r"^[A-Z][A-Z0-9-]{0,15}$")]
Year = Annotated[int, Field(strict=True, ge=1900, le=9999)]
Feed = Literal["members", "claims"]


class Page(BaseModel):
    source: Source
    feed: Feed
    rows: Annotated[list[Any], Field(min_length=1, max_length=100)]


class GapRow(BaseModel):
    measure: Measure
    measure_year: Year
    status: Literal["open", "closed"]
    event_at: UtcTime | None = None


class MemberIdentity(BaseModel):
    source_member_id: Identifier = Field(
        validation_alias=AliasChoices("source_member_id", "member_id", "patient_id")
    )
    date_of_birth: CalendarDate | None = Field(
        default=None, validation_alias=AliasChoices("date_of_birth", "dob")
    )
    phone: Phone | None = Field(
        default=None, validation_alias=AliasChoices("phone", "phone_number")
    )


class MemberRow(MemberIdentity):
    display_name: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=120)] | None = Field(
        default=None, validation_alias=AliasChoices("display_name", "name", "full_name")
    )
    event_at: UtcTime = Field(validation_alias=AliasChoices("event_at", "updated_at", "as_of"))
    risk_score: Annotated[float, Field(strict=True, ge=0, le=100, allow_inf_nan=False)] | None = None
    opted_out: StrictBool | None = Field(
        default=None, validation_alias=AliasChoices("opted_out", "do_not_call")
    )
    last_contact_at: UtcTime | None = None
    gaps: Annotated[list[GapRow], Field(max_length=50)] = Field(default_factory=list)


class ClaimRow(MemberIdentity):
    claim_id: Identifier
    measure: Measure
    service_date: CalendarDate
    qualifies: StrictBool
    event_at: UtcTime | None = Field(default=None, validation_alias=AliasChoices("event_at", "updated_at"))
    received_at: UtcTime | None = None


class ReplayRequest(BaseModel):
    row: dict[str, Any] | None = None
