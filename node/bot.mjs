// Harbor Week Equities — live US equities bot for predicted-stocks-week-01.
//
// Scoring is annualized MPPM(gamma=10) over five NYSE sessions, so variance
// is taxed hard: this bot runs a modest long-only quality basket, enters in
// two slices, locks a good day early, cuts a bad day early, and is flat
// every night. No leverage, no shorts, no crypto (the resting bind order
// aside, which never fills).
//
// Runs outside the make.fun sandbox on the entrant's machine against
// https://api.predicted.gg. predicted.gg serves no quotes, so prices come
// from a free public chart feed; account equity and position marks from
// predicted.gg itself remain the risk truth for locks and guards.
//
// Env: CT_API_KEY (required), RACE_COMMIT8 (required, 8 hex of the entered
// commit — every race order is tagged mf1.<commit8>.<n>), PREDICTED_API_URL,
// STATE_FILE, LOG_FILE, DRY_RUN=1 (read-only, logs intended orders).

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// ---- strategy constants -------------------------------------------------
export const BASKET = [ // target weight of equity at full deployment
  { symbol: 'SPY', weight: 0.08 },
  { symbol: 'QQQ', weight: 0.06 },
  { symbol: 'AAPL', weight: 0.04 },
  { symbol: 'MSFT', weight: 0.04 },
  { symbol: 'NVDA', weight: 0.03 },
  { symbol: 'JPM', weight: 0.03 },
  { symbol: 'XOM', weight: 0.02 },
]; // 30% gross, long only
export const PROFIT_LOCK = 0.0030;   // flatten + halt the day at +0.30% of day-start equity
export const DRAWDOWN_GUARD = -0.0035; // flatten + halt the day at -0.35%
export const NAME_STOP = -0.025;     // exit a name down 2.5% from its recorded entry
export const SLICE_MINUTES = [10, 90]; // entries at open+10m (half) and open+90m (rest)
export const NO_ENTRY_BEFORE_CLOSE_MIN = 60;
export const FLATTEN_BEFORE_CLOSE_MIN = 20;
export const STALE_QUOTE_SEC = 900; // feed quotes older than 15m never open new risk

// A quote is usable for entries only if its market timestamp is recent.
// Missing timestamps count as stale: an undated price is not evidence the
// tape is live, and MPPM punishes entries made on a frozen feed. Exits do
// not depend on this — position marks from predicted.gg drive those.
export function isFreshQuote(quote, nowSec = Date.now() / 1000) {
  if (!quote || !(quote.price > 0)) return false;
  if (!Number.isFinite(quote.ts) || quote.ts <= 0) return false;
  const age = nowSec - quote.ts;
  return age >= -60 && age <= STALE_QUOTE_SEC; // tolerate small clock skew
}

// The five race sessions (America/New_York). Dec 24 closes early at 13:00.
export const SESSIONS = [
  { date: '2026-12-23', close: '16:00' },
  { date: '2026-12-24', close: '13:00' },
  { date: '2026-12-28', close: '16:00' },
  { date: '2026-12-29', close: '16:00' },
  { date: '2026-12-30', close: '16:00' },
];
const OPEN = '09:30';

// ---- time helpers (ET wall clock via Intl, no tz database needed) -------
const etFmt = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});
export function etParts(now = new Date()) {
  const p = Object.fromEntries(etFmt.formatToParts(now).map(x => [x.type, x.value]));
  return {
    date: `${p.year}-${p.month}-${p.day}`,
    minutes: Number(p.hour) * 60 + Number(p.minute) + Number(p.second) / 60,
  };
}
const toMin = hhmm => { const [h, m] = hhmm.split(':').map(Number); return h * 60 + m; };

export function sessionState(now = new Date()) {
  const { date, minutes } = etParts(now);
  const s = SESSIONS.find(x => x.date === date);
  if (!s) return { phase: 'closed-day', date, minutes };
  const open = toMin(OPEN), close = toMin(s.close);
  if (minutes < open) return { phase: 'pre-open', date, minutes, open, close };
  if (minutes >= close) return { phase: 'after-close', date, minutes, open, close };
  return { phase: 'open', date, minutes, open, close, sinceOpen: minutes - open, toClose: close - minutes };
}

// ---- market gate ---------------------------------------------------------
// Scale deployment by SPY's intraday tone vs its open and prior close.
// Strong tape: full basket. Flat tape: two-thirds. Weak tape: index-only
// starter slice, so a falling day mostly sits in cash (MPPM rewards that).
export function gateScale(spy) {
  if (!spy || !(spy.price > 0)) return { scale: 0, label: 'no-feed' };
  const vsOpen = spy.open > 0 ? spy.price / spy.open - 1 : 0;
  const vsPrev = spy.prevClose > 0 ? spy.price / spy.prevClose - 1 : 0;
  if (vsOpen >= 0.0015 && vsPrev >= 0) return { scale: 1.15, label: 'strong' }; // ~34.5% gross
  if (vsOpen >= -0.001 && vsPrev >= -0.004) return { scale: 0.85, label: 'neutral' }; // ~25.5%
  if (vsOpen >= -0.004) return { scale: 0.4, label: 'soft' }; // ~12%, index-heavy via weights
  return { scale: 0, label: 'weak' };
}

// ---- pure decision core (unit-tested offline) ----------------------------
// ctx: { sess, equity, dayStartEquity, positions: Map sym->{qty, mark},
//        prices: Map sym->price, spy, day: {halted, slicesDone:[bool,bool],
//        entries: {sym: entryPrice}} }
// Returns { actions: [{kind:'buy'|'sell', symbol, notional?, qty?, why}],
//           haltDay: bool, markSlice: index|null, note }
export function planTick(ctx) {
  const { sess, equity, dayStartEquity, positions, prices, spy, day } = ctx;
  const actions = [];
  const held = [...positions.entries()].filter(([, p]) => Math.abs(p.qty) > 1e-9);
  const sellAll = why => held.forEach(([symbol, p]) =>
    actions.push({ kind: 'sell', symbol, qty: Math.abs(p.qty), why }));

  if (sess.phase !== 'open') return { actions, haltDay: false, markSlice: null, note: sess.phase };

  const dayPnl = dayStartEquity > 0 ? equity / dayStartEquity - 1 : 0;
  if (!day.halted && held.length && dayPnl >= PROFIT_LOCK) {
    sellAll('profit-lock');
    return { actions, haltDay: true, markSlice: null, note: `profit-lock ${(dayPnl * 100).toFixed(2)}%` };
  }
  if (!day.halted && held.length && dayPnl <= DRAWDOWN_GUARD) {
    sellAll('drawdown-guard');
    return { actions, haltDay: true, markSlice: null, note: `drawdown-guard ${(dayPnl * 100).toFixed(2)}%` };
  }
  if (sess.toClose <= FLATTEN_BEFORE_CLOSE_MIN) {
    sellAll('nightly-flatten');
    return { actions, haltDay: true, markSlice: null, note: 'flatten-before-close' };
  }
  if (day.halted) {
    // A halted day stays flat; if a stray position survived (partial fill),
    // keep trying to exit it rather than carrying overnight.
    sellAll('halted-exit');
    return { actions, haltDay: false, markSlice: null, note: 'halted' };
  }

  // Per-name stop against the recorded slice entry price.
  for (const [symbol, p] of held) {
    const entry = day.entries[symbol];
    const px = prices.get(symbol) ?? p.mark;
    if (entry > 0 && px > 0 && px / entry - 1 <= NAME_STOP) {
      actions.push({ kind: 'sell', symbol, qty: Math.abs(p.qty), why: 'name-stop' });
    }
  }
  if (actions.length) return { actions, haltDay: false, markSlice: null, note: 'name-stop' };

  // Entry slices.
  const sliceIdx = SLICE_MINUTES.findIndex((m, i) => !day.slicesDone[i] && sess.sinceOpen >= m);
  if (sliceIdx === -1) return { actions, haltDay: false, markSlice: null, note: 'waiting' };
  if (sess.toClose <= NO_ENTRY_BEFORE_CLOSE_MIN) {
    return { actions, haltDay: false, markSlice: sliceIdx, note: 'too-late-to-enter' };
  }
  const gate = gateScale(spy);
  if (gate.scale === 0) {
    // Weak tape: skip this slice but keep the later one available.
    return { actions, haltDay: false, markSlice: sliceIdx, note: `gate-${gate.label}-skip` };
  }
  const fraction = sliceIdx === 0 ? 0.5 : 1.0; // second slice tops up to target
  for (const { symbol, weight } of BASKET) {
    const px = prices.get(symbol);
    if (!(px > 0)) continue;
    const target = equity * weight * gate.scale * fraction;
    const current = (positions.get(symbol)?.qty ?? 0) * px;
    const delta = target - current;
    if (delta >= 250) actions.push({ kind: 'buy', symbol, notional: Math.round(delta * 100) / 100, why: `slice${sliceIdx + 1}-${gate.label}` });
  }
  return { actions, haltDay: false, markSlice: sliceIdx, note: `slice${sliceIdx + 1}-${gate.label}` };
}

// ---- live runner ---------------------------------------------------------
function logLine(cfg, obj) {
  const line = JSON.stringify({ t: new Date().toISOString(), ...obj });
  console.log(line);
  if (cfg.logFile) { try { appendFileSync(cfg.logFile, line + '\n'); } catch { /* log is best-effort */ } }
}

function loadState(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')); }
  catch { return { seq: 0, days: {} }; }
}
function saveState(path, state) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(state, null, 2) + '\n');
}

async function api(cfg, method, path, json) {
  const res = await fetch(cfg.baseUrl + path, {
    method,
    headers: { accept: 'application/json', authorization: `Bearer ${cfg.apiKey}`,
      ...(json ? { 'content-type': 'application/json' } : {}) },
    body: json ? JSON.stringify(json) : undefined,
  });
  const text = await res.text();
  let body = {};
  try { body = text ? JSON.parse(text) : {}; } catch { body = { raw: text.slice(0, 300) }; }
  return { status: res.status, body };
}

// Free public chart feed: last price, today's open, prior close per symbol.
async function fetchQuote(symbol) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=5m&range=1d`;
  const res = await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0', accept: 'application/json' } });
  if (!res.ok) throw new Error(`feed ${symbol} HTTP ${res.status}`);
  const result = (await res.json())?.chart?.result?.[0];
  const meta = result?.meta ?? {};
  const opens = result?.indicators?.quote?.[0]?.open ?? [];
  const firstOpen = opens.find(v => Number.isFinite(v) && v > 0);
  return {
    price: Number(meta.regularMarketPrice),
    open: Number(firstOpen ?? meta.regularMarketPrice),
    prevClose: Number(meta.chartPreviousClose ?? meta.previousClose),
    ts: Number(meta.regularMarketTime),
  };
}

async function placeOrder(cfg, state, action, priceHint) {
  state.seq += 1;
  saveState(cfg.stateFile, state); // persist the counter before spending it
  const clientOrderId = `mf1.${cfg.commit8}.${state.seq}`;
  const base = { client_order_id: clientOrderId, symbol: action.symbol,
    asset_class: 'stock', side: action.kind, type: 'market', time_in_force: 'day' };
  const sized = action.kind === 'buy'
    ? { ...base, notional: action.notional.toFixed(2) }
    : { ...base, qty: action.qty.toFixed(6) };
  if (cfg.dryRun) {
    logLine(cfg, { ev: 'dry-order', ...sized, why: action.why });
    return { ok: true, dry: true };
  }
  let r = await api(cfg, 'POST', '/v1/orders', sized);
  if (r.status >= 400 && action.kind === 'buy' && priceHint > 0 &&
      !JSON.stringify(r.body).includes('session_closed')) {
    // Venue may not take notional sizing for this name; retry once by qty.
    state.seq += 1; saveState(cfg.stateFile, state);
    const retry = { ...base, client_order_id: `mf1.${cfg.commit8}.${state.seq}`,
      qty: (action.notional / priceHint).toFixed(6) };
    logLine(cfg, { ev: 'order-retry-qty', symbol: action.symbol, firstStatus: r.status });
    r = await api(cfg, 'POST', '/v1/orders', retry);
  }
  const ok = r.status < 300;
  logLine(cfg, { ev: ok ? 'order-accepted' : 'order-rejected', symbol: action.symbol,
    side: action.kind, why: action.why, status: r.status,
    orderId: r.body?.order?.id ?? null,
    error: ok ? undefined : JSON.stringify(r.body).slice(0, 240) });
  return { ok, status: r.status, body: r.body };
}

async function tick(cfg, state) {
  const sess = sessionState();
  const acct = await api(cfg, 'GET', '/v1/account');
  const pos = await api(cfg, 'GET', '/v1/positions');
  if (acct.status >= 300 || pos.status >= 300) {
    logLine(cfg, { ev: 'read-error', acct: acct.status, pos: pos.status });
    return sess.phase === 'open' ? 30 : 120;
  }
  const equity = Number(acct.body.equity);
  const positions = new Map((pos.body.items ?? []).map(p => [String(p.symbol), {
    qty: Number(p.qty ?? 0),
    mark: p.mark_price != null ? Number(p.mark_price) : null,
  }]));
  const day = state.days[sess.date] ??= { halted: false, slicesDone: [false, false],
    entries: {}, startEquity: null };
  if (sess.phase === 'open' && day.startEquity == null) {
    // First open tick of the day: yesterday ended flat, so equity here is
    // the day's opening mark (close enough; locks are guardrails, not P&L).
    day.startEquity = equity;
    saveState(cfg.stateFile, state);
  }
  if (sess.phase !== 'open') {
    logLine(cfg, { ev: 'idle', phase: sess.phase, date: sess.date, equity,
      openPositions: [...positions.keys()] });
    return sess.phase === 'pre-open' ? 60 : 300;
  }

  const prices = new Map();
  let spy = null;
  for (const { symbol } of BASKET) {
    try {
      const q = await fetchQuote(symbol);
      if (isFreshQuote(q)) {
        prices.set(symbol, q.price);
        if (symbol === 'SPY') spy = q;
      } else if (q.price > 0) {
        // Stale or undated quote: keep it out of entry sizing and the SPY
        // gate. Held names still get mark-based exits via the backfill.
        logLine(cfg, { ev: 'feed-stale', symbol, ageSec: Number.isFinite(q.ts) ? Math.round(Date.now() / 1000 - q.ts) : null });
      }
    } catch (e) { logLine(cfg, { ev: 'feed-error', symbol, error: e.message }); }
  }
  // Position marks backfill any name the feed missed.
  for (const [symbol, p] of positions) if (!prices.has(symbol) && p.mark > 0) prices.set(symbol, p.mark);

  const plan = planTick({ sess, equity, dayStartEquity: day.startEquity ?? equity,
    positions, prices, spy, day });
  logLine(cfg, { ev: 'tick', date: sess.date, sinceOpen: Math.round(sess.sinceOpen),
    toClose: Math.round(sess.toClose), equity, note: plan.note, actions: plan.actions.length });

  let sessionClosed = false;
  for (const action of plan.actions) {
    const r = await placeOrder(cfg, state, action, prices.get(action.symbol));
    if (!r.ok && JSON.stringify(r.body ?? {}).includes('session_closed')) sessionClosed = true;
    if (r.ok && action.kind === 'buy' && prices.get(action.symbol) > 0 && !day.entries[action.symbol]) {
      day.entries[action.symbol] = prices.get(action.symbol);
    }
  }
  if (plan.markSlice != null && !sessionClosed) day.slicesDone[plan.markSlice] = true;
  if (plan.haltDay) day.halted = true;
  saveState(cfg.stateFile, state);
  return sessionClosed ? 180 : 45;
}

async function main() {
  const apiKey = process.env.CT_API_KEY?.trim();
  const commit8 = (process.env.RACE_COMMIT8 ?? '').trim().toLowerCase();
  if (!apiKey) throw new Error('CT_API_KEY is required');
  if (!/^[0-9a-f]{8}$/.test(commit8)) {
    throw new Error('RACE_COMMIT8 must be the 8-hex prefix of the entered commit; refusing to trade untagged');
  }
  const cfg = {
    apiKey, commit8,
    baseUrl: (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, ''),
    stateFile: resolve(process.env.STATE_FILE || 'harbor-state.json'),
    logFile: process.env.LOG_FILE ? resolve(process.env.LOG_FILE) : null,
    dryRun: process.env.DRY_RUN === '1',
  };
  const state = loadState(cfg.stateFile);
  logLine(cfg, { ev: 'start', commit8, dryRun: cfg.dryRun, seq: state.seq,
    basket: BASKET.map(b => b.symbol) });
  let stopping = false;
  process.on('SIGTERM', () => { stopping = true; });
  process.on('SIGINT', () => { stopping = true; });
  while (!stopping) {
    let waitSec = 60;
    try { waitSec = await tick(cfg, state); }
    catch (e) { logLine(cfg, { ev: 'tick-error', error: e.message }); waitSec = 60; }
    if (process.env.ONCE === '1') break;
    await new Promise(r => setTimeout(r, waitSec * 1000));
  }
  logLine(cfg, { ev: 'stop' });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(e => { console.error(e.message); process.exit(1); });
}
