from datetime import date
from pathlib import Path
import json

from gravity.contracts import Page
from gravity.service import Gravity
from gravity.storage import Database


FIXTURES = Path(__file__).with_name("fixtures")
DEMO_MEMBER = "SYN-M-000123"
DEMO_YEAR = 2026


def fixture(name: str) -> dict:
    return json.loads((FIXTURES / name).read_text(encoding="utf-8"))


def snapshot(service: Gravity, receipt: dict) -> dict:
    return {
        "member": service.member_by_source("enrollment", DEMO_MEMBER),
        "queue": service.queue(DEMO_YEAR),
        "receipt": receipt,
    }


def run_demo() -> dict:
    # Each public run has its own database and processes fixed synthetic input.
    database = Database(":memory:")
    try:
        database.initialize()
        service = Gravity(database)
        service.ingest(Page.model_validate(fixture("enrollment.json")))
        baseline = service.ingest(Page.model_validate(fixture("care-team.json")))
        before = snapshot(service, baseline)

        page = Page.model_validate(fixture("late-claim.json"))
        imported = service.ingest(page)
        after = snapshot(service, imported)
        repeated = snapshot(service, service.ingest(page))
        claim = page.rows[0]
        service_day = date.fromisoformat(claim["service_date"])
        receipt_day = date.fromisoformat(claim["received_at"][:10])
        return {
            "measure_year": DEMO_YEAR,
            "claim": {
                "claim_id": claim["claim_id"],
                "service_date": service_day.isoformat(),
                "received_date": receipt_day.isoformat(),
                "delay_days": (receipt_day - service_day).days,
            },
            "before": before,
            "after": after,
            "replay": repeated,
        }
    finally:
        database.close()
