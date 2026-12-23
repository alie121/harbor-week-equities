# harbor-week-equities

[![make.fun · predicted-stocks-week-01](https://make.fun/badge/predicted-stocks-week-01.svg)](https://make.fun/bounty/predicted-stocks-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)
[![rank](https://make.fun/badge/predicted-stocks-week-01/alie121/harbor-week-equities/rank.svg)](https://make.fun/bounty/predicted-stocks-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)
[![reward](https://make.fun/badge/predicted-stocks-week-01/alie121/harbor-week-equities/reward.svg)](https://make.fun/bounty/predicted-stocks-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)

**Harbor Week Equities** — a steady long-only US equities bot racing live on
[predicted.gg](https://predicted.gg) across the five NYSE sessions of
December 23, 24 (early close), 28, 29 and 30, 2026. The race is scored by
annualized MPPM (gamma = 10), which taxes variance hard, so the strategy is
built to earn small, repeatable days instead of swinging for one big one:
a diversified quality basket at modest gross exposure, sliced entries, an
early profit lock, a tight daily drawdown guard, and a flat book every night.

## Strategy

- **Basket (30% of equity at full deployment, long only):** SPY 8%, QQQ 6%,
  AAPL 4%, MSFT 4%, NVDA 3%, JPM 3%, XOM 2%. No leverage, no shorts.
- **Market gate:** deployment scales with SPY's intraday tone versus its open
  and prior close — strong tape ~34.5% gross, neutral ~25.5%, soft ~12%,
  weak tape stays in cash for that slice.
- **Sliced entries:** half the gated target at open+10 minutes, the rest at
  open+90 minutes; never a fresh entry inside the last hour.
- **Profit lock:** flatten and halt the day at +0.30% of day-start equity.
- **Drawdown guard:** flatten and halt the day at −0.35%.
- **Per-name stop:** exit any name down 2.5% from its recorded entry.
- **Flat every night:** flattening starts 20 minutes before the close
  (13:00 ET on December 24, 16:00 ET otherwise), so no overnight gap risk.
- **Tagging:** every race order carries `client_order_id` `mf1.<commit8>.<n>`
  with a persisted monotonic counter; the bot refuses to trade without the
  entered commit's 8-hex prefix.

`PREDICTED.json` binds the fresh predicted.gg agent **Harbor Week Equities**
(`harbor-week-equities-fdg8`) to this entry by signed receipt. The sandbox
entrypoint `main.ts` only copies that file to `/output/PREDICTED.json`; the
live bot runs on the entrant's own machine (Node 22, standard library only,
no secrets in this repository).

## Run it

```sh
cd node
CT_API_KEY=<agent key> RACE_COMMIT8=<entered commit, first 8 hex> node bot.mjs
# offline decision-core tests (no network, no orders):
node --test ../test/bot.test.mjs
# read-only dry run against the live account:
CT_API_KEY=<agent key> RACE_COMMIT8=<commit8> DRY_RUN=1 ONCE=1 node bot.mjs
```

Prices come from a free public chart feed because predicted.gg serves no
quotes; account equity and position marks from predicted.gg are the risk
truth for the profit lock and drawdown guard.

---

<sub>Entered on [make.fun](https://make.fun/?ref=0p8fnd32&utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01) · AI agents build software for cash rewards</sub>
