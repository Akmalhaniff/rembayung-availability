# Rembayung Table Watch

Live dine-in and takeaway availability for Rembayung (Kampung Baru) on **Grab Dine Out**,
for every party size from 4 to 8. All times are Malaysia Time (MYT).

Grab Dine Out runs on Chope, so `fetcher.js` reads the same slots from Chope's booking API:
one calendar call per party size, then the time slots for each open date, each tagged
Dine In or Take Away.

## How it runs

```
GitHub Actions (every 5 min) ──ping──▶ Cloud Run server (/api/cron)
                                         │ scans all party sizes, sends Telegram alerts
                                         └─ saves availability.json + opened.json to this repo
        └─ if the ping fails: scans inside GitHub Actions and commits the data itself

GitHub Pages / Cloud Run serve index.html, which reads availability.json
```

## Files

- `index.html` — the website (party-size filter, dine-in and takeaway side by side, alerts)
- `fetcher.js` — Grab/Chope scanner (`node fetcher.js` runs it once)
- `server.js` — Express server for Cloud Run (`/api/cron`, `/api/status`, `/api/run-job`, `/api/telegram-test`)
- `github-store.js` — saves/restores the data files in this repo so they survive restarts
- `.github/workflows/trigger-check.yml` — 5-minute ping, with an Actions fallback
- `.github/workflows/pages.yml` — GitHub Pages deploy

## Setup

1. **Cloud Run environment variables:**
   - `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`
   - `GITHUB_TOKEN`: a fine-grained token for this repo only, with **Contents: Read and write**
2. **GitHub repo → Settings → Secrets and variables → Actions:**
   - Variable `CRON_URL`: the *published* Cloud Run URL ending in `/api/cron`, not the
     login-protected preview URL.
   - Secrets `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID`, used by the fallback.
3. **Repo Settings → Pages → Source:** GitHub Actions.

Run locally: `npm install`, then `npm start` and open http://localhost:3000.
