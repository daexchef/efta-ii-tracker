# EFTA II Tracker (dynamic, Render-ready)

A small, self-updating web tracker for the **Epstein Files Transparency Act II** (Public Law 119-164), DOJ compliance status, and the related lawsuits.

It is a zero-dependency Node.js 20+ web service: no `npm install`, no build step. The server serves the page and fetches live data **server-side**, so visitors need no API tokens and no scheduled bot routine is required.

## How it stays current

| Source | What is pulled | Notes |
| --- | --- | --- |
| CourtListener public Atom docket feeds (`https://www.courtlistener.com/docket/<id>/feed/`) | Newest docket entries for Blume McGee (75536993), Bensky (75536381), Oklahoma v. Blanche (75542651), McGuire (75556781), Phang (73246595) and Phang's D.C. Circuit appeals (74696600, 74826096, 75147871) | No API key. Shown under each case as **Latest Docket Filings (Live)**. |
| GovInfo BILLSTATUS XML (`https://www.govinfo.gov/bulkdata/BILLSTATUS/119/hr/BILLSTATUS-119hr185.xml`) | Latest action, public law number, record update time | No API key. Shown as the **Live legislative status (GovInfo)** card. |
| Google News RSS search for "Epstein Files Transparency Act" | Top 10 recent headlines (title, source, date, link) | Shown as **Recent coverage (RSS)**, labeled as an automated, unverified news feed. |

- Live data is cached in memory for **15 minutes**. When the cache is stale, the cached copy is served immediately and refreshed in the background (stale-while-revalidate).
- **Refresh Now** calls `/api/tracker?refresh=1`, which forces a fresh upstream check at most **once every 60 seconds**; within that window the cached data is returned with `meta.refreshThrottled: true`.
- If an upstream source fails, the last successful result for that source is served (marked `stale`); if there is none, the page falls back to the verified baseline.
- Narrative content (DOJ compliance figures, case summaries, timeline, key dates) comes from the verified baseline in `data/baseline.json` and is edited by hand.

## Endpoints

- `GET /` — the tracker page (`public/index.html`)
- `GET /healthz` — `200` `{"ok":true}` (Render health check)
- `GET /api/tracker` — baseline data + live data + `meta` (fetchedAt, cacheExpiresAt, per-source health)
- `GET /api/tracker?refresh=1` — same, forcing a refresh (60-second cooldown)
- `GET /api/baseline` — the verified baseline JSON only

## Run locally

```bash
node server.js            # http://localhost:3000
PORT=8080 node server.js  # custom port
```

Optional environment variables: `CACHE_TTL_MS` (default 900000), `REFRESH_COOLDOWN_MS` (default 60000), `UPSTREAM_TIMEOUT_MS` (default 15000).

## Deploy on Render

**Option A — Blueprint:** push this folder to a GitHub repository, then in Render choose **New → Blueprint** and select the repo. `render.yaml` defines a free Node web service.

**Option B — manual:** **New → Web Service**, connect the repo, then set:
- Runtime: **Node**
- Build command: *(leave empty)*
- Start command: `node server.js`
- Health check path: `/healthz`
- Plan: Free (or any)

Render sets `PORT` automatically; the server binds to `0.0.0.0`.

Note: on Render's free plan the service sleeps after inactivity, which clears the in-memory cache; the first request after waking fetches live data again (usually a few seconds).

## Updating the baseline

Edit `data/baseline.json` (same structure as the `DATA` block of the original static tracker, plus `id`, `docketId`, `feedUrl`, `relatedDockets` per case and `liveSources`). The copy embedded in `public/index.html` is only a fallback for when `/api/tracker` cannot be reached.

## Project layout

```
server.js            HTTP server, feed/XML/RSS parsing, cache
package.json         start script, engines >= 20
render.yaml          Render Blueprint
data/baseline.json   verified baseline (Dec 27, 2026)
public/index.html    tracker page (embedded CSS/JS, light/dark mode)
```
