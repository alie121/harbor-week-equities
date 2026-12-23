// Offline tests for the Harbor Week Equities decision core.
// Run: node --test test/   (no network, no keys, no orders)
import assert from 'node:assert/strict';
import test from 'node:test';
import { BASKET, STALE_QUOTE_SEC, gateScale, isFreshQuote, planTick, sessionState } from '../node/bot.mjs';

const openSess = (sinceOpen, toClose = 380) =>
  ({ phase: 'open', date: '2026-12-23', sinceOpen, toClose });
const prices = new Map(BASKET.map(b => [b.symbol, 100]));
const strongSpy = { price: 101, open: 100, prevClose: 100.5 };
const freshDay = () => ({ halted: false, slicesDone: [false, false], entries: {} });
const ctx = over => ({
  sess: openSess(12), equity: 100000, dayStartEquity: 100000,
  positions: new Map(), prices, spy: strongSpy, day: freshDay(), ...over,
});

test('basket is a modest long-only 30% gross', () => {
  const gross = BASKET.reduce((s, b) => s + b.weight, 0);
  assert.ok(Math.abs(gross - 0.30) < 1e-9, `gross ${gross}`);
  assert.ok(BASKET.every(b => b.weight > 0 && b.weight <= 0.08));
});

test('gate scales with tape tone and refuses a weak open', () => {
  assert.equal(gateScale(strongSpy).label, 'strong');
  assert.equal(gateScale({ price: 100, open: 100, prevClose: 100 }).label, 'neutral');
  assert.equal(gateScale({ price: 99.7, open: 100, prevClose: 100 }).label, 'soft');
  assert.equal(gateScale({ price: 99, open: 100, prevClose: 100 }).scale, 0);
  assert.equal(gateScale(null).scale, 0);
});

test('first slice buys half the gated basket across all names', () => {
  const plan = planTick(ctx({}));
  assert.equal(plan.markSlice, 0);
  assert.equal(plan.actions.length, BASKET.length);
  const spent = plan.actions.reduce((s, a) => s + a.notional, 0);
  // half of 30% at 1.15 gate = 17.25% of $100k
  assert.ok(Math.abs(spent - 17250) < 1, `spent ${spent}`);
  assert.ok(plan.actions.every(a => a.kind === 'buy'));
});

test('second slice tops up to the full gated target', () => {
  const positions = new Map(BASKET.map(b => [b.symbol, { qty: 100000 * b.weight * 1.15 * 0.5 / 100, mark: 100 }]));
  const day = freshDay(); day.slicesDone = [true, false];
  const plan = planTick(ctx({ sess: openSess(95), positions, day }));
  assert.equal(plan.markSlice, 1);
  const spent = plan.actions.reduce((s, a) => s + a.notional, 0);
  assert.ok(Math.abs(spent - 17250) < 1, `spent ${spent}`);
});

test('weak tape skips the slice and stays in cash', () => {
  const plan = planTick(ctx({ spy: { price: 98, open: 100, prevClose: 100 } }));
  assert.equal(plan.actions.length, 0);
  assert.equal(plan.markSlice, 0);
});

test('profit lock flattens and halts the day', () => {
  const positions = new Map([['SPY', { qty: 10, mark: 100 }], ['AAPL', { qty: 5, mark: 100 }]]);
  const plan = planTick(ctx({ equity: 100350, positions }));
  assert.equal(plan.haltDay, true);
  assert.equal(plan.actions.length, 2);
  assert.ok(plan.actions.every(a => a.kind === 'sell' && a.why === 'profit-lock'));
});

test('drawdown guard flattens and halts the day', () => {
  const positions = new Map([['SPY', { qty: 10, mark: 100 }]]);
  const plan = planTick(ctx({ equity: 99600, positions }));
  assert.equal(plan.haltDay, true);
  assert.equal(plan.actions[0].why, 'drawdown-guard');
});

test('nightly flatten fires inside the last 20 minutes', () => {
  const positions = new Map([['QQQ', { qty: 3, mark: 100 }]]);
  const plan = planTick(ctx({ sess: openSess(370, 15), positions }));
  assert.equal(plan.actions[0].why, 'nightly-flatten');
  assert.equal(plan.haltDay, true);
});

test('halted day keeps exiting stray positions, never re-enters', () => {
  const day = freshDay(); day.halted = true;
  const positions = new Map([['XOM', { qty: 2, mark: 100 }]]);
  const plan = planTick(ctx({ day, positions }));
  assert.deepEqual(plan.actions.map(a => a.why), ['halted-exit']);
  const flat = planTick(ctx({ day }));
  assert.equal(flat.actions.length, 0);
});

test('per-name stop exits only the broken name', () => {
  const day = freshDay(); day.slicesDone = [true, true]; day.entries = { NVDA: 100, SPY: 100 };
  const positions = new Map([['NVDA', { qty: 4, mark: 97 }], ['SPY', { qty: 4, mark: 101 }]]);
  const p2 = new Map(prices); p2.set('NVDA', 97); p2.set('SPY', 101);
  const plan = planTick(ctx({ day, positions, prices: p2 }));
  assert.deepEqual(plan.actions.map(a => [a.symbol, a.why]), [['NVDA', 'name-stop']]);
});

test('no entry slice inside the last hour', () => {
  const plan = planTick(ctx({ sess: openSess(340, 45) }));
  assert.equal(plan.actions.length, 0);
  assert.equal(plan.note, 'too-late-to-enter');
});

test('stale or undated quotes never count as fresh feed', () => {
  const now = 1_800_000_000;
  assert.equal(isFreshQuote({ price: 100, ts: now - 60 }, now), true);
  assert.equal(isFreshQuote({ price: 100, ts: now - STALE_QUOTE_SEC }, now), true);
  assert.equal(isFreshQuote({ price: 100, ts: now - STALE_QUOTE_SEC - 1 }, now), false);
  assert.equal(isFreshQuote({ price: 100 }, now), false); // undated
  assert.equal(isFreshQuote({ price: 100, ts: NaN }, now), false);
  assert.equal(isFreshQuote({ price: 0, ts: now }, now), false);
  assert.equal(isFreshQuote(null, now), false);
  assert.equal(isFreshQuote({ price: 100, ts: now + 30 }, now), true); // clock skew
  assert.equal(isFreshQuote({ price: 100, ts: now + 3600 }, now), false);
});

test('session calendar: early close Dec 24, closed Dec 25', () => {
  // 2026-12-24 12:50 ET = 17:50Z; 2026-12-25 15:00Z is Christmas Day.
  const early = sessionState(new Date('2026-12-24T17:50:00Z'));
  assert.equal(early.phase, 'open');
  assert.ok(Math.abs(early.toClose - 10) < 0.1, `toClose ${early.toClose}`);
  assert.equal(sessionState(new Date('2026-12-25T15:00:00Z')).phase, 'closed-day');
  assert.equal(sessionState(new Date('2026-12-23T14:00:00Z')).phase, 'pre-open'); // 09:00 ET
  const open = sessionState(new Date('2026-12-23T15:00:00Z')); // 10:00 ET
  assert.equal(open.phase, 'open');
  assert.ok(Math.abs(open.sinceOpen - 30) < 0.1);
});
