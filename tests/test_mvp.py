from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from fastapi.testclient import TestClient

from gravity.demo import DEMO_MEMBER, fixture
from gravity.main import create_app


class GravityTests(unittest.TestCase):
    def setUp(self):
        directory = self.enterContext(TemporaryDirectory())
        app = create_app(
            sqlite_path=str(Path(directory) / "test.sqlite3"),
            database_url="",
            api_token="test-token",
        )
        self.client = self.enterContext(TestClient(app))
        self.client.headers["Authorization"] = "Bearer test-token"

    def post(self, page):
        response = self.client.post("/v1/ingest", json=page)
        self.assertEqual(200, response.status_code, response.text)
        return response.json()

    def enroll(self):
        self.assertEqual(3, self.post(fixture("enrollment.json"))["counts"]["accepted"])

    def member(self, source="enrollment", external_id=DEMO_MEMBER):
        response = self.client.get(f"/v1/members/by-source/{source}/{external_id}")
        self.assertEqual(200, response.status_code, response.text)
        return response.json()

    def queue(self):
        return self.client.get("/v1/queue?year=2026").json()["members"]

    def test_public_demo_uses_same_member_and_receipt_across_steps(self):
        self.assertEqual(200, self.client.get("/").status_code)
        self.assertEqual({"status": "ok"}, self.client.get("/health").json())
        response = self.client.get("/demo/scenario", headers={"Authorization": ""})
        self.assertEqual(200, response.status_code, response.text)
        view = response.json()
        self.assertEqual(21, view["claim"]["delay_days"])
        before, after, replay = (view[step] for step in ("before", "after", "replay"))
        self.assertEqual(before["member"]["member_id"], after["member"]["member_id"])
        self.assertEqual("open", before["member"]["gaps"][0]["status"])
        self.assertEqual("closed", after["member"]["gaps"][0]["status"])
        self.assertEqual(["Robert Hale", "Nina Park"], [item["display_name"] for item in before["queue"]])
        self.assertEqual(["Nina Park"], [item["display_name"] for item in after["queue"]])
        self.assertEqual(after["member"], replay["member"])
        self.assertEqual(after["queue"], replay["queue"])
        self.assertEqual(after["receipt"]["batch_id"], replay["receipt"]["batch_id"])
        self.assertTrue(replay["receipt"]["page_replayed"])

    def test_late_claim_closes_gap_even_after_newer_snapshot_and_stale_reexport(self):
        self.enroll()
        self.post(fixture("care-team.json"))
        canonical = self.member()
        self.assertEqual(canonical["member_id"], self.member("care-team", "CT-9001")["member_id"])
        self.assertEqual("Robert Hale", canonical["display_name"])
        self.post(fixture("late-claim.json"))
        stale = fixture("enrollment.json")
        stale["rows"] = [stale["rows"][0]]
        stale["rows"][0].update(updated_at="2026-10-20T11:00:00-07:00", risk_score=2)
        self.post(stale)
        actual = self.member()
        self.assertEqual(92, actual["risk_score"])
        self.assertEqual("closed", actual["gaps"][0]["status"])
        self.assertEqual(3, len(actual["source_links"]))
        lookup = self.client.get(f"/v1/members/{actual['member_id']}")
        self.assertEqual(actual, lookup.json())

    def test_reordered_page_dedupes_at_record_level(self):
        page = fixture("enrollment.json")
        original = self.post(page)
        page["rows"].reverse()
        reexport = self.post(page)
        self.assertNotEqual(original["batch_id"], reexport["batch_id"])
        self.assertEqual(3, reexport["counts"]["duplicates"])
        self.assertEqual(2, len(self.queue()))

    def test_concurrent_replays_commit_one_receipt_and_one_copy(self):
        page = fixture("enrollment.json")
        with ThreadPoolExecutor(max_workers=4) as workers:
            receipts = list(workers.map(self.post, [page] * 4))
        self.assertEqual(1, len({result["batch_id"] for result in receipts}))
        self.assertEqual(3, sum(result["page_replayed"] for result in receipts))
        self.assertEqual(2, len(self.queue()))

    def test_invalid_rows_are_quarantined_and_can_be_replayed_individually(self):
        self.enroll()
        page = fixture("late-claim.json")
        correction = dict(page["rows"][0], claim_id="SYN-C-1025", measure="BCS-E",
                          patient_id="CLM-M-4050", dob="1958-08-14", phone_number="202-555-0102")
        page["rows"].append(dict(correction, service_date="bad"))
        first = self.post(page)
        self.assertEqual({"received": 2, "accepted": 1, "duplicates": 0, "quarantined": 1}, first["counts"])
        failed = first["quarantine"][0]
        self.assertIn("service_date", failed["reason"])
        self.assertNotIn("payload", failed)
        self.assertEqual(1, len(self.queue()))
        path = f"/v1/quarantine/{failed['quarantine_id']}/replay"
        still_invalid = self.client.post(path)
        self.assertEqual("quarantined", still_invalid.json()["outcome"])
        replay = self.client.post(path, json={"row": correction})
        self.assertEqual("accepted", replay.json()["outcome"])
        self.assertEqual([], self.queue())
        receipt = self.client.get(f"/v1/ingest/{first['batch_id']}").json()
        self.assertEqual(2, receipt["quarantine"][0]["attempts"])
        self.assertIsNotNone(receipt["quarantine"][0]["resolved_at"])
        self.assertEqual("already_resolved", self.client.post(path, json={"row": correction}).json()["outcome"])

    def test_ambiguous_dob_and_phone_never_attach_claim_to_either_candidate(self):
        page = fixture("enrollment.json")
        twin = dict(page["rows"][0], member_id="SYN-M-000129", name="Robin Hale")
        page["rows"].append(twin)
        self.post(page)
        result = self.post(fixture("late-claim.json"))
        self.assertEqual("identity_ambiguous", result["quarantine"][0]["reason"])
        self.assertEqual("open", self.member()["gaps"][0]["status"])
        self.assertEqual("open", self.member(external_id="SYN-M-000129")["gaps"][0]["status"])

    def test_opt_out_is_excluded_at_equal_time_and_needs_enrollment_to_clear(self):
        self.enroll()
        secondary = fixture("care-team.json")
        secondary["rows"][0]["do_not_call"] = True
        self.post(secondary)
        self.assertTrue(self.member()["opted_out"])
        self.assertNotIn("Robert Hale", [item["display_name"] for item in self.queue()])
        secondary["rows"] = [
            {"patient_id": "CT-9001", "do_not_call": False, "as_of": "2026-10-21T22:00:00Z"}
        ]
        self.post(secondary)
        self.assertTrue(self.member()["opted_out"])
        primary = fixture("enrollment.json")
        primary["rows"] = [{"member_id": DEMO_MEMBER, "updated_at": "2026-10-22T00:00:00Z", "opted_out": False}]
        self.post(primary)
        self.assertFalse(self.member()["opted_out"])
        self.assertEqual("Robert Hale", self.queue()[0]["display_name"])
        self.assertNotIn("Owen Lee", [item["display_name"] for item in self.queue()])

    def test_newer_void_reopens_gap_and_older_claim_cannot_close_it_again(self):
        self.enroll()
        page = fixture("late-claim.json")
        self.post(page)
        void = deepcopy(page)
        void["rows"][0].update(event_at="2026-10-25T09:00:00-07:00", qualifies=False)
        self.post(void)
        earlier = deepcopy(page)
        earlier["rows"][0]["event_at"] = "2026-10-25T08:00:00-07:00"
        self.post(earlier)
        self.assertEqual("open", self.member()["gaps"][0]["status"])
        self.assertEqual("Robert Hale", self.queue()[0]["display_name"])

    def test_lookup_and_import_require_token_and_hide_identity_fields(self):
        self.assertEqual(401, self.client.get("/v1/queue", headers={"Authorization": ""}).status_code)
        self.assertEqual(
            401,
            self.client.post("/v1/ingest", json=fixture("enrollment.json"), headers={"Authorization": ""}).status_code,
        )
        self.enroll()
        member = self.member()
        self.assertNotIn("date_of_birth", member)
        self.assertNotIn("phone", member)
        self.assertNotIn("field_versions", member)


if __name__ == "__main__":
    unittest.main()
