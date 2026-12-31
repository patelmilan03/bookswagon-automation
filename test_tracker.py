"""Offline tests. Run with: python -m unittest"""
import contextlib
import io
import json
import os
import unittest
from unittest import mock

import requests

import tracker

URL = "https://www.bookswagon.com/book/morning-star/9781444759075"


def page(price=1051, isbn="9781444759075"):
    data = {"@type": "Product", "gtin13": isbn, "offers": {"@type": "Offer", "price": price}}
    return f'<script type="application/ld+json">{json.dumps(data)}</script>'


def http_response(status, text=""):
    resp = requests.Response()
    resp.status_code = status
    resp._content = text.encode()
    resp.url = "https://api.scraperapi.com/?api_key=SECRET"
    return resp


class ParsePrice(unittest.TestCase):
    def test_reads_price(self):
        self.assertEqual(tracker.parse_price(page(), URL), 1051.0)
        self.assertEqual(tracker.parse_price(page("1,051.50"), URL), 1051.5)

    def test_rejects_unusable_pages(self):
        for html in ("<html></html>", page(price=0), page(price=None), page(isbn="9780000000000")):
            with self.assertRaises(tracker.PriceNotFound):
                tracker.parse_price(html, URL)


@mock.patch("tracker.time.sleep")
@mock.patch.dict(os.environ, {"SCRAPER_API_KEY": "SECRET"})
class GetPrice(unittest.TestCase):
    def test_direct_success_spends_no_credits(self, _):
        with mock.patch("tracker.scraper.get", return_value=http_response(200, page())), \
                mock.patch("tracker.requests.get") as api:
            self.assertEqual(tracker.get_price(URL), 1051.0)
            api.assert_not_called()

    def test_falls_back_when_direct_is_blocked(self, _):
        with mock.patch("tracker.scraper.get", return_value=http_response(403)), \
                mock.patch("tracker.requests.get", return_value=http_response(200, page())) as api:
            self.assertEqual(tracker.get_price(URL), 1051.0)
            self.assertEqual(api.call_count, 1)

    def test_missing_price_and_quota_are_not_retried(self, _):
        for resp, error in ((http_response(200, "<html>"), tracker.PriceNotFound),
                            (http_response(403), tracker.QuotaExceeded)):
            with mock.patch("tracker.scraper.get", return_value=http_response(403)), \
                    mock.patch("tracker.requests.get", return_value=resp) as api:
                with self.assertRaises(error):
                    tracker.get_price(URL)
                self.assertEqual(api.call_count, 1)

    def test_server_error_is_retried_and_key_never_leaks(self, _):
        with mock.patch("tracker.scraper.get", return_value=http_response(403)), \
                mock.patch("tracker.requests.get", return_value=http_response(500)) as api:
            with self.assertRaises(requests.HTTPError) as caught:
                tracker.get_price(URL)
        self.assertEqual(api.call_count, 2)
        self.assertIn("SECRET", str(caught.exception))
        self.assertEqual(tracker.describe_error(caught.exception), "HTTP 500")


@mock.patch("tracker.time.sleep")
@mock.patch("tracker.scraper.get", return_value=http_response(403))
@mock.patch.dict(os.environ, {"SCRAPER_API_KEY": "FIRST", "SCRAPER_API_KEY_2": "SECOND"})
class BackupKey(unittest.TestCase):
    def keys_used(self, responses, error=None):
        out = io.StringIO()
        with mock.patch("tracker.requests.get", side_effect=responses) as api, \
                contextlib.redirect_stdout(out):
            if error:
                with self.assertRaises(error):
                    tracker.get_price(URL)
            else:
                self.assertEqual(tracker.get_price(URL), 1051.0)
        self.assertNotIn("FIRST", out.getvalue())
        self.assertNotIn("SECOND", out.getvalue())
        return [c.kwargs["params"]["api_key"] for c in api.call_args_list]

    def test_backup_is_untouched_while_first_key_works(self, *_):
        self.assertEqual(self.keys_used([http_response(200, page())]), ["FIRST"])

    def test_backup_is_used_when_first_key_is_refused(self, *_):
        for status in (401, 403):
            used = self.keys_used([http_response(status), http_response(200, page())])
            self.assertEqual(used, ["FIRST", "SECOND"])

    def test_server_error_does_not_switch_keys(self, *_):
        used = self.keys_used([http_response(500), http_response(200, page())])
        self.assertEqual(used, ["FIRST", "FIRST"])

    def test_both_refused_fails_without_retrying(self, *_):
        used = self.keys_used([http_response(403), http_response(403)], tracker.QuotaExceeded)
        self.assertEqual(used, ["FIRST", "SECOND"])

    def test_backup_alone_is_enough(self, *_):
        with mock.patch.dict(os.environ, {"SCRAPER_API_KEY": ""}):  # unset secrets arrive empty
            self.assertEqual(self.keys_used([http_response(200, page())]), ["SECOND"])


class Main(unittest.TestCase):
    BOOKS = [{"name": "A", "url": "u/a", "status": "tracking"},
             {"name": "B", "url": "u/b", "status": "tracking"},
             {"name": "C", "url": "u/c", "status": "bought"}]

    def run_main(self, prices, digest="false", discord_status=204):
        """prices: url -> price, or None for a failure. Returns (exit code, saved history, messages)."""
        def get_price(url):
            if prices[url] is None:
                raise tracker.PriceNotFound("gone")
            return prices[url]

        history = {"u/a": {"price": 100.0, "history": [{"date": "2026-01-01", "price": 100.0}]},
                   "u/c": {"price": 5.0, "history": [{"date": "2026-01-01", "price": 5.0}]}}
        env = {"DISCORD_WEBHOOK_URL": "https://discord.test/x", "SEND_DIGEST": digest}
        with mock.patch.dict(os.environ, env, clear=True), \
                mock.patch("tracker.load_books", return_value=self.BOOKS), \
                mock.patch("tracker.load_history", return_value=history), \
                mock.patch("tracker.save_history") as save, \
                mock.patch("tracker.time.sleep"), \
                mock.patch("tracker.get_price", side_effect=get_price), \
                mock.patch("tracker.requests.post", return_value=http_response(discord_status)) as post:
            code = tracker.main()
        return code, save.call_args[0][0], [c.kwargs["json"]["content"] for c in post.call_args_list]

    def test_success_is_quiet(self):
        code, history, sent = self.run_main({"u/a": 100.0, "u/b": 50.0})
        self.assertEqual((code, sent), (0, []))
        self.assertEqual(len(history["u/a"]["history"]), 1)
        self.assertEqual(history["u/b"]["price"], 50.0)
        self.assertEqual(history["u/c"]["price"], 5.0)

    def test_one_failure_exits_1_alerts_and_keeps_other_prices(self):
        code, history, sent = self.run_main({"u/a": 90.0, "u/b": None})
        self.assertEqual(code, 1)
        self.assertEqual([h["price"] for h in history["u/a"]["history"]], [100.0, 90.0])
        self.assertEqual(len(sent), 2)  # price drop + failure alert
        self.assertIn("failed for 1 of 2", sent[1])

    def test_undelivered_notification_exits_1(self):
        code, _, sent = self.run_main({"u/a": 100.0, "u/b": 50.0}, digest="true", discord_status=500)
        self.assertEqual((code, len(sent)), (1, 1))

    def test_split_message_loses_nothing(self):
        text = "\n".join(f"line {i} " + "x" * 80 for i in range(100))
        parts = tracker.split_message(text)
        self.assertTrue(all(len(p) <= 1900 for p in parts))
        self.assertEqual("\n".join(parts), text)


if __name__ == "__main__":
    unittest.main()
