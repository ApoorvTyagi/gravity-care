from datetime import datetime, timezone
from hashlib import sha256
import json
from typing import Any
from uuid import uuid4

from pydantic import ValidationError

from gravity.contracts import ClaimRow, Feed, MemberIdentity, MemberRow, Page
from gravity.storage import Connection, Database


OPEN_GAP = """
g.reported_status = 'open' AND NOT EXISTS (
    SELECT 1 FROM claims AS c
    WHERE c.member_id = g.member_id AND c.measure = g.measure
      AND c.measure_year = g.measure_year AND c.qualifies = 1
)
"""


def now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="microseconds")


def encode(value: Any) -> str:
    return json.dumps(value, sort_keys=True, separators=(",", ":"))


def digest(value: Any) -> str:
    return sha256(encode(value).encode("utf-8")).hexdigest()


class RowIssue(ValueError):
    """A data-quality problem that can be resolved by replaying one row."""


class Gravity:
    def __init__(self, database: Database, enrollment_source: str = "enrollment"):
        self.database = database
        self.enrollment_source = enrollment_source

    def ingest(self, page: Page) -> dict:
        page_key = digest(page.rows)
        with self.database.transaction(write=True) as db:
            existing = db.execute(
                "SELECT batch_id FROM import_batches WHERE source = ? AND feed = ? AND page_digest = ?",
                (page.source, page.feed, page_key),
            ).fetchone()
            if existing:
                return {**self._receipt(db, existing["batch_id"]), "page_replayed": True}

            batch_id = uuid4().hex
            counts = {"received": len(page.rows), "accepted": 0, "duplicates": 0, "quarantined": 0}
            db.execute(
                """
                INSERT INTO import_batches (batch_id, source, feed, page_digest, created_at, summary)
                VALUES (?, ?, ?, ?, ?, ?)
                """,
                (batch_id, page.source, page.feed, page_key, now(), encode(counts)),
            )
            for number, row in enumerate(page.rows, start=1):
                outcome, reason = self._apply_row(db, page.source, page.feed, row)
                counts[outcome] += 1
                if reason:
                    db.execute(
                        """
                        INSERT INTO quarantine (quarantine_id, batch_id, row_number, payload, reason)
                        VALUES (?, ?, ?, ?, ?)
                        """,
                        (uuid4().hex, batch_id, number, encode(row), reason),
                    )
            db.execute("UPDATE import_batches SET summary = ? WHERE batch_id = ?", (encode(counts), batch_id))
            return {**self._receipt(db, batch_id), "page_replayed": False}

    def receipt(self, batch_id: str) -> dict:
        with self.database.transaction() as db:
            return self._receipt(db, batch_id)

    def _receipt(self, db: Connection, batch_id: str) -> dict:
        batch = db.execute(
            "SELECT batch_id, source, feed, created_at, summary FROM import_batches WHERE batch_id = ?",
            (batch_id,),
        ).fetchone()
        if batch is None:
            raise KeyError(batch_id)
        receipt = dict(batch)
        receipt["counts"] = json.loads(receipt.pop("summary"))
        receipt["quarantine"] = [
            dict(row) for row in db.execute(
                """
                SELECT quarantine_id, row_number, reason, attempts, resolved_at
                FROM quarantine WHERE batch_id = ? ORDER BY row_number
                """,
                (batch_id,),
            )
        ]
        return receipt

    def replay(self, quarantine_id: str, corrected_row: dict | None) -> dict:
        with self.database.transaction(write=True) as db:
            entry = db.execute(
                """
                SELECT q.*, b.source, b.feed FROM quarantine AS q
                JOIN import_batches AS b USING (batch_id)
                WHERE q.quarantine_id = ?
                """,
                (quarantine_id,),
            ).fetchone()
            if entry is None:
                raise KeyError(quarantine_id)
            if entry["resolved_at"] is not None:
                return {"quarantine_id": quarantine_id, "outcome": "already_resolved"}
            row = corrected_row if corrected_row is not None else json.loads(entry["payload"])
            outcome, reason = self._apply_row(db, entry["source"], entry["feed"], row)
            if reason:
                db.execute(
                    "UPDATE quarantine SET attempts = attempts + 1, reason = ? WHERE quarantine_id = ?",
                    (reason, quarantine_id),
                )
            else:
                db.execute(
                    "UPDATE quarantine SET attempts = attempts + 1, resolved_at = ? WHERE quarantine_id = ?",
                    (now(), quarantine_id),
                )
            return {"quarantine_id": quarantine_id, "outcome": outcome, "reason": reason}

    def _apply_row(self, db: Connection, source: str, feed: Feed, row: Any) -> tuple[str, str | None]:
        try:
            model = MemberRow.model_validate(row) if feed == "members" else ClaimRow.model_validate(row)
        except ValidationError as error:
            failure = error.errors(include_input=False, include_context=False, include_url=False)[0]
            field = ".".join(str(item) for item in failure["loc"]) or "row"
            return "quarantined", f"{failure['type']}:{field}"

        record_id = model.source_member_id if isinstance(model, MemberRow) else model.claim_id
        version = digest(model.model_dump(exclude={"received_at"}))
        ledger_key = (source, feed, record_id, version)
        if db.execute(
            """
            SELECT 1 FROM applied_rows
            WHERE source = ? AND feed = ? AND record_id = ? AND row_version = ?
            """,
            ledger_key,
        ).fetchone():
            return "duplicates", None

        db.execute("SAVEPOINT apply_row")
        try:
            if isinstance(model, MemberRow):
                self._merge_member(db, source, model, version)
            else:
                self._merge_claim(db, source, model, version)
        except RowIssue as error:
            db.execute("ROLLBACK TO SAVEPOINT apply_row")
            db.execute("RELEASE SAVEPOINT apply_row")
            return "quarantined", str(error)

        db.execute(
            "INSERT INTO applied_rows (source, feed, record_id, row_version) VALUES (?, ?, ?, ?)",
            ledger_key,
        )
        db.execute("RELEASE SAVEPOINT apply_row")
        return "accepted", None

    def _resolve_member(
        self, db: Connection, source: str, row: MemberIdentity, *, create: bool = False
    ) -> str:
        match = db.execute(
            """
            SELECT m.member_id, m.date_of_birth FROM member_aliases AS a
            JOIN members AS m USING (member_id)
            WHERE a.source = ? AND a.source_member_id = ?
            """,
            (source, row.source_member_id),
        ).fetchone()
        if match:
            if match["date_of_birth"] and row.date_of_birth and match["date_of_birth"] != row.date_of_birth:
                raise RowIssue("identity_birth_date_conflict")
            return match["member_id"]

        if create:
            member_id = f"M-{uuid4().hex}"
            db.execute("INSERT INTO members (member_id) VALUES (?)", (member_id,))
        else:
            if not row.date_of_birth or not row.phone:
                raise RowIssue("identity_missing_birth_date_or_phone")
            candidates = db.execute(
                "SELECT member_id FROM members WHERE date_of_birth = ? AND phone = ? LIMIT 2",
                (row.date_of_birth, row.phone),
            ).fetchall()
            if not candidates:
                raise RowIssue("identity_unmatched")
            if len(candidates) != 1:
                raise RowIssue("identity_ambiguous")
            member_id = candidates[0]["member_id"]

        db.execute(
            "INSERT INTO member_aliases (source, source_member_id, member_id) VALUES (?, ?, ?)",
            (source, row.source_member_id, member_id),
        )
        return member_id

    def _merge_member(self, db: Connection, source: str, row: MemberRow, version: str) -> None:
        is_enrollment = source == self.enrollment_source
        member_id = self._resolve_member(db, source, row, create=is_enrollment)
        member = dict(db.execute("SELECT * FROM members WHERE member_id = ?", (member_id,)).fetchone())
        clocks = json.loads(member["field_versions"])
        for field in ("display_name", "date_of_birth", "phone", "risk_score", "opted_out"):
            value = getattr(row, field)
            if value is None or (field == "opted_out" and not value and not is_enrollment):
                continue
            suppress = int(field == "opted_out" and value is True)
            incoming = [row.event_at, suppress, int(is_enrollment), source, version]
            if incoming > clocks.get(field, []):
                member[field] = int(value) if field == "opted_out" else value
                clocks[field] = incoming
        if row.last_contact_at and row.last_contact_at > (member["last_contact_at"] or ""):
            member["last_contact_at"] = row.last_contact_at
        db.execute(
            """
            UPDATE members SET display_name = ?, date_of_birth = ?, phone = ?, risk_score = ?,
                opted_out = ?, last_contact_at = ?, field_versions = ? WHERE member_id = ?
            """,
            (
                member["display_name"], member["date_of_birth"], member["phone"], member["risk_score"],
                member["opted_out"], member["last_contact_at"], encode(clocks), member_id,
            ),
        )

        for gap in row.gaps:
            gap_time = gap.event_at or row.event_at
            gap_version = digest(gap.model_dump())
            db.execute(
                """
                INSERT INTO care_gaps (
                    member_id, measure, measure_year, reported_status, event_at,
                    source_priority, closed_priority, row_version
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT (member_id, measure, measure_year) DO UPDATE SET
                    reported_status = excluded.reported_status, event_at = excluded.event_at,
                    source_priority = excluded.source_priority, closed_priority = excluded.closed_priority,
                    row_version = excluded.row_version
                WHERE (excluded.event_at, excluded.source_priority, excluded.closed_priority, excluded.row_version)
                    > (care_gaps.event_at, care_gaps.source_priority, care_gaps.closed_priority, care_gaps.row_version)
                """,
                (member_id, gap.measure, gap.measure_year, gap.status, gap_time,
                 int(is_enrollment), int(gap.status == "closed"), gap_version),
            )

    def _merge_claim(self, db: Connection, source: str, row: ClaimRow, version: str) -> None:
        member_id = self._resolve_member(db, source, row)
        existing = db.execute(
            "SELECT member_id FROM claims WHERE source = ? AND claim_id = ?", (source, row.claim_id)
        ).fetchone()
        if existing and existing["member_id"] != member_id:
            raise RowIssue("claim_member_conflict")
        service_time = f"{row.service_date}T00:00:00.000000+00:00"
        db.execute(
            """
            INSERT INTO claims (
                source, claim_id, member_id, measure, measure_year,
                service_date, qualifies, event_at, void_priority, row_version
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT (source, claim_id) DO UPDATE SET
                measure = excluded.measure, measure_year = excluded.measure_year,
                service_date = excluded.service_date, qualifies = excluded.qualifies,
                event_at = excluded.event_at, void_priority = excluded.void_priority,
                row_version = excluded.row_version
            WHERE (excluded.event_at, excluded.void_priority, excluded.row_version)
                > (claims.event_at, claims.void_priority, claims.row_version)
            """,
            (
                source, row.claim_id, member_id, row.measure, int(row.service_date[:4]),
                row.service_date, int(row.qualifies), row.event_at or service_time, int(not row.qualifies), version,
            ),
        )

    def member(self, member_id: str) -> dict:
        with self.database.transaction() as db:
            member = db.execute(
                """
                SELECT member_id, display_name, risk_score, opted_out, last_contact_at
                FROM members WHERE member_id = ?
                """,
                (member_id,),
            ).fetchone()
            if member is None:
                raise KeyError(member_id)
            result = dict(member)
            if result["opted_out"] is not None:
                result["opted_out"] = bool(result["opted_out"])
            result["source_links"] = [
                dict(row) for row in db.execute(
                    """
                    SELECT source, source_member_id FROM member_aliases
                    WHERE member_id = ? ORDER BY source, source_member_id
                    """,
                    (member_id,),
                )
            ]
            result["gaps"] = [
                dict(row) for row in db.execute(
                    f"""
                    SELECT g.measure, g.measure_year, g.reported_status,
                        CASE WHEN {OPEN_GAP} THEN 'open' ELSE 'closed' END AS status
                    FROM care_gaps AS g WHERE g.member_id = ? ORDER BY g.measure_year DESC, g.measure
                    """,
                    (member_id,),
                )
            ]
            return result

    def member_by_source(self, source: str, source_member_id: str) -> dict:
        with self.database.transaction() as db:
            alias = db.execute(
                "SELECT member_id FROM member_aliases WHERE source = ? AND source_member_id = ?",
                (source, source_member_id),
            ).fetchone()
        if alias is None:
            raise KeyError(source_member_id)
        return self.member(alias["member_id"])

    def queue(self, year: int, limit: int = 20, offset: int = 0) -> list[dict]:
        with self.database.transaction() as db:
            rows = db.execute(
                f"""
                SELECT m.member_id, m.display_name, m.risk_score, m.last_contact_at,
                    COUNT(*) AS open_gap_count
                FROM care_gaps AS g JOIN members AS m ON m.member_id = g.member_id
                WHERE g.measure_year = ? AND m.opted_out = 0 AND {OPEN_GAP}
                GROUP BY m.member_id, m.display_name, m.risk_score, m.last_contact_at
                ORDER BY COALESCE(m.risk_score, -1) DESC, open_gap_count DESC,
                    COALESCE(m.last_contact_at, '') ASC, m.member_id
                LIMIT ? OFFSET ?
                """,
                (year, limit, offset),
            )
            return [dict(row) for row in rows]
