"use strict";
/*
 * EFTA II Tracker — zero-dependency Node.js 20+ web service for Render.
 *
 * Serves public/index.html and GET /api/tracker, which merges the verified
 * baseline (data/baseline.json) with live data fetched server-side:
 *   - CourtListener public Atom docket feeds (5 tracked lawsuits + Phang appeals)
 *   - GovInfo BILLSTATUS XML for H.R. 185 (119th Congress)
 *   - Google News RSS headlines (automated, not verified)
 *
 * Live data is cached in memory for 15 minutes, refreshed in the background
 * when stale (stale-while-revalidate), and falls back to the last good data
 * (or the baseline) if an upstream source fails.
 */

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");

const PORT = Number(process.env.PORT) || 3000;
const HOST = "0.0.0.0";
const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, "public");
const BASELINE_PATH = path.join(ROOT, "data", "baseline.json");

const CACHE_TTL_MS = Number(process.env.CACHE_TTL_MS) || 15 * 60 * 1000;
const REFRESH_COOLDOWN_MS = Number(process.env.REFRESH_COOLDOWN_MS) || 60 * 1000;
const UPSTREAM_TIMEOUT_MS = Number(process.env.UPSTREAM_TIMEOUT_MS) || 15000;
const MAX_ENTRIES_PER_FEED = 15;
const USER_AGENT = "EFTA-II-Tracker/1.0 (Render web service; public feed reader)";

function loadBaseline() {
  return JSON.parse(fs.readFileSync(BASELINE_PATH, "utf8"));
}
let baseline = loadBaseline();

/* ------------------------------------------------------------------ */
/* XML helpers (small, dependency-free, good enough for Atom/RSS/BILLSTATUS) */
/* ------------------------------------------------------------------ */

function decodeEntities(s) {
  if (s == null) return "";
  return String(s)
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => safeCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => safeCodePoint(parseInt(d, 10)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}
function safeCodePoint(n) {
  try { return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : ""; } catch { return ""; }
}
function stripTags(s) {
  return String(s || "").replace(/<[^>]*>/g, " ");
}
function cleanText(s) {
  // Decode entities, strip any markup (possibly entity-encoded), collapse whitespace.
  let t = decodeEntities(s);
  if (/<[a-z!\/]/i.test(t)) t = decodeEntities(stripTags(t));
  return t.replace(/\s+/g, " ").trim();
}
function tagText(xml, tag) {
  const re = new RegExp("<" + tag + "(?:\\s[^>]*)?(?:/>|>([\\s\\S]*?)</" + tag + ">)", "i");
  const m = re.exec(xml);
  return m ? (m[1] == null ? "" : m[1]) : null;
}
function blocks(xml, tag) {
  const re = new RegExp("<" + tag + "(?:\\s[^>]*)?>([\\s\\S]*?)</" + tag + ">", "gi");
  const out = [];
  let m;
  while ((m = re.exec(xml))) out.push(m[1]);
  return out;
}
function attr(tagSrc, name) {
  const m = new RegExp("\\s" + name + "\\s*=\\s*(\"([^\"]*)\"|'([^']*)')", "i").exec(tagSrc);
  return m ? decodeEntities(m[2] != null ? m[2] : m[3]) : null;
}
function links(xml) {
  return (xml.match(/<link\b[^>]*>/gi) || []).map((t) => ({
    href: attr(t, "href"),
    rel: attr(t, "rel"),
    type: attr(t, "type"),
  }));
}
function safeUrl(u) {
  if (!u) return null;
  try {
    const url = new URL(u);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
  } catch { return null; }
}
function isoOrNull(s) {
  if (!s) return null;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}
function dateOnly(s) {
  // CourtListener publishes docket dates as midnight Pacific; keep the calendar date.
  if (!s) return null;
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(String(s).trim());
  return m ? m[1] : null;
}

/* ------------------------------------------------------------------ */
/* Upstream fetch                                                      */
/* ------------------------------------------------------------------ */

async function fetchText(url, attempt = 0) {
  try {
    return await fetchTextOnce(url);
  } catch (err) {
    // One retry for transient upstream throttling / server errors.
    if (attempt === 0 && /HTTP (429|5\d\d)|timeout/.test(String(err && err.message))) {
      await new Promise((r) => setTimeout(r, 1500));
      return fetchText(url, 1);
    }
    throw err;
  }
}

async function fetchTextOnce(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), UPSTREAM_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      redirect: "follow",
      headers: {
        "User-Agent": USER_AGENT,
        Accept: "application/atom+xml, application/rss+xml, application/xml, text/xml;q=0.9, */*;q=0.5",
      },
    });
    const body = await res.text();
    if (!res.ok) throw new Error("HTTP " + res.status);
    return { status: res.status, body };
  } catch (err) {
    if (err && err.name === "AbortError") throw new Error("timeout after " + UPSTREAM_TIMEOUT_MS + " ms");
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/* ------------------------------------------------------------------ */
/* Parsers                                                             */
/* ------------------------------------------------------------------ */

function parseAtomFeed(xml) {
  if (!/<feed[\s>]/i.test(xml)) throw new Error("response is not an Atom feed");
  const head = xml.split(/<entry[\s>]/i)[0];
  const feedUpdated = isoOrNull(cleanText(tagText(head, "updated")));
  const feedTitle = cleanText(tagText(head, "title"));
  const entries = blocks(xml, "entry").map((e) => {
    const ls = links(e);
    const alt = ls.find((l) => !l.rel || l.rel === "alternate");
    const enclosure = ls.find((l) => l.rel === "enclosure");
    const title = cleanText(tagText(e, "title"));
    const published = cleanText(tagText(e, "published")) || cleanText(tagText(e, "updated"));
    const numMatch = /^Entry #(\d+)/i.exec(title);
    const summary = cleanText(tagText(e, "summary")) || cleanText(tagText(e, "content"));
    return {
      title,
      entryNumber: numMatch ? Number(numMatch[1]) : null,
      kind: /^Minute entry/i.test(title) ? "minute" : "entry",
      date: dateOnly(published),
      published: published || null,
      link: safeUrl(alt && alt.href) || safeUrl(cleanText(tagText(e, "id"))),
      documentUrl: safeUrl(enclosure && enclosure.href),
      documentOnCourtListener: !!(enclosure && enclosure.href && /storage\.courtlistener\.com/i.test(enclosure.href)),
      summary,
    };
  });
  entries.sort((a, b) => String(b.published || "").localeCompare(String(a.published || "")) || ((b.entryNumber || 0) - (a.entryNumber || 0)));
  return { feedTitle, feedUpdated, entries };
}

function parseBillStatus(xml) {
  if (!/<billStatus[\s>]/i.test(xml)) throw new Error("response is not BILLSTATUS XML");
  const billStart = xml.indexOf("<bill>");
  const bill = billStart >= 0 ? xml.slice(billStart) : xml;
  // Related bills embedded in the record also carry <latestAction>; the bill's own
  // latestAction is the last one in the document, just before </bill>.
  const laMatches = [...bill.matchAll(/<latestAction>([\s\S]*?)<\/latestAction>/g)];
  const la = laMatches.length ? laMatches[laMatches.length - 1][1] : "";
  const lawsBlock = tagText(bill, "laws") || "";
  const laws = blocks(lawsBlock, "item").map((it) => ({
    type: cleanText(tagText(it, "type")),
    number: cleanText(tagText(it, "number")),
  }));
  const pub = laws.find((l) => /public law/i.test(l.type));
  // The bill's current title sits directly before <titles>.
  const titlesIdx = bill.indexOf("<titles>");
  const before = titlesIdx > 0 ? bill.slice(0, titlesIdx) : bill;
  const titleMatches = [...before.matchAll(/<title>([\s\S]*?)<\/title>/g)];
  const title = titleMatches.length ? cleanText(titleMatches[titleMatches.length - 1][1]) : null;
  const actionsBlock = tagText(bill, "actions") || "";
  const recentActions = blocks(actionsBlock, "item").slice(0, 8).map((it) => ({
    date: cleanText(tagText(it, "actionDate")),
    text: cleanText(tagText(it, "text")),
    type: cleanText(tagText(it, "type")) || null,
  }));
  return {
    congress: Number(cleanText(tagText(bill, "congress"))) || null,
    billType: cleanText(tagText(bill, "type")) || null,
    billNumber: cleanText(tagText(bill, "number")) || null,
    title,
    latestAction: {
      date: cleanText(tagText(la, "actionDate")) || null,
      text: cleanText(tagText(la, "text")) || null,
    },
    laws,
    publicLaw: pub ? pub.number : null,
    updateDate: isoOrNull(cleanText(tagText(bill, "updateDate"))),
    updateDateIncludingText: isoOrNull(cleanText(tagText(bill, "updateDateIncludingText"))),
    legislationUrl: safeUrl(cleanText(tagText(bill, "legislationUrl"))),
    recentActions,
  };
}

function parseRss(xml, maxItems) {
  if (!/<rss[\s>]|<feed[\s>]/i.test(xml)) throw new Error("response is not an RSS feed");
  const items = blocks(xml, "item").map((it) => {
    const rawTitle = cleanText(tagText(it, "title"));
    const sourceTag = /<source\b([^>]*)>([\s\S]*?)<\/source>/i.exec(it);
    const source = sourceTag ? cleanText(sourceTag[2]) : null;
    let title = rawTitle;
    if (source && title.endsWith(" - " + source)) title = title.slice(0, -(" - " + source).length);
    const pub = cleanText(tagText(it, "pubDate"));
    return {
      title,
      source: source || (rawTitle.includes(" - ") ? rawTitle.split(" - ").pop() : null),
      sourceUrl: sourceTag ? safeUrl(attr(sourceTag[1], "url")) : null,
      date: isoOrNull(pub),
      link: safeUrl(cleanText(tagText(it, "link"))),
    };
  });
  items.sort((a, b) => String(b.date || "").localeCompare(String(a.date || "")));
  const seen = new Set();
  const deduped = items.filter((i) => {
    const k = i.title.toLowerCase();
    if (!i.title || seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  return { total: items.length, items: deduped.slice(0, maxItems) };
}

/* ------------------------------------------------------------------ */
/* Live data cache                                                     */
/* ------------------------------------------------------------------ */

const state = {
  live: null,          // last assembled live payload (may contain per-source fallbacks)
  fetchedAt: 0,        // ms of last completed upstream refresh attempt
  refreshing: null,    // in-flight refresh promise
  lastGood: {          // last successful result per source/feed, for graceful fallback
    feeds: new Map(),
    govinfo: null,
    news: null,
  },
};

function feedTargets() {
  const targets = [];
  for (const c of baseline.cases) {
    targets.push({ caseId: c.id, docketId: c.docketId, label: c.name, url: c.feedUrl, primary: true });
    for (const r of c.relatedDockets || []) {
      targets.push({ caseId: c.id, docketId: r.docketId, label: r.label, url: r.feedUrl, primary: false });
    }
  }
  return targets;
}

async function refreshFeed(t, nowIso) {
  const key = String(t.docketId);
  try {
    const { status, body } = await fetchText(t.url);
    const parsed = parseAtomFeed(body);
    const result = {
      caseId: t.caseId, docketId: t.docketId, label: t.label, feedUrl: t.url, primary: t.primary,
      ok: true, httpStatus: status, error: null, stale: false,
      fetchedAt: nowIso, feedTitle: parsed.feedTitle, feedUpdated: parsed.feedUpdated,
      entryCount: parsed.entries.length,
      entries: parsed.entries.slice(0, MAX_ENTRIES_PER_FEED),
    };
    state.lastGood.feeds.set(key, result);
    return result;
  } catch (err) {
    const prev = state.lastGood.feeds.get(key);
    if (prev) return { ...prev, ok: false, stale: true, error: String(err.message || err), lastAttemptAt: nowIso };
    return {
      caseId: t.caseId, docketId: t.docketId, label: t.label, feedUrl: t.url, primary: t.primary,
      ok: false, httpStatus: null, error: String(err.message || err), stale: false,
      fetchedAt: null, feedTitle: null, feedUpdated: null, entryCount: 0, entries: [], lastAttemptAt: nowIso,
    };
  }
}

async function refreshGovinfo(nowIso) {
  const src = baseline.liveSources.govinfo;
  try {
    const { status, body } = await fetchText(src.url);
    const parsed = parseBillStatus(body);
    const result = { ok: true, httpStatus: status, error: null, stale: false, fetchedAt: nowIso, url: src.url, ...parsed };
    state.lastGood.govinfo = result;
    return result;
  } catch (err) {
    const prev = state.lastGood.govinfo;
    if (prev) return { ...prev, ok: false, stale: true, error: String(err.message || err), lastAttemptAt: nowIso };
    return { ok: false, httpStatus: null, error: String(err.message || err), stale: false, fetchedAt: null, url: src.url, lastAttemptAt: nowIso };
  }
}

async function refreshNews(nowIso) {
  const src = baseline.liveSources.news;
  try {
    const { status, body } = await fetchText(src.url);
    const parsed = parseRss(body, src.maxItems || 10);
    const result = {
      ok: true, httpStatus: status, error: null, stale: false, fetchedAt: nowIso, url: src.url,
      label: src.label, note: "Automated news feed — headlines are not verified and are separate from primary court filings.",
      totalAvailable: parsed.total, items: parsed.items,
    };
    state.lastGood.news = result;
    return result;
  } catch (err) {
    const prev = state.lastGood.news;
    if (prev) return { ...prev, ok: false, stale: true, error: String(err.message || err), lastAttemptAt: nowIso };
    return { ok: false, httpStatus: null, error: String(err.message || err), stale: false, fetchedAt: null, url: src.url, label: src.label, items: [], lastAttemptAt: nowIso };
  }
}

async function refreshAll() {
  const started = Date.now();
  const nowIso = new Date(started).toISOString();
  const targets = feedTargets();
  const [feeds, govinfo, news] = await Promise.all([
    Promise.all(targets.map((t) => refreshFeed(t, nowIso))),
    refreshGovinfo(nowIso),
    refreshNews(nowIso),
  ]);

  const cases = {};
  for (const c of baseline.cases) {
    const mine = feeds.filter((f) => f.caseId === c.id);
    const primary = mine.find((f) => f.primary) || null;
    cases[c.id] = {
      docketId: c.docketId,
      ok: !!(primary && primary.ok),
      stale: !!(primary && primary.stale),
      error: primary ? primary.error : "no feed",
      feedUpdated: primary ? primary.feedUpdated : null,
      entryCount: primary ? primary.entryCount : 0,
      entries: primary ? primary.entries : [],
      related: mine.filter((f) => !f.primary).map((f) => ({
        docketId: f.docketId, label: f.label, feedUrl: f.feedUrl, ok: f.ok, stale: f.stale, error: f.error,
        feedUpdated: f.feedUpdated, entryCount: f.entryCount, entries: f.entries,
      })),
    };
  }

  const primaryFeeds = feeds.filter((f) => f.primary);
  const clOk = feeds.every((f) => f.ok);
  state.live = {
    courtlistener: {
      ok: clOk,
      primaryFeedsOk: primaryFeeds.filter((f) => f.ok).length,
      primaryFeedsTotal: primaryFeeds.length,
      feedsOk: feeds.filter((f) => f.ok).length,
      feedsTotal: feeds.length,
      entryCount: feeds.reduce((n, f) => n + f.entryCount, 0),
      cases,
      feeds: feeds.map((f) => ({
        caseId: f.caseId, docketId: f.docketId, label: f.label, feedUrl: f.feedUrl, primary: f.primary,
        ok: f.ok, stale: f.stale, httpStatus: f.httpStatus, error: f.error, fetchedAt: f.fetchedAt,
        feedUpdated: f.feedUpdated, entryCount: f.entryCount,
      })),
    },
    govinfo,
    news,
  };
  state.fetchedAt = Date.now();
  console.log("[refresh] %dms courtlistener %d/%d feeds ok, govinfo %s, news %s (%d items)",
    Date.now() - started, state.live.courtlistener.feedsOk, feeds.length,
    govinfo.ok ? "ok" : "ERR " + govinfo.error, news.ok ? "ok" : "ERR " + news.error, (news.items || []).length);
  return state.live;
}

function startRefresh() {
  if (!state.refreshing) {
    state.refreshing = refreshAll()
      .catch((err) => { console.error("[refresh] failed:", err); return state.live; })
      .finally(() => { state.refreshing = null; });
  }
  return state.refreshing;
}

async function getLive({ force }) {
  const now = Date.now();
  const info = { servedFrom: "live", refreshThrottled: false, refreshing: false };
  if (!state.live) {
    // Cold start (or first request after a failed cold start): wait for fresh data.
    if (state.refreshing) await state.refreshing; else await startRefresh();
    info.servedFrom = "live";
    return info;
  }
  const age = now - state.fetchedAt;
  if (force) {
    if (age < REFRESH_COOLDOWN_MS) {
      info.servedFrom = "cache";
      info.refreshThrottled = true;
      return info;
    }
    if (state.refreshing) await state.refreshing; else await startRefresh();
    info.servedFrom = "live-refresh";
    return info;
  }
  if (age < CACHE_TTL_MS) {
    info.servedFrom = "cache";
    return info;
  }
  // Stale: serve cached data immediately and refresh in the background.
  startRefresh();
  info.servedFrom = "stale-revalidating";
  info.refreshing = true;
  return info;
}

function buildPayload(info) {
  const fetchedAt = state.fetchedAt ? new Date(state.fetchedAt).toISOString() : null;
  const expires = state.fetchedAt ? new Date(state.fetchedAt + CACHE_TTL_MS).toISOString() : null;
  const live = state.live || { courtlistener: null, govinfo: null, news: null };
  const cl = live.courtlistener;
  const gi = live.govinfo;
  const nw = live.news;
  return {
    ...baseline,
    baselineUpdated: baseline.lastUpdated,
    live: {
      courtlistener: cl,
      govinfo: gi,
      news: nw,
    },
    meta: {
      generatedAt: new Date().toISOString(),
      fetchedAt,
      cacheExpiresAt: expires,
      cacheTtlSeconds: Math.round(CACHE_TTL_MS / 1000),
      refreshCooldownSeconds: Math.round(REFRESH_COOLDOWN_MS / 1000),
      servedFrom: info.servedFrom,
      refreshThrottled: info.refreshThrottled,
      refreshing: info.refreshing,
      sources: {
        courtlistener: cl ? {
          ok: cl.ok, feedsOk: cl.feedsOk, feedsTotal: cl.feedsTotal,
          primaryFeedsOk: cl.primaryFeedsOk, primaryFeedsTotal: cl.primaryFeedsTotal,
          count: cl.entryCount,
          errors: cl.feeds.filter((f) => !f.ok).map((f) => ({ docketId: f.docketId, error: f.error, stale: f.stale })),
        } : { ok: false, count: 0, error: "not fetched" },
        govinfo: gi ? {
          ok: gi.ok, stale: gi.stale, error: gi.error, httpStatus: gi.httpStatus, fetchedAt: gi.fetchedAt,
          count: (gi.recentActions || []).length, publicLaw: gi.publicLaw || null,
          latestAction: gi.latestAction || null, updateDate: gi.updateDate || null,
        } : { ok: false, count: 0, error: "not fetched" },
        news: nw ? {
          ok: nw.ok, stale: nw.stale, error: nw.error, httpStatus: nw.httpStatus, fetchedAt: nw.fetchedAt,
          count: (nw.items || []).length,
        } : { ok: false, count: 0, error: "not fetched" },
      },
    },
  };
}

/* ------------------------------------------------------------------ */
/* HTTP server                                                         */
/* ------------------------------------------------------------------ */

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
};

function sendJson(res, status, obj, extraHeaders) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...(extraHeaders || {}),
  });
  res.end(body);
}

function serveStatic(res, urlPath) {
  const rel = urlPath === "/" ? "index.html" : decodeURIComponent(urlPath).replace(/^\/+/, "");
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR + path.sep) && file !== path.join(PUBLIC_DIR, "index.html")) {
    res.writeHead(403); res.end("Forbidden"); return;
  }
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not found");
      return;
    }
    res.writeHead(200, {
      "Content-Type": MIME[path.extname(file).toLowerCase()] || "application/octet-stream",
      "Cache-Control": "no-cache",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "strict-origin-when-cross-origin",
    });
    fs.createReadStream(file).pipe(res);
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://" + (req.headers.host || "localhost"));
    if (req.method !== "GET" && req.method !== "HEAD") {
      sendJson(res, 405, { error: "Method not allowed" }, { Allow: "GET, HEAD" });
      return;
    }
    if (url.pathname === "/healthz") {
      sendJson(res, 200, { ok: true });
      return;
    }
    if (url.pathname === "/api/tracker") {
      const force = ["1", "true", "yes"].includes(String(url.searchParams.get("refresh") || "").toLowerCase());
      const info = await getLive({ force });
      sendJson(res, 200, buildPayload(info));
      return;
    }
    if (url.pathname === "/api/baseline") {
      sendJson(res, 200, baseline);
      return;
    }
    serveStatic(res, url.pathname);
  } catch (err) {
    console.error("[http] error:", err);
    if (!res.headersSent) sendJson(res, 500, { error: "Internal server error" });
    else res.end();
  }
});

server.listen(PORT, HOST, () => {
  console.log("EFTA II Tracker listening on http://" + HOST + ":" + PORT);
  // Warm the cache in the background so the first visitor gets live data quickly.
  startRefresh();
});

function shutdown(sig) {
  console.log("Received " + sig + ", shutting down");
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
