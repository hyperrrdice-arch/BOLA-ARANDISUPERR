import json
from pathlib import Path
import sqlite3
import tempfile
import unittest
from contextlib import closing
from unittest.mock import Mock, patch

import collect


DAY = "2026-12-25"
OTHER = "2026-12-24"
MIDNIGHT = 1798156800
KEY = "mock-goal-bearer-secret"


def fixture(fixture_id, day=DAY):
    return {"id": fixture_id, "matchDate": day}


def page(items, offset=0, total=None, more=False):
    return {"success": True, "data": items, "pagination": {
        "offset": offset, "total": len(items) if total is None else total, "hasMore": more,
    }}


class CollectorTest(unittest.TestCase):
    def setUp(self):
        root = Path(self.enter_temp())
        self.path = root / "goal.db"
        self.key = root / "key.txt"
        self.key.write_text("Bearer " + KEY, encoding="ascii")
        self.now = MIDNIGHT + 600
        self.conn = Mock()
        self.http = self.start_patch(collect.http.client, "HTTPSConnection", return_value=self.conn)
        self.start_patch(collect.time, "time", side_effect=lambda: self.now)
        self.sleep = self.start_patch(collect.time, "sleep")

    def enter_temp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        return temp.name

    def start_patch(self, obj, name, **options):
        mock_patch = patch.object(obj, name, **options)
        self.addCleanup(mock_patch.stop)
        return mock_patch.start()

    def response(self, payload=None, status=200, left=999, reset=None, retry=None):
        response = Mock(status=status)
        headers = {
            "x-ratelimit-remaining": str(left),
            "x-ratelimit-reset": str(reset if reset is not None else MIDNIGHT + 86400),
            "retry-after": retry,
        }
        response.getheader.side_effect = headers.get
        response.read.return_value = json.dumps(payload).encode()
        return response

    def rows(self, sql):
        with closing(sqlite3.connect(self.path)) as db:
            return db.execute(sql).fetchall()

    def test_complete_pagination_and_verified_skip(self):
        self.conn.getresponse.side_effect = [
            self.response(page([fixture("a")], total=2, more=True)),
            self.response(page([fixture("b")], offset=1, total=2), left=998),
        ]
        collect.collect(self.path, self.key, [DAY, DAY])
        collect.collect(self.path, self.key, [DAY])
        self.assertEqual(self.rows("SELECT dt,n,pages FROM batches"), [(DAY, 2, 2)])
        self.assertEqual(self.rows("SELECT id FROM fixtures ORDER BY id"), [("a",), ("b",)])
        self.assertEqual(self.conn.request.call_count, 2)
        url = self.conn.request.call_args.args[1]
        self.assertTrue(url.endswith("&offset=1"))
        self.assertNotIn(KEY, url)
        self.assertEqual(self.conn.request.call_args.kwargs["headers"]["Authorization"], "Bearer " + KEY)
        self.assertEqual(self.rows("SELECT reset_at FROM calls"), [(MIDNIGHT + 86400,)] * 2)

    def test_partial_refresh_preserves_old_rows_then_empty_batch_replaces_one_day(self):
        self.conn.getresponse.side_effect = [
            self.response(page([fixture("old")])),
            self.response(page([fixture("other", OTHER)]), left=998),
        ]
        collect.collect(self.path, self.key, [DAY, OTHER])
        self.now += 86400
        next_reset = MIDNIGHT + 172800
        self.conn.getresponse.side_effect = [
            self.response(page([fixture("new")], total=2, more=True), reset=next_reset),
            self.response(page([fixture("new")], offset=1, total=2), reset=next_reset),
        ]
        before = self.rows("SELECT * FROM batches ORDER BY dt")
        with self.assertRaises(ValueError):
            collect.collect(self.path, self.key, [DAY])
        self.assertEqual(self.rows("SELECT * FROM batches ORDER BY dt"), before)
        self.assertEqual(self.rows("SELECT id FROM fixtures ORDER BY id"), [("old",), ("other",)])
        self.conn.getresponse.side_effect = [self.response(page([]), reset=next_reset)]
        collect.collect(self.path, self.key, [DAY])
        self.assertEqual(self.rows("SELECT id FROM fixtures"), [("other",)])
        self.assertEqual(self.rows("SELECT n,pages FROM batches WHERE dt='2026-12-25'"), [(0, 1)])

    def test_retry_counts_and_restart_stops_at_local_budget(self):
        self.conn.getresponse.side_effect = [
            OSError("private transport detail"),
            self.response(status=503, retry="7"),
            self.response(page([fixture("a")], total=2, more=True)),
        ]
        collect.collect(self.path, self.key, [DAY], budget=3)
        collect.collect(self.path, self.key, [DAY], budget=3)
        self.assertEqual(self.rows("SELECT status FROM calls ORDER BY id"), [(None,), (503,), (200,)])
        self.assertEqual(self.rows("SELECT * FROM batches"), [])
        self.sleep.assert_any_call(7)

    def test_429_persists_until_reset(self):
        self.conn.getresponse.side_effect = [self.response(status=429, left=0)]
        collect.collect(self.path, self.key, [DAY])
        collect.collect(self.path, self.key, [DAY])
        self.assertEqual(self.rows("SELECT status, reset_at FROM calls"), [(429, MIDNIGHT + 86400)])
        self.now += 86400
        self.conn.getresponse.side_effect = [
            self.response(page([]), reset=MIDNIGHT + 172800),
        ]
        collect.collect(self.path, self.key, [DAY])
        self.assertEqual(self.rows("SELECT dt FROM batches"), [(DAY,)])

    def test_success_without_rate_headers_never_publishes_batch(self):
        response = self.response(page([fixture("a")]))
        response.getheader.side_effect = lambda name: None
        self.conn.getresponse.return_value = response
        with self.assertRaisesRegex(ValueError, "^header kuota GOAL tidak valid$"):
            collect.collect(self.path, self.key, [DAY])
        self.assertEqual(self.rows("SELECT status, reset_at FROM calls"), [(200, None)])
        self.assertEqual(self.rows("SELECT * FROM batches"), [])

    def test_provider_reserve_stops_mid_batch_and_across_restart(self):
        self.conn.getresponse.side_effect = [
            self.response(page([fixture("a")], total=2, more=True), left=50),
        ]
        collect.collect(self.path, self.key, [DAY])
        collect.collect(self.path, self.key, [DAY])
        self.assertEqual(self.conn.request.call_count, 1)
        self.assertEqual(self.rows("SELECT * FROM fixtures"), [])

    def test_statistics_skips_cached_and_keeps_404_retryable(self):
        self.conn.getresponse.side_effect = [
            self.response(page([fixture("a"), fixture("b")])),
            self.response({"success": True, "fixtureId": "a", "data": {"match": {"shots": 8}}}),
            self.response(status=404),
            self.response({"success": True, "fixtureId": "b", "data": {"match": {}}}),
        ]
        collect.collect(self.path, self.key, [DAY])
        collect.statistics(self.path, self.key, ["a", "b", "a"])
        self.assertEqual(self.rows("SELECT id,payload FROM stats"), [("a", '{"shots":8}')])
        collect.statistics(self.path, self.key, ["a", "b"])
        self.assertEqual(self.rows("SELECT id FROM stats ORDER BY id"), [("a",), ("b",)])
        self.assertEqual(self.conn.request.call_count, 4)

    def test_cross_date_id_cannot_erase_other_date(self):
        self.conn.getresponse.side_effect = [
            self.response(page([fixture("same", OTHER)])),
            self.response(page([fixture("same")])),
        ]
        with self.assertRaises(ValueError):
            collect.collect(self.path, self.key, [OTHER, DAY])
        self.assertEqual(self.rows("SELECT id,dt FROM fixtures"), [("same", OTHER)])
        self.assertEqual(self.rows("SELECT dt FROM batches"), [(OTHER,)])

    def test_secret_in_response_is_not_persisted_or_exposed(self):
        response = self.response()
        response.read.return_value = (
            '{"success":true,"secret":"\\u006d' + KEY[1:] + '"}'
        ).encode()
        self.conn.getresponse.return_value = response
        with self.assertRaisesRegex(ValueError, "^muatan GOAL tidak aman$"):
            collect.collect(self.path, self.key, [DAY])
        self.assertEqual(self.rows("SELECT response_hash FROM calls"), [(None,)])
        self.assertEqual(self.rows("SELECT * FROM fixtures"), [])


if __name__ == "__main__":
    unittest.main()
