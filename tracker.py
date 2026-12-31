import json
import os
import sys
import time
from datetime import datetime, timezone

import requests
import cloudscraper
from bs4 import BeautifulSoup


# cloudscraper mimics a real browser's TLS fingerprint to bypass anti-bot
scraper = cloudscraper.create_scraper(
    browser={"browser": "chrome", "platform": "windows", "desktop": True}
)


STATUSES = ("tracking", "paused", "bought")


class PriceNotFound(Exception):
    """The page loaded but has no usable price. Retrying will not help."""


class QuotaExceeded(Exception):
    """Every ScraperAPI key was refused (HTTP 401/403). Retrying will not help."""


def parse_price(html, url):
    """Read the selling price from the page's schema.org Product data (JSON-LD)."""
    soup = BeautifulSoup(html, "html.parser")
    isbn = url.rstrip("/").split("/")[-1]

    for tag in soup.find_all("script", type="application/ld+json"):
        try:
            data = json.loads(tag.string or "")
        except ValueError:
            continue
        items = data if isinstance(data, list) else [data]
        for item in items:
            if not isinstance(item, dict) or item.get("@type") != "Product":
                continue
            page_isbn = str(item.get("gtin13") or item.get("sku") or isbn)
            if page_isbn != isbn:
                raise PriceNotFound(f"Page is for a different book ({page_isbn})")
            offers = item.get("offers") or {}
            if isinstance(offers, list):
                offers = offers[0] if offers else {}
            try:
                price = float(str(offers.get("price")).replace(",", ""))
            except ValueError:
                price = 0
            if price > 0:
                return price

    raise PriceNotFound("No price in the page data (site layout may have changed)")


def describe_error(e):
    """Short error text that never contains a URL, since URLs carry API keys."""
    if isinstance(e, (PriceNotFound, QuotaExceeded)):
        return str(e)
    response = getattr(e, "response", None)
    if response is not None:
        return f"HTTP {response.status_code}"
    return type(e).__name__


def fetch_direct(url):
    resp = scraper.get(url, timeout=20)
    resp.raise_for_status()
    return resp.text


def scraperapi_keys():
    """Configured (name, key) pairs, in the order they should be used."""
    names = ("SCRAPER_API_KEY", "SCRAPER_API_KEY_2")
    return [(name, os.environ[name]) for name in names if os.environ.get(name)]


def fetch_via_scraperapi(url):
    """Fetch through ScraperAPI, moving to the next key when one is refused.

    401 means the key is invalid and 403 that its credits are probably used up.
    Other errors are not about the key, so they are raised for a normal retry.
    """
    for name, key in scraperapi_keys():
        # Timeout is generous because ScraperAPI's own anti-bot bypass can take
        # well over 30s.
        payload = {"api_key": key, "url": url}
        resp = requests.get("https://api.scraperapi.com", params=payload, timeout=70)
        if resp.status_code not in (401, 403):
            resp.raise_for_status()
            return resp.text
        # Print the secret's name only, never its value.
        print(f"    ⚠️  {name} refused (HTTP {resp.status_code})")
    raise QuotaExceeded("All ScraperAPI keys were refused (invalid or out of credits)")


def get_price(url):
    """Fetch the selling price, trying a free direct request first.

    ScraperAPI charges for every page it returns, so it is only used when the
    direct request fails (for example because the CI runner's IP is blocked).
    """
    if scraperapi_keys():
        attempts = [fetch_direct, fetch_via_scraperapi, fetch_via_scraperapi]
    else:
        attempts = [fetch_direct] * 3

    for i, fetch in enumerate(attempts):
        try:
            return parse_price(fetch(url), url)
        except Exception as e:
            last = i == len(attempts) - 1
            # A direct request can get a block page instead of the product, so
            # a missing price is only final when no other source is left.
            final = isinstance(e, QuotaExceeded) or (
                isinstance(e, PriceNotFound) and attempts[-1] is fetch
            )
            if last or final:
                raise
            source = "Direct request" if fetch is fetch_direct else "ScraperAPI"
            wait = 3 * (i + 1)
            print(f"    ⚠️  {source} failed ({describe_error(e)}), trying again in {wait}s...")
            time.sleep(wait)


def load_books():
    """Load book list from books.json (same directory as this script).

    Each book has a status: "tracking" (checked every run), "paused", or
    "bought". Only "tracking" books are fetched; the rest keep their history.
    """
    config_path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "books.json")
    with open(config_path, "r", encoding="utf-8") as f:
        books = json.load(f)
    for book in books:
        if book.setdefault("status", "tracking") not in STATUSES:
            raise ValueError(f"books.json: unknown status {book['status']!r} for {book['name']}")
    return books


def _history_path():
    return os.path.join(os.path.dirname(os.path.abspath(__file__)), "price_history.json")


def load_history():
    """Load the recorded prices per book URL (same directory as this script)."""
    path = _history_path()
    if not os.path.exists(path):
        return {}
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)


def save_history(history):
    """Persist the recorded prices per book URL."""
    with open(_history_path(), "w", encoding="utf-8") as f:
        json.dump(history, f, indent=2, ensure_ascii=False)


def record_price(history, url, price):
    """Store the latest price, adding a dated entry only when it changed."""
    entry = history.setdefault(url, {})
    changes = entry.setdefault("history", [])
    if not changes or changes[-1]["price"] != price:
        today = datetime.now(timezone.utc).strftime("%Y-%m-%d")
        changes.append({"date": today, "price": price})
    entry["price"] = price


def fetch_all_prices(books, history):
    """Fetch prices for all books, comparing against history for drops.

    Mutates `history` in place with the latest prices. Returns list of dicts
    with name, url, price/error, previous_price, dropped.
    """
    results = []
    for i, book in enumerate(books):
        name = book["name"]
        url = book["url"]
        try:
            price = get_price(url)
            previous_price = history.get(url, {}).get("price")
            dropped = previous_price is not None and price < previous_price
            results.append({
                "name": name,
                "url": url,
                "price": price,
                "error": None,
                "previous_price": previous_price,
                "dropped": dropped,
            })
            record_price(history, url, price)
            if dropped:
                print(f"  📉 {name}: ₹{previous_price} → ₹{price}")
            else:
                print(f"  ✅ {name}: ₹{price}")
        except Exception as e:
            error = describe_error(e)
            results.append({
                "name": name,
                "url": url,
                "price": None,
                "error": error,
                "previous_price": None,
                "dropped": False,
            })
            print(f"  ❌ {name}: Failed — {error}")
        # Small delay between requests to avoid rate limiting
        if i < len(books) - 1:
            time.sleep(2)
    return results


def build_message(results):
    """Build a formatted price report message (Telegram Markdown)."""
    lines = ["📚 *Bookswagon Price Report*", ""]
    for r in results:
        if r["error"]:
            lines.append(f"❌ *{r['name']}*: Could not fetch price")
            lines.append(f"   Error: {r['error'][:100]}")
        else:
            lines.append(f"📖 *{r['name']}*: ₹{r['price']}")
            lines.append(f"   🔗 {r['url']}")
        lines.append("")
    return "\n".join(lines)


def build_discord_message(results):
    """Build a Discord-formatted price report (uses ** for bold instead of *)."""
    lines = ["📚 **Bookswagon Price Report**", ""]
    for r in results:
        if r["error"]:
            lines.append(f"❌ **{r['name']}**: Could not fetch price")
            lines.append(f"   Error: {r['error'][:100]}")
        else:
            lines.append(f"📖 **{r['name']}**: ₹{r['price']}")
            lines.append(f"   🔗 {r['url']}")
        lines.append("")
    return "\n".join(lines)


def build_drop_alert(results, bold="*"):
    """Build a standalone alert message for books whose price just dropped.

    Returns None if nothing dropped this run.
    """
    dropped = [r for r in results if r["dropped"]]
    if not dropped:
        return None

    lines = [f"{bold}📉 Price Drop Alert!{bold}", ""]
    for r in dropped:
        lines.append(f"📖 {bold}{r['name']}{bold}: ₹{r['previous_price']} → ₹{r['price']}")
        lines.append(f"   🔗 {r['url']}")
        lines.append("")
    return "\n".join(lines)


def build_failure_alert(results, bold="*"):
    """Build an alert listing books that could not be checked, or None."""
    failed = [r for r in results if r["error"]]
    if not failed:
        return None

    lines = [f"{bold}⚠️ Price check failed for {len(failed)} of {len(results)} book(s){bold}", ""]
    for r in failed:
        lines.append(f"❌ {bold}{r['name']}{bold}: {r['error']}")
    return "\n".join(lines)


def split_message(message, limit=1900):
    """Split on line breaks so each part fits Discord's 2000-character limit."""
    parts, current = [], ""
    for line in message.split("\n"):
        line = line[:limit]
        if current and len(current) + len(line) + 1 > limit:
            parts.append(current)
            current = line
        else:
            current = f"{current}\n{line}" if current else line
    if current.strip():
        parts.append(current)
    return parts


# ─── Notification Channels ────────────────────────────────────────────
# Each sender returns False only when a configured channel failed.

def _post(channel, url, **kwargs):
    try:
        resp = requests.post(url, timeout=10, **kwargs)
    except requests.exceptions.RequestException as e:
        print(f"❌ {channel}: failed — {type(e).__name__}")
        return False
    if resp.ok:
        print(f"✅ {channel}: sent")
        return True
    print(f"❌ {channel}: failed — {resp.status_code} {resp.text[:200]}")
    return False


def send_telegram(message):
    """Send message via Telegram Bot API. Requires TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID."""
    token = os.environ.get("TELEGRAM_BOT_TOKEN")
    chat_id = os.environ.get("TELEGRAM_CHAT_ID")
    if not token or not chat_id:
        print("⏭️  Telegram: skipped (secrets not configured)")
        return True
    payload = {"chat_id": chat_id, "text": message, "parse_mode": "Markdown"}
    return _post("Telegram", f"https://api.telegram.org/bot{token}/sendMessage", json=payload)


def send_discord(message):
    """Send message via Discord webhook. Requires DISCORD_WEBHOOK_URL."""
    webhook_url = os.environ.get("DISCORD_WEBHOOK_URL")
    if not webhook_url:
        print("⏭️  Discord: skipped (secret not configured)")
        return True
    # A list, not a generator, so every part is sent even if one fails.
    return all([_post("Discord", webhook_url, json={"content": part}) for part in split_message(message)])


def send_ntfy(message):
    """Send mobile push via ntfy.sh. Requires NTFY_TOPIC."""
    topic = os.environ.get("NTFY_TOPIC")
    if not topic:
        print("⏭️  ntfy: skipped (secret not configured)")
        return True
    # Strip markdown formatting for plain-text push notification
    plain = message.replace("*", "")
    return _post(
        "ntfy",
        f"https://ntfy.sh/{topic}",
        data=plain.encode("utf-8"),
        headers={"Title": "Bookswagon Price Alert", "Priority": "default"},
    )


def notify(message, discord_message):
    """Send to every channel. Returns False if any configured channel failed."""
    return all([send_telegram(message), send_discord(discord_message), send_ntfy(message)])


# ─── Main ─────────────────────────────────────────────────────────────

def main():
    """Run one price check. Returns the process exit code."""
    all_books = load_books()
    books = [b for b in all_books if b["status"] == "tracking"]
    history = load_history()
    print(f"Tracking {len(books)} of {len(all_books)} book(s)...\n")
    if not books:
        print("Nothing to track.")
        return 0

    results = fetch_all_prices(books, history)
    save_history(history)
    delivered = True

    # Immediate alert on price drops, regardless of digest schedule
    drop_alert = build_drop_alert(results, bold="*")
    if drop_alert:
        print("\n--- Sending Price Drop Alerts ---")
        delivered &= notify(drop_alert, build_drop_alert(results, bold="**"))

    # Full digest: always on local runs; on GitHub Actions only on the
    # evening run (SEND_DIGEST=false skips it for the morning run).
    failure_alert = build_failure_alert(results, bold="*")
    if os.environ.get("SEND_DIGEST", "true").lower() == "true":
        message = build_message(results)
        print("\n--- Report ---")
        print(message)
        print("\n--- Sending Digest Notifications ---")
        delivered &= notify(message, build_discord_message(results))
    else:
        print("\n--- Skipping digest (morning run) ---")
        # The digest already lists failures, so only alert when it is skipped.
        if failure_alert:
            print("\n--- Sending Failure Alert ---")
            delivered &= notify(failure_alert, build_failure_alert(results, bold="**"))

    # A non-zero exit turns the GitHub Actions run red.
    if failure_alert:
        print(f"\n{sum(1 for r in results if r['error'])} of {len(results)} book(s) failed")
    if not delivered:
        print("\nAt least one notification was not delivered")
    return 1 if failure_alert or not delivered else 0


if __name__ == "__main__":
    sys.exit(main())
