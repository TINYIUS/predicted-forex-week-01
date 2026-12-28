// Calm FX Carry — live forex bot for predicted-forex-week-01 on predicted.gg.
//
// Runs on the entrant's own machine against the predicted.gg paper markets.
// Strategy: volatility-normalised 24h/72h momentum on five Kraken FX pairs,
// small position sizes (gamma=10 punishes variance hard), weak signals stay
// flat, slow rebalancing, and an activity floor late in the race so the
// minimum-fills gate is cleared with real trades.
//
// Environment:
//   CT_API_KEY        predicted.gg agent API key (required, never committed)
//   RACE_COMMIT8      first 8 hex chars of the submitted commit (order tags)
//   STATE_FILE        JSON state path (default ./bot-state.json)
//   DRY_RUN=1         log intended orders without sending them
//   CYCLE_MS          milliseconds between cycles (default 300000)
//   PREDICTED_API_URL optional, defaults to https://api.predicted.gg

import { readFileSync, writeFileSync } from 'node:fs';

const PAIRS = [
  { symbol: 'EUR-USD.KRAKEN', kraken: 'EURUSD', usdQuoted: true },
  { symbol: 'GBP-USD.KRAKEN', kraken: 'GBPUSD', usdQuoted: true },
  { symbol: 'AUD-USD.KRAKEN', kraken: 'AUDUSD', usdQuoted: true },
  { symbol: 'USD-CAD.KRAKEN', kraken: 'USDCAD', usdQuoted: false },
  { symbol: 'USD-CHF.KRAKEN', kraken: 'USDCHF', usdQuoted: false },
];
const MAX_FRAC_PER_PAIR = 0.08; // at most 8% of equity in one pair
const MAX_TOTAL_FRAC = 0.25; // and at most 25% across all pairs
const WEAK_SIGNAL = 0.18; // below this trend strength, hold nothing
const MIN_TRADE_FRAC = 0.003; // ignore rebalances under 0.3% of equity
const MIN_TRADE_GAP_MS = 3 * 60 * 60 * 1000; // per pair, between trades
const RACE_END_MS = Date.parse('2027-01-04T22:00:00Z'); // Jan 4, 5pm New York
const FETCH_TIMEOUT_MS = 15_000; // a hung request must not stall the cycle loop

function log(message) {
  console.log(`${new Date().toISOString()} ${message}`);
}

function need(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`missing environment variable ${name}`);
  return value;
}

function loadState(path) {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    return {
      seq: parsed.seq ?? 0,
      ordersSent: parsed.ordersSent ?? 0,
      lastTradeAt: parsed.lastTradeAt ?? {},
      entries: parsed.entries ?? {},
    };
  } catch {
    return { seq: 0, ordersSent: 0, lastTradeAt: {}, entries: {} };
  }
}

function saveState(state) {
  writeFileSync(state.stateFile, `${JSON.stringify(state.saved, null, 2)}\n`, 'utf8');
}

async function api(state, path, init = {}) {
  const res = await fetch(`${state.base}${path}`, {
    ...init,
    signal: init.signal ?? AbortSignal.timeout(FETCH_TIMEOUT_MS),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${state.apiKey}`,
      ...(init.headers ?? {}),
    },
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${body.slice(0, 300)}`);
  return JSON.parse(body);
}

/** Hourly closes from Kraken's public API (no key needed). */
async function hourlyCloses(krakenPair) {
  const url = `https://api.kraken.com/0/public/OHLC?pair=${krakenPair}&interval=60`;
  const res = await fetch(url, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`kraken HTTP ${res.status}`);
  const data = await res.json();
  if (data.error?.length) throw new Error(`kraken: ${data.error.join(', ')}`);
  const series = Object.values(data.result ?? {}).find(Array.isArray);
  if (!series) throw new Error('kraken: no candle series');
  return series.map((c) => Number(c[4])).filter((n) => Number.isFinite(n) && n > 0);
}

function logReturn(closes, hoursBack) {
  if (closes.length <= hoursBack) return 0;
  return Math.log(closes[closes.length - 1] / closes[closes.length - 1 - hoursBack]);
}

function dailyVolatility(closes) {
  const rets = [];
  for (let i = Math.max(1, closes.length - 168); i < closes.length; i += 1) {
    rets.push(Math.log(closes[i] / closes[i - 1]));
  }
  if (rets.length < 24) return 0.004;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length;
  return Math.max(0.0015, Math.sqrt(variance) * Math.sqrt(24));
}

/** Trend strength in [-1, 1]: vol-normalised momentum, tanh-squashed. */
export function signalFor(closes) {
  const vol = dailyVolatility(closes);
  const z = (0.6 * logReturn(closes, 24) + 0.4 * (logReturn(closes, 72) / Math.sqrt(3))) / vol;
  return Math.tanh(z);
}

/** Target signed fraction of equity for a signal; weak signals stay flat. */
export function targetFrac(signal) {
  if (Math.abs(signal) < WEAK_SIGNAL) return 0;
  return MAX_FRAC_PER_PAIR * signal;
}

/**
 * Market-hours guard, New York time: no orders in the daily rollover pause
 * (4:55–5:15pm), while closed over New Year/weekend (Dec 31 5pm to
 * Jan 3 5pm), or after the race ends (Jan 4 5pm).
 */
export function marketOpen(now = new Date()) {
  if (now.getTime() >= RACE_END_MS) return false;
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    weekday: 'short',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    hourCycle: 'h23',
  }).formatToParts(now);
  const get = (type) => parts.find((p) => p.type === type)?.value;
  const minutes = Number(get('hour')) * 60 + Number(get('minute'));
  if (minutes >= 16 * 60 + 55 && minutes < 17 * 60 + 15) return false;
  const month = Number(get('month'));
  const day = Number(get('day'));
  // Closed from Dec 31 5pm NY through Jan 3 5pm NY.
  if (month === 12 && day === 31 && minutes >= 17 * 60) return false;
  if (month === 1 && day >= 1 && day <= 2) return false;
  if (month === 1 && day === 3 && minutes < 17 * 60) return false;
  return true;
}

async function placeOrder(state, pair, deltaNotional, price, why) {
  // qty is in base currency. For USD-quoted pairs notional = qty * price;
  // for USD-base pairs (USD-CAD, USD-CHF) one unit is one US dollar.
  const rawQty = pair.usdQuoted ? deltaNotional / price : deltaNotional;
  const qty = Math.floor(Math.abs(rawQty) * 100) / 100;
  if (!(qty > 0)) return false;
  state.saved.seq += 1;
  const clientOrderId = `mf1.${state.commit8}.${state.saved.seq}`;
  const request = {
    client_order_id: clientOrderId,
    symbol: pair.symbol,
    asset_class: 'fx',
    side: deltaNotional > 0 ? 'buy' : 'sell',
    type: 'market',
    qty: qty.toFixed(2),
    time_in_force: 'gtc',
  };
  if (state.dryRun) {
    log(`DRY ${request.side} ${request.qty} ${pair.symbol} (${why}) id=${clientOrderId}`);
    saveState(state);
    return true;
  }
  const accepted = await api(state, '/v1/orders', {
    method: 'POST',
    body: JSON.stringify(request),
  });
  state.saved.ordersSent += 1;
  state.saved.lastTradeAt[pair.symbol] = Date.now();
  saveState(state);
  log(
    `${request.side} ${request.qty} ${pair.symbol} (${why}) id=${clientOrderId} ` +
      `order=${accepted.receipt?.order_id ?? accepted.order?.id ?? '?'} ` +
      `status=${accepted.order?.status ?? '?'}`,
  );
  return true;
}

async function cycle(state) {
  if (!marketOpen()) {
    log('market closed (rollover pause, New Year/weekend, or race over); waiting');
    return;
  }
  const [account, positionList] = await Promise.all([
    api(state, '/v1/account'),
    api(state, '/v1/positions'),
  ]);
  const equity = Number(account.equity);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error('equity unavailable');
  const positions = new Map(
    (positionList.items ?? []).map((p) => [String(p.symbol), Number(p.qty ?? 0)]),
  );
  log(`equity=${equity.toFixed(2)} ordersSent=${state.saved.ordersSent}`);

  // First pass: signals and raw targets, so the total cap can scale them.
  const plans = [];
  for (const pair of PAIRS) {
    let closes;
    try {
      closes = await hourlyCloses(pair.kraken);
    } catch (err) {
      log(`${pair.symbol} price fetch failed, skipped: ${err.message}`);
      continue;
    }
    if (closes.length < 80) {
      log(`${pair.symbol} only ${closes.length} hourly closes, skipped`);
      continue;
    }
    const price = closes[closes.length - 1];
    const signal = signalFor(closes);
    if (!Number.isFinite(price) || price <= 0 || !Number.isFinite(signal)) {
      log(`${pair.symbol} non-finite price/signal, skipped`);
      continue;
    }
    const heldQty = positions.get(pair.symbol) ?? 0;
    const held = pair.usdQuoted ? heldQty * price : heldQty;
    plans.push({ pair, price, signal, held, target: targetFrac(signal) * equity });
  }
  const grossTarget = plans.reduce((sum, p) => sum + Math.abs(p.target), 0);
  const scale = grossTarget > MAX_TOTAL_FRAC * equity
    ? (MAX_TOTAL_FRAC * equity) / grossTarget
    : 1;

  for (const plan of plans) {
    const { pair, price, signal, held } = plan;
    const target = plan.target * scale;
    let delta = target - held;
    log(
      `${pair.symbol} price=${price} signal=${signal.toFixed(3)} ` +
        `target=${target.toFixed(0)} held=${held.toFixed(0)} delta=${delta.toFixed(0)}`,
    );
    const sinceLast = Date.now() - (state.saved.lastTradeAt[pair.symbol] ?? 0);
    const isFirstEntry = held === 0 && target !== 0 && !state.saved.entries[pair.symbol];

    if (Math.abs(delta) < MIN_TRADE_FRAC * equity) {
      // Activity floor: late in the race, step toward the target in small
      // trades so the entry clears the minimum-fills gate with real fills.
      const daysLeft = (RACE_END_MS - Date.now()) / 86_400_000;
      const paceNeeded = state.saved.ordersSent < 12 && daysLeft < 3;
      if (!paceNeeded || sinceLast < MIN_TRADE_GAP_MS) continue;
      const step = Math.sign(delta || signal || 1) * 0.005 * equity;
      try {
        await placeOrder(state, pair, step, price, 'activity pace');
      } catch (err) {
        log(`${pair.symbol} order refused: ${err.message}`);
      }
      continue;
    }
    if (!isFirstEntry && sinceLast < MIN_TRADE_GAP_MS) continue;

    // First entry in two half tranches; the signal is re-read before the rest.
    if (isFirstEntry) delta /= 2;
    // One order may open or add at most 25% of equity; we stay far under.
    delta = Math.max(-0.15 * equity, Math.min(0.15 * equity, delta));
    try {
      const sent = await placeOrder(state, pair, delta, price, isFirstEntry ? 'first tranche' : 'rebalance');
      if (sent && isFirstEntry && !state.dryRun) {
        state.saved.entries[pair.symbol] = Date.now();
        saveState(state);
      }
    } catch (err) {
      log(`${pair.symbol} order refused: ${err.message}`);
    }
  }
}

async function main() {
  const commit8 = need('RACE_COMMIT8').toLowerCase();
  if (!/^[0-9a-f]{8}$/.test(commit8)) throw new Error('RACE_COMMIT8 must be 8 hex chars');
  const state = {
    base: (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, ''),
    apiKey: need('CT_API_KEY'),
    commit8,
    stateFile: process.env.STATE_FILE || './bot-state.json',
    dryRun: process.env.DRY_RUN === '1',
    saved: null,
  };
  state.saved = loadState(state.stateFile);
  const cycleMs = Number(process.env.CYCLE_MS || 300_000);
  log(`Calm FX Carry starting (dryRun=${state.dryRun}, cycle=${cycleMs}ms)`);
  for (;;) {
    try {
      await cycle(state);
    } catch (err) {
      log(`cycle failed: ${err.message}`);
    }
    if (Date.now() >= RACE_END_MS) {
      log('race window over; exiting');
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, cycleMs));
  }
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop())) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
