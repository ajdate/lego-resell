/**
 * Replace estimated catalogue values with real BrickLink sold averages.
 *
 *   node scripts/backfill-bricklink-prices.mjs --dry-run --limit=20   # preview, writes nothing
 *   node scripts/backfill-bricklink-prices.mjs --local                # one day's run by hand
 *   (the nightly run is .github/workflows/price-backfill.yml)
 *
 * BrickLink locks accounts that go over ~5,000 API calls a day, and the live
 * site shares these keys, so a run uses at most 3,000. Each set takes 2 calls
 * (new + used), so the full catalogue takes about 15 daily runs. Re-running is safe: sets
 * priced in the last 25 days are skipped. Progress is saved every 100 sets.
 *
 * Prices come straight from BrickLink when the BRICKLINK_* keys are in
 * .env.local; otherwise through the live site's /api/bricklink-prices route,
 * which holds the keys on Vercel (override with --site=https://…).
 *
 * Only sets with 150+ pieces from 1990 onwards, then smaller and older sets
 * down to 50 pieces, plus any set a user holds;
 * pass --all to include small sets (polybags, key chains, minifig packs).
 *
 * Order: sets in users' portfolios/watchlists → 150+ pieces from 1990 → older
 * 150+ piece sets → 100+ pieces → 50+ pieces; within each, retired then biggest.
 * Hand-researched sets (dataSource "Manual…" or none) are skipped unless
 * --include-manual is passed.
 */
import crypto from "crypto";
import { readFileSync, writeFileSync } from "fs";
import dotenv from "dotenv";

dotenv.config({ path: ".env.local" });

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [k, v] = a.replace(/^--/, "").split("=");
    return [k, v ?? true];
  }),
);
const DRY_RUN = Boolean(args["dry-run"]);

// The nightly run moved to GitHub Actions. Stop the old Mac job from also
// running, so the two can't go over BrickLink's daily call limit together.
// Pass --local to run by hand anyway.
if (!process.env.GITHUB_ACTIONS && !args.local && !DRY_RUN) {
  console.log("Nightly pricing now runs on GitHub Actions — skipping. Pass --local to run here anyway.");
  process.exit(0);
}
const CALL_LIMIT = Math.min(Number(args.limit ?? 3000), 3000); // API calls this run, capped
const INCLUDE_MANUAL = Boolean(args["include-manual"]);
const ALL_SETS = Boolean(args.all);
const MIN_PIECES = 150;
const MIN_YEAR = 1990;
const MIN_PIECES_EXTENDED = 50; // after the main group: smaller and pre-1990 sets
const MIN_SALES = 3; // ignore averages from fewer sales
const RECHECK_DAYS = 25;
const NOT_FOUND_RECHECK_DAYS = 90; // sets BrickLink doesn't list: look again after this long
const SETS_PATH = "data/sets.json";

const {
  BRICKLINK_CONSUMER_KEY,
  BRICKLINK_CONSUMER_SECRET,
  BRICKLINK_TOKEN_VALUE,
  BRICKLINK_TOKEN_SECRET,
  NEXT_PUBLIC_SUPABASE_URL,
  SUPABASE_SERVICE_ROLE_KEY,
  NEXT_PUBLIC_APP_URL,
} = process.env;

const HAS_KEYS = Boolean(
  BRICKLINK_CONSUMER_KEY && BRICKLINK_CONSUMER_SECRET && BRICKLINK_TOKEN_VALUE && BRICKLINK_TOKEN_SECRET,
);
const SITE = String(args.site ?? NEXT_PUBLIC_APP_URL ?? "https://brickvalue.app").replace(/\/$/, "");
console.log(HAS_KEYS ? "Using BrickLink directly." : `No BrickLink keys in .env.local — using ${SITE}/api/bricklink-prices.`);

// ---------- BrickLink ----------

function oauthHeader(url, params) {
  const oauth = {
    oauth_consumer_key: BRICKLINK_CONSUMER_KEY,
    oauth_nonce: crypto.randomBytes(8).toString("hex"),
    oauth_signature_method: "HMAC-SHA1",
    oauth_timestamp: Math.floor(Date.now() / 1000).toString(),
    oauth_token: BRICKLINK_TOKEN_VALUE,
    oauth_version: "1.0",
  };
  const all = { ...params, ...oauth };
  const paramString = Object.keys(all)
    .sort()
    .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(all[k])}`)
    .join("&");
  const base = `GET&${encodeURIComponent(url)}&${encodeURIComponent(paramString)}`;
  const signature = crypto
    .createHmac("sha1", `${BRICKLINK_CONSUMER_SECRET}&${BRICKLINK_TOKEN_SECRET}`)
    .update(base)
    .digest("base64");
  // Same header format as src/app/api/bricklink-prices/route.ts
  return `OAuth oauth_consumer_key="${oauth.oauth_consumer_key}",oauth_token="${oauth.oauth_token}",oauth_signature_method="HMAC-SHA1",oauth_timestamp="${oauth.oauth_timestamp}",oauth_nonce="${oauth.oauth_nonce}",oauth_version="1.0",oauth_signature="${signature}"`;
}

let callsMade = 0;

/** Worldwide sold price guide (last 6 months) in AUD. */
async function soldGuide(setNumber, condition) {
  const id = /-\d+$/.test(setNumber) ? setNumber : `${setNumber}-1`; // "112" = 112-1; "112-2" as is
  const url = `https://api.bricklink.com/api/store/v1/items/set/${id}/price`;
  const params = { guide_type: "sold", new_or_used: condition, currency_code: "AUD" };
  callsMade++;
  const res = await fetch(`${url}?${new URLSearchParams(params)}`, {
    headers: { Authorization: oauthHeader(url, params), Accept: "application/json" },
  });
  const body = await res.json().catch(() => ({}));
  const code = body?.meta?.code ?? res.status;
  if (code === 200) return body.data;
  if (code === 404 || code === 400) return null; // set not on BrickLink
  const err = new Error(`BrickLink ${code}: ${body?.meta?.description ?? body?.meta?.message ?? res.statusText}`);
  err.fatal = true; // auth / IP / quota problems — stop the run
  throw err;
}

// The site route retries refused requests, so budget extra calls per set
const CALLS_PER_SET = HAS_KEYS ? 2 : 4;

/** Live-site route, which calls BrickLink with the keys stored on Vercel. */
async function siteGuides(setNumber) {
  callsMade += CALLS_PER_SET; // one per condition, plus room for the route's retries
  const url = `${SITE}/api/bricklink-prices?setNumber=${encodeURIComponent(setNumber)}&region=world`;
  // Ride out brief network drops (Wi-Fi blips, the Mac dozing) before giving up
  let res;
  for (const wait of [5000, 15000, 30000, 60000, null]) {
    try {
      res = await fetch(url);
      break;
    } catch (error) {
      if (wait === null) throw error;
      console.log(`  network error (${error.message}) — retrying in ${wait / 1000}s`);
      await new Promise((r) => setTimeout(r, wait));
    }
  }
  const body = await res.json().catch(() => null);
  if (!res.ok || !body || body.error) {
    const err = new Error(`Site route ${res.status}: ${body?.error ?? res.statusText}`);
    err.fatal = true;
    throw err;
  }
  // 404 = BrickLink has no catalogue entry for this number (promos, gear, odd codes)
  if ([body.sealed, body.used].some((b) => b?.refusal?.startsWith("404"))) return "notFound";
  // ok === false means BrickLink refused the request: report it, don't treat as no sales
  if (body.sealed?.ok === false || body.used?.ok === false) {
    const reason = body.sealed?.refusal ?? body.used?.refusal;
    if (reason && reason !== lastRefusal) console.log(`  BrickLink refused ${setNumber}: ${reason}`);
    lastRefusal = reason;
    return "failed";
  }
  const toGuide = (band) =>
    band?.avgPrice != null ? { avg_price: band.avgPrice, unit_quantity: band.qtySold ?? 0 } : null;
  return [toGuide(body.sealed), toGuide(body.used)];
}

let lastRefusal = null;

async function getGuides(setNumber) {
  if (!HAS_KEYS) return siteGuides(setNumber);
  return [await soldGuide(setNumber, "N"), await soldGuide(setNumber, "U")];
}

// ---------- Priority ----------

async function supabaseSetNumbers(table) {
  if (!NEXT_PUBLIC_SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) return [];
  const numbers = [];
  for (let from = 0; ; from += 1000) {
    const res = await fetch(`${NEXT_PUBLIC_SUPABASE_URL}/rest/v1/${table}?select=set_number`, {
      headers: {
        apikey: SUPABASE_SERVICE_ROLE_KEY,
        // New-style secret keys (sb_secret_…) go in apikey only; legacy JWT keys need both
        ...(SUPABASE_SERVICE_ROLE_KEY.startsWith("sb_") ? {} : { Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}` }),
        Range: `${from}-${from + 999}`,
      },
    });
    if (!res.ok) break;
    const rows = await res.json();
    numbers.push(...rows.map((r) => String(r.set_number)));
    if (rows.length < 1000) break;
  }
  return numbers;
}

// Same rule the importers use, so recommendations stay consistent
function autoRecommendation(retired, retiringSoon, value) {
  if (retiringSoon) return { recommendation: "HOLD", reasoning: "Approaching retirement — hold for price appreciation" };
  if (!retired) return { recommendation: "HOLD", reasoning: "Currently available at retail — monitor for retirement" };
  if (value > 50) return { recommendation: "SELL", reasoning: "Retired set with real secondary-market sales on BrickLink" };
  return { recommendation: "HOLD", reasoning: "Retired set with limited secondary market value" };
}

// ---------- Main ----------

const raw = JSON.parse(readFileSync(SETS_PATH, "utf-8"));
const sets = Array.isArray(raw) ? raw : raw.sets;
const today = new Date().toISOString().slice(0, 10);
const recheckCutoff = Date.now() - RECHECK_DAYS * 86400000;

const isManual = (s) => !s.dataSource || String(s.dataSource).startsWith("Manual");
const recentlyPriced = (s) => s.priceUpdated && new Date(s.priceUpdated).getTime() > recheckCutoff;
const recentlyNotFound = (s) =>
  s.notOnBrickLink && new Date(s.notOnBrickLink).getTime() > Date.now() - NOT_FOUND_RECHECK_DAYS * 86400000;

const userSets = new Set([
  ...(await supabaseSetNumbers("portfolio")),
  ...(await supabaseSetNumbers("watchlist")),
]);
console.log(`Sets in users' portfolios/watchlists: ${userSets.size}`);

const worthPricing = (s) =>
  ALL_SETS ||
  userSets.has(s.number) ||
  (s.pieces ?? 0) >= MIN_PIECES_EXTENDED;

// Lower tier = priced first
const tier = (s) =>
  userSets.has(s.number) ? 0
  : (s.pieces ?? 0) >= MIN_PIECES && (s.year ?? 0) >= MIN_YEAR ? 1
  : (s.pieces ?? 0) >= MIN_PIECES ? 2
  : (s.pieces ?? 0) >= 100 ? 3
  : 4;

const queue = sets
  .filter((s) => (INCLUDE_MANUAL || !isManual(s)) && !recentlyPriced(s) && !recentlyNotFound(s) && worthPricing(s))
  .sort(
    (a, b) =>
      tier(a) - tier(b) ||
      Number(Boolean(b.retired)) - Number(Boolean(a.retired)) ||
      (b.pieces ?? 0) - (a.pieces ?? 0),
  );
console.log(`To price: ${queue.length} sets${ALL_SETS ? "" : ` (${MIN_PIECES_EXTENDED}+ pieces; --all for the rest)`} · this run: up to ${Math.floor(CALL_LIMIT / CALLS_PER_SET)}${DRY_RUN ? " · DRY RUN" : ""}\n`);

function save() {
  if (DRY_RUN) return;
  writeFileSync(SETS_PATH, `${JSON.stringify(Array.isArray(raw) ? sets : { ...raw, sets }, null, 2)}\n`);
}

let updated = 0;
let noSales = 0;
let processed = 0;
let failed = 0;
let notFound = 0;
let failStreak = 0;
// A long run of sets with no data at all usually means BrickLink is
// refusing requests (e.g. a lockout), not that nothing sold. Stop and
// undo those, so they aren't marked "no sales" for 25 days.
const emptyStreak = [];
const MAX_EMPTY_STREAK = 25;
// BrickLink refusals come in spells (outages, brief throttling). After this many
// refused sets in a row, pause and try again rather than losing the night.
const MAX_FAIL_STREAK = 10;
const PAUSE_MINUTES = 15;
const MAX_PAUSES = 3;
let pauses = 0;

try {
  for (const set of queue) {
    if (callsMade + CALLS_PER_SET > CALL_LIMIT) break;
    const before = set.pricing?.sealed?.estimatedValue;
    const snapshot = { priceSource: set.priceSource, priceUpdated: set.priceUpdated };
    let guides = await getGuides(set.number);
    if (guides === "failed" || guides === "notFound") {
      await new Promise((r) => setTimeout(r, 2000));
      guides = await getGuides(set.number);
    }
    if (guides === "notFound") {
      // Not found twice in a row: skip it on later runs instead of retrying nightly
      set.notOnBrickLink = today;
      notFound++;
      processed++;
      failStreak = 0;
      if (DRY_RUN) console.log(`${set.number} ${set.name}: not on BrickLink — skipped for ${NOT_FOUND_RECHECK_DAYS} days`);
      continue;
    }
    if (guides === "failed") {
      // Leave the set as it is; it'll be tried again next run
      failed++;
      if (++failStreak >= MAX_FAIL_STREAK) {
        if (pauses >= MAX_PAUSES) {
          const err = new Error(`BrickLink kept refusing after ${MAX_PAUSES} pauses — try again later.`);
          err.fatal = true;
          throw err;
        }
        pauses++;
        console.log(`  ${MAX_FAIL_STREAK} sets in a row refused — pausing ${PAUSE_MINUTES} min (pause ${pauses} of ${MAX_PAUSES})`);
        await new Promise((r) => setTimeout(r, PAUSE_MINUTES * 60_000));
        failStreak = 0;
      }
      if (DRY_RUN) console.log(`${set.number} ${set.name}: BrickLink refused the request — will retry next run`);
      continue;
    }
    failStreak = 0;
    const [newGuide, usedGuide] = guides;
    processed++;

    if (!newGuide && !usedGuide) {
      emptyStreak.push([set, snapshot]);
      if (emptyStreak.length >= MAX_EMPTY_STREAK) {
        for (const [s, snap] of emptyStreak) Object.assign(s, snap);
        processed -= emptyStreak.length;
        noSales -= emptyStreak.length - 1;
        const err = new Error(`${MAX_EMPTY_STREAK} sets in a row returned no BrickLink data — BrickLink may be refusing requests.`);
        err.fatal = true;
        throw err;
      }
    } else {
      emptyStreak.length = 0;
    }

    const newQty = newGuide?.unit_quantity ?? 0;
    const usedQty = usedGuide?.unit_quantity ?? 0;

    if (newQty >= MIN_SALES || usedQty >= MIN_SALES) {
      const usedAvg = usedQty >= MIN_SALES ? Math.round(parseFloat(usedGuide.avg_price)) : null;
      // No sealed sales: estimate sealed from used using the old 70% ratio
      const sealed = newQty >= MIN_SALES
        ? Math.round(parseFloat(newGuide.avg_price))
        : Math.round(usedAvg / 0.7);
      const complete = usedAvg ?? Math.round(sealed * 0.7);
      const incomplete = Math.round(complete * 0.57); // same ratio as before

      set.pricing = {
        ...set.pricing,
        sealed: { ...set.pricing?.sealed, estimatedValue: sealed, qtySold: newQty },
        complete: { ...set.pricing?.complete, estimatedValue: complete, qtySold: usedQty },
        incomplete: { ...set.pricing?.incomplete, estimatedValue: incomplete },
      };
      const rec = autoRecommendation(set.retired, set.retiringSoon, sealed);
      set.analysis = {
        ...set.analysis,
        sealed: {
          ...set.analysis?.sealed,
          estimatedValue: sealed,
          recommendedListPrice: Math.round(sealed * 1.08),
          ...rec,
        },
      };
      set.priceSource = "BrickLink sold, last 6 months";
      updated++;
      if (DRY_RUN || processed <= 10) {
        console.log(`${set.number} ${set.name}: A$${before} → A$${sealed} sealed (${newQty} sold), A$${complete} used (${usedQty} sold)`);
      }
    } else {
      set.priceSource = set.priceSource ?? "No recent BrickLink sales — estimated";
      noSales++;
      if (DRY_RUN) console.log(`${set.number} ${set.name}: too few sales (${newQty} new, ${usedQty} used) — kept A$${before}`);
    }
    set.priceUpdated = today;

    if (processed % 100 === 0) {
      save();
      console.log(`… ${processed} sets checked (${updated} updated)`);
    }
    await new Promise((r) => setTimeout(r, 150));
  }
} catch (error) {
  console.error(`\nStopped: ${error.message}`);
  if (/IP|TOKEN|SIGNATURE|401/i.test(error.message)) {
    console.error("Check the BrickLink keys, and that this computer's IP is allowed on your BrickLink API token.");
  }
} finally {
  save();
  const remaining = queue.length - processed;
  console.log(`\nChecked ${processed} sets: ${updated} updated with real sold prices, ${noSales} had too few sales${notFound ? `, ${notFound} not on BrickLink (skipped for ${NOT_FOUND_RECHECK_DAYS} days)` : ""}${failed ? `, ${failed} refused by BrickLink (retried next run)` : ""}.`);
  console.log(`API calls used: ${callsMade}. Remaining to price: ${remaining}${remaining > 0 ? " — run again tomorrow." : "."}`);
  if (!DRY_RUN && processed > 0) console.log('Next: git add data/sets.json && git commit -m "BrickLink price backfill" && git push');
}
