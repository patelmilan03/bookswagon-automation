# Bookswagon Price Tracker Automation

A Python script that scrapes book prices from Bookswagon and sends notifications via Telegram, Discord, and Ntfy.
It runs completely automatically using GitHub Actions twice a day.

**Dashboard:** https://patelmilan03.github.io/bookswagon-automation/

## How it works
1. **`books.json`**: The list of books, edited from the dashboard or by hand. Each book has a `name`, `url` and `status`:
   - `tracking`: checked on every run
   - `paused`: not checked, can be resumed
   - `bought`: not checked, kept for its price history
   - Optional `"pinned": true` shows the book in the dashboard's Top books. With none pinned, all tracked books are shown.
2. **`tracker.py`**: Reads each price from the product data (JSON-LD) in the Bookswagon page. It tries a free direct request first and only uses **ScraperAPI** if that fails, because ScraperAPI charges for every page it returns.
3. **`price_history.json`**: Updated by the script. Stores the latest price and a dated entry for every price change. Committed back to the repo after each run that changes a price.
4. **GitHub Actions (`.github/workflows/price-tracker.yml`)**: Runs the script at 8:00 AM and 8:00 PM IST every day. GitHub often starts scheduled runs several hours late.
5. **`docs/`**: The dashboard, a static page hosted by GitHub Pages. It reads the two JSON files from this repo and saves edits as commits.

## Dashboard setup
1. In the repository, open **Settings -> Pages**, choose **Deploy from a branch**, then `master` and `/docs`.
2. Open the dashboard and select **Connect to edit**. It links to GitHub's page for creating a fine-grained token. Limit the token to this repository, with **Contents: Read and write**.

Anyone can view the page, because the repository is public. Only someone with a token can edit. The token is stored in that browser only; when it expires, connect a new one.

## Notification schedule
- **Any price drop** (price lower than the last recorded price) triggers an immediate alert on all configured channels, at either run.
- **8:00 PM IST run**: also sends the full digest (every tracked book's current price), regardless of whether anything dropped.
- **8:00 AM IST run**: digest is skipped. You only hear from it if something dropped or a check failed.
- **Any failed check** is reported on all configured channels, and the run is marked as failed (red) in GitHub Actions. Prices that were fetched are still saved.
- **Manual run** (`workflow_dispatch` from the Actions tab): always sends the full digest, same as the evening run.

## Setup Instructions

### 1. Add Books to Track
Use the dashboard, or edit `books.json`:
```json
[
  {
    "name": "Book Title",
    "url": "https://www.bookswagon.com/book/book-title/9781234567890",
    "status": "tracking"
  }
]
```

### 2. GitHub Secrets Configuration
To enable notifications and bypass anti-bot protections, configure the following secrets in your GitHub Repository under **Settings -> Secrets and variables -> Actions -> New repository secret**:

| Secret Name | Required? | Description |
|---|---|---|
| `SCRAPER_API_KEY_2` | Recommended | Used when Bookswagon blocks GitHub's IP. Get a free key (1,000 credits/month) from [ScraperAPI](https://www.scraperapi.com/). |
| `TELEGRAM_BOT_TOKEN` | Optional | Create a bot using [@BotFather](https://t.me/BotFather) on Telegram and paste the token. |
| `TELEGRAM_CHAT_ID` | Optional | Your Telegram Chat ID. (Find via `@userinfobot` or checking bot API updates). |
| `DISCORD_WEBHOOK_URL` | Optional | Create a webhook in your Discord Server's channel settings and paste the URL here. |
| `NTFY_TOPIC` | Optional | A unique topic string for free mobile push notifications using the [Ntfy app](https://ntfy.sh/). |

### 3. Note on GitHub Actions Cron
GitHub Actions automatically disables cron jobs if a repository hasn't had any activity (like a commit) for **60 days**.
Every run that records a price change already commits `price_history.json`, which resets that clock. As a backstop, if 45 days pass with no commit at all (e.g. prices never changed or every run failed), the workflow makes one empty "keepalive" commit — instead of committing on every single run. You don't need to do anything manually!

## Local Testing
If you want to run this locally on your own machine:
1. `pip install -r requirements.txt`
2. `python tracker.py`
3. `python -m unittest` runs the offline tests

*(Note: Local runs don't require the ScraperAPI key, as your home IP is likely not blocked by Bookswagon).*
