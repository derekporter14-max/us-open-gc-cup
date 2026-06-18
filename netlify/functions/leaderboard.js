// netlify/functions/leaderboard.js
// Fetches ESPN golf leaderboard server-side (no CORS issues).
// Returns a clean array of player objects.

const ESPN_URLS = [
  // US Open 2026 — ESPN assigns event IDs; we try known patterns + the general leaderboard
  "https://site.api.espn.com/apis/site/v2/sports/golf/leaderboard?league=pga&event=401580340",
  "https://site.api.espn.com/apis/site/v2/sports/golf/leaderboard?league=pga&event=401353230",
  "https://site.api.espn.com/apis/site/v2/sports/golf/leaderboard?league=pga",
];

exports.handler = async function () {
  const headers = {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
    "Cache-Control": "public, max-age=30",
  };

  let lastError = "Unknown error";

  for (const url of ESPN_URLS) {
    try {
      const res = await fetch(url, {
        headers: { "User-Agent": "Mozilla/5.0 (compatible; GCCupPool/1.0)" },
        signal: AbortSignal.timeout(10000),
      });

      if (!res.ok) {
        lastError = `ESPN returned HTTP ${res.status} for ${url}`;
        continue;
      }

      const data = await res.json();
      const players = extractPlayers(data);

      if (!players || players.length === 0) {
        lastError = `No players found in ESPN response from ${url}`;
        continue;
      }

      // Found good data — return it
      return {
        statusCode: 200,
        headers,
        body: JSON.stringify({
          ok: true,
          eventName: getEventName(data),
          players,
          fetchedAt: new Date().toISOString(),
        }),
      };
    } catch (err) {
      lastError = `${url}: ${err.message}`;
    }
  }

  // All URLs failed
  return {
    statusCode: 502,
    headers,
    body: JSON.stringify({ ok: false, error: lastError }),
  };
};

// ─── Helpers ────────────────────────────────────────────────────────────────

function getEventName(data) {
  return data?.events?.[0]?.name || data?.events?.[0]?.shortName || "Tournament";
}

function extractPlayers(data) {
  const events = data?.events;
  if (!events || events.length === 0) return null;

  // Prefer US Open if multiple events
  const event =
    events.find((e) =>
      /u\.?s\.? open/i.test(e.name || "") || /u\.?s\.? open/i.test(e.shortName || "")
    ) || events[0];

  const competitors = event?.competitions?.[0]?.competitors;
  if (!competitors || competitors.length === 0) return null;

  return competitors.map(parseCompetitor).filter(Boolean);
}

function parseCompetitor(c) {
  const athlete = c.athlete || {};
  const name = athlete.displayName || athlete.fullName || "";
  if (!name) return null;

  // ── Score ──────────────────────────────────────────────────────────────────
  const totalScore = parseScore(c.score?.displayValue);

  // ── Linescores (one per round) ─────────────────────────────────────────────
  const linescores = (c.linescores || []).map((ls) => ({
    score: parseScore(ls.displayValue),
    display: ls.displayValue || "",
    period: ls.period ?? null,
  }));

  const currentRoundScore =
    linescores.length > 0 ? linescores[linescores.length - 1].score : null;

  // ── Status ─────────────────────────────────────────────────────────────────
  const statusName = c.status?.type?.name || "";           // e.g. "in", "scheduled", "cut"
  const statusDesc = c.status?.type?.description || "";    // e.g. "In Progress"
  const statusShort = c.status?.type?.shortDetail || "";   // e.g. "Thru 9"
  const statusState = c.status?.type?.state || "";         // "pre", "in", "post"

  const isMC =
    /cut/i.test(statusName) ||
    /cut/i.test(statusDesc) ||
    c.status?.type?.id === "6";

  const isWD =
    /withdraw/i.test(statusName) ||
    /withdrawn/i.test(statusDesc) ||
    /\bWD\b/.test(c.status?.displayValue || "");

  // ── Thru / hole ────────────────────────────────────────────────────────────
  // statusShort often contains "Thru 14" or "F" or "F*" or "*9"
  let thru = null;
  if (statusState === "in" || /\bthru\b/i.test(statusShort)) {
    thru = statusShort || null;
  }

  // ── Tee time ───────────────────────────────────────────────────────────────
  const teeTimeRaw =
    c.teeTime ||
    c.status?.teeTime ||
    athlete.teeTime ||
    null;

  const teeTime = teeTimeRaw ? formatTeeTime(teeTimeRaw) : null;

  // ── Position ───────────────────────────────────────────────────────────────
  const position =
    c.status?.position?.displayValue ||
    c.status?.displayValue ||
    null;

  // ── Resolved status label ──────────────────────────────────────────────────
  let statusLabel;
  if (isWD) {
    statusLabel = "Withdrawn";
  } else if (isMC) {
    statusLabel = "Missed Cut";
  } else if (statusState === "in") {
    statusLabel = thru ? `On Course • ${thru}` : "On Course";
  } else if (statusState === "post") {
    statusLabel = "Finished";
  } else {
    // pre / scheduled / not started
    if (teeTime) {
      statusLabel = `Not Started • Tee Time: ${teeTime}`;
    } else {
      statusLabel = "Not Started";
    }
  }

  return {
    name,
    totalScore,          // integer or null
    currentRoundScore,   // integer or null
    rounds: linescores,
    isMC,
    isWD,
    thru,
    teeTime,
    position,
    statusLabel,
    statusState,         // "pre" | "in" | "post"
  };
}

function parseScore(s) {
  if (s === null || s === undefined) return null;
  const str = String(s).trim().toUpperCase();
  if (str === "E") return 0;
  if (str === "--" || str === "-" || str === "N/A" || str === "") return null;
  const n = parseInt(str, 10);
  return isNaN(n) ? null : n;
}

function formatTeeTime(raw) {
  // ESPN sometimes gives ISO-8601, sometimes "HH:MM AM/PM", sometimes just a time string
  try {
    if (/T/.test(raw) || /-\d{2}:\d{2}$/.test(raw)) {
      const d = new Date(raw);
      if (!isNaN(d.getTime())) {
        return d.toLocaleTimeString("en-US", {
          hour: "numeric",
          minute: "2-digit",
          timeZoneName: "short",
          timeZone: "America/New_York",
        });
      }
    }
  } catch (_) {}
  return raw; // return as-is if we can't parse
}
