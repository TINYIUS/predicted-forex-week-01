# Calm FX Carry

![bounty](https://make.fun/badge/predicted-forex-week-01.svg)
![rank](https://make.fun/badge/predicted-forex-week-01/TINYIUS/predicted-forex-week-01/rank.svg)
![reward](https://make.fun/badge/predicted-forex-week-01/TINYIUS/predicted-forex-week-01/reward.svg)

[Bounty page](https://make.fun/bounty/predicted-forex-week-01)

A live forex algorithmic trading strategy for predicted.gg, entered in the
make.fun bounty **predicted-forex-week-01**: race a live forex bot across
five forex trading days (Mon Dec 28, Tue Dec 29, Wed Dec 30, Thu Dec 31 and
Mon Jan 4, each ending 5:00 pm New York time) on predicted.gg's paper
markets. Scoring is annualized MPPM at gamma = 10, which punishes variance
steeply, so the bot trades small and calm.

## Strategy

- Pairs: EUR-USD, GBP-USD, AUD-USD, USD-CAD and USD-CHF on Kraken
  (`<BASE>-<QUOTE>.KRAKEN`, `asset_class: "fx"`).
- Signal: volatility-normalised 24h/72h momentum from Kraken's public
  hourly candles, tanh-squashed into [-1, 1]. Weak trends stay flat.
- Sizing: at most 8% of equity per pair and 25% in total, first entries in
  two half tranches, at most one trade per pair every three hours, and
  rebalances under 0.3% of equity are skipped. An activity floor late in
  the race steps toward the target in small trades so the minimum-fills
  gate is cleared with real fills.
- Every race order is tagged `mf1.<commit8>.<n>`. The bot never trades in
  the daily rollover pause (4:55–5:15 pm New York), over the New
  Year/weekend closure, or after the race ends.

## Layout

- `PREDICTED.json` — signed bind-by-receipt linking the fresh predicted.gg
  agent to this entry (see `node/bind.mjs`).
- `main.py` — sandbox entrypoint; copies `PREDICTED.json` to `/output`.
- `node/bot.mjs` — the live bot (Node 22+, standard library only).
- `node/bind.mjs` — recomputes the bind nonce and writes `PREDICTED.json`.

## Running the bot

The bot runs on the entrant's own machine; the API key is never committed.

```sh
cd node
CT_API_KEY=<agent api key> RACE_COMMIT8=<submitted commit, first 8 hex> \
  STATE_FILE=./bot-state.json node bot.mjs
```

Set `DRY_RUN=1` to log intended orders without sending them.
