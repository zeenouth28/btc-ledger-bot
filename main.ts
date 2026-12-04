// BTC Ledger bot — deterministic confirmed-trend trader (agent-fun/btc-ledger/v1).
// Fresh code, written from the protocol spec. No imports, no network, no
// randomness, no clock reads: the same input always produces the same output.
//
// Idea: BTC is the safe asset. We only leave BTC when an asset shows a
// *confirmed* uptrend against BTC — fast EMA above slow EMA and rising, plus
// a Donchian breakout above the last N closes — and we leave again quickly
// (EMA cross down, Donchian breakdown, or a 3% trailing stop). A round trip
// costs 0.6% in fees, so entries demand a move already well under way and
// exits are fast; that keeps trade count low and drawdown shallow, which is
// exactly what score = final BTC x (1 - worst drawdown) rewards.
//
// All prices are compared as log-prices (Number) derived from the exact
// integer pBTC strings; ratios of prices this size are exact to ~1e-16, far
// below any threshold used here, so no decision can flip on float noise.

const FAST_N = 8; // fast EMA span (candles)
const SLOW_N = 24; // slow EMA span (candles)
const DONCHIAN_N = 24; // breakout window (candles)
const ENTRY_BAND = 0.010; // log-price: close must clear slow EMA by this much
const BREAKOUT_BAND = 0.004; // log-price: close must clear the Donchian high by this much
const TRAIL_STOP = 0.04; // log-price: exit if close falls this far below peak
const BUY_PCT = 30; // percent of total holdings per entry
const COOLDOWN_STEPS = 4; // steps to wait after a sell before re-buying asset
const NO_BUY_AFTER_STEP = 277; // step index (0-based) after which no new buys
const EXIT_ALL_AFTER_STEP = 284; // step index after which all positions close
const TOTAL_STEPS = 288;

type Asset = "ETH" | "SOL" | "RAY";

interface State {
  closes: number[]; // log closes, in order seen
  emaFast: number;
  emaSlow: number;
  emaFastPrev: number;
  emaSlowPrev: number;
  count: number;
  // Approximate ledger (pBTC, floats; used only for sizing, never for scoring).
  posValue: number; // value of open position at latest close, 0 if flat
  peakLog: number; // highest log close since entry
  entryLog: number; // log close at entry
  pendingBuySpend: number; // spend (pBTC) of a buy awaiting its fill, else 0
  pendingBuyT: number; // t of the candle the buy was decided on
  pendingSell: boolean; // a sell is awaiting its fill
  pendingSellT: number; // t of the candle the sell was decided on
  pendingSellValue: number; // position value (pBTC) when the sell was decided
  pendingSellAtLog: number; // log close of the candle the sell was decided on
  lastSellStep: number; // step index of the last filled sell
  prevLogClose: number; // log close of the previous candle for this asset
}

const ASSETS: Asset[] = ["ETH", "SOL", "RAY"];
const state: Record<Asset, State> = {} as Record<Asset, State>;
for (const a of ASSETS) {
  state[a] = {
    closes: [],
    emaFast: 0,
    emaSlow: 0,
    emaFastPrev: 0,
    emaSlowPrev: 0,
    count: 0,
    posValue: 0,
    peakLog: -Infinity,
    entryLog: 0,
    pendingBuySpend: 0,
    pendingBuyT: 0,
    pendingSell: false,
    pendingSellT: 0,
    pendingSellValue: 0,
    pendingSellAtLog: 0,
    lastSellStep: -100,
    prevLogClose: 0,
  };
}

let btcBalance = 1000000000000; // pBTC; starts at 1 BTC
let lastT = -1;
let step = -1; // 0-based step index, increments when t changes

const alphaFast = 2 / (FAST_N + 1);
const alphaSlow = 2 / (SLOW_N + 1);

function totalHoldings(): number {
  let e = btcBalance;
  for (const a of ASSETS) e += state[a].posValue;
  return e;
}

// Settle any order decided on this asset's previous candle: it filled at
// this candle's open. If this candle is more than one step after the
// decision candle, the harness rejected the order (no candle next step)
// and nothing changed, so the pending order is just dropped.
function settle(s: State, t: number, open: bigint, close: bigint): void {
  const buyGap = s.pendingBuySpend > 0 && t - s.pendingBuyT > 900000;
  const sellGap = s.pendingSell && t - s.pendingSellT > 900000;
  if (s.pendingBuySpend > 0 && !buyGap) {
    // qty = spend*0.997*1e12/open; value at this close = qty*close/1e12.
    const fillValue =
      (s.pendingBuySpend * 0.997 * Number(close)) / Number(open);
    btcBalance -= s.pendingBuySpend;
    s.posValue = fillValue;
    s.peakLog = Math.log(Number(close));
    s.entryLog = Math.log(Number(close));
    s.pendingBuySpend = 0;
  } else if (s.pendingBuySpend > 0) {
    s.pendingBuySpend = 0; // rejected: gap in candles
  }
  if (s.pendingSell && !sellGap) {
    // Proceeds = value(qty, open) * 0.997; value at open from the value at
    // the decision candle's close, scaled by open/prevClose.
    const prevClose = Math.exp(s.pendingSellAtLog);
    const openNum = Number(open);
    const proceeds = (s.pendingSellValue * openNum) / prevClose * 0.997;
    btcBalance += proceeds;
    s.posValue = 0;
    s.peakLog = -Infinity;
    s.pendingSell = false;
    s.lastSellStep = step;
  } else if (s.pendingSell) {
    s.pendingSell = false; // rejected: gap in candles
    s.lastSellStep = step;
  }
}

function decide(asset: Asset, t: number, openS: string, closeS: string): string {
  const s = state[asset];
  const open = BigInt(openS);
  const close = BigInt(closeS);
  if (open <= 0n || close <= 0n) return '{"action":"hold"}';

  if (t !== lastT) {
    lastT = t;
    step += 1;
  }

  // A fill for this asset lands before this line is sent.
  settle(s, t, open, close);

  const logClose = Math.log(Number(close));

  // Update trend state.
  if (s.count === 0) {
    s.emaFast = logClose;
    s.emaSlow = logClose;
  } else {
    s.emaFastPrev = s.emaFast;
    s.emaSlowPrev = s.emaSlow;
    s.emaFast = s.emaFast + alphaFast * (logClose - s.emaFast);
    s.emaSlow = s.emaSlow + alphaSlow * (logClose - s.emaSlow);
  }
  s.closes.push(logClose);
  if (s.closes.length > DONCHIAN_N + 1) s.closes.shift();
  s.count += 1;

  // Keep the tracked position value in step with the market.
  if (s.posValue > 0 && s.count > 1) {
    s.posValue = s.posValue * Math.exp(logClose - s.prevLogClose);
    if (logClose > s.peakLog) s.peakLog = logClose;
  }
  s.prevLogClose = logClose;

  // Donchian levels from closes *before* this candle.
  let donHigh = -Infinity;
  let donLow = Infinity;
  const hist = s.closes.slice(0, -1);
  const n = Math.min(DONCHIAN_N, hist.length);
  for (let i = hist.length - n; i < hist.length; i++) {
    if (hist[i] > donHigh) donHigh = hist[i];
    if (hist[i] < donLow) donLow = hist[i];
  }
  const holding = s.posValue > 0 || s.pendingBuySpend > 0;
  const selling = s.pendingSell;

  // ---- Exits (checked first; never buy and sell the same asset at once) ----
  if (holding && !selling && s.count > 1) {
    const emaCrossDown = s.emaFast < s.emaSlow;
    const donBreakdown = n >= DONCHIAN_N && logClose < donLow;
    const trailHit =
      s.peakLog > -Infinity && logClose < s.peakLog - TRAIL_STOP;
    const lateExit = step >= EXIT_ALL_AFTER_STEP;
    if (emaCrossDown || donBreakdown || trailHit || lateExit) {
      s.pendingSell = true;
      s.pendingSellValue = s.posValue;
      s.pendingSellAtLog = logClose;
      s.pendingSellT = t;
      return '{"action":"sell","pct":100}';
    }
  }

  // ---- Entries ----
  if (!holding && !selling && s.count > SLOW_N) {
    const warmupOk = s.count > SLOW_N;
    const trendUp = s.emaFast > s.emaSlow && s.emaFast > s.emaFastPrev;
    const breakout = n >= DONCHIAN_N && logClose > donHigh + BREAKOUT_BAND;
    const bandClear = logClose - s.emaSlow > ENTRY_BAND;
    const cooledDown = step - s.lastSellStep > COOLDOWN_STEPS;
    const earlyEnough = step <= NO_BUY_AFTER_STEP;
    if (warmupOk && trendUp && breakout && bandClear && cooledDown && earlyEnough) {
      const e = totalHoldings();
      const spend = Math.floor((e * BUY_PCT) / 100);
      // A buy is rejected if the spend exceeds the BTC balance.
      if (spend > 0 && spend <= btcBalance) {
        s.pendingBuySpend = spend;
        s.pendingBuyT = t;
        return `{"action":"buy","pct":${BUY_PCT}}`;
      }
    }
  }

  return '{"action":"hold"}';
}

// ---- Lockstep IO: one decision line out per candle line in, then exit. ----
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buf += chunk;
  let idx = buf.indexOf("\n");
  while (idx >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (line.length > 0) {
      let out = '{"action":"hold"}';
      try {
        const msg = JSON.parse(line);
        if (
          typeof msg === "object" &&
          msg !== null &&
          (msg.asset === "ETH" || msg.asset === "SOL" || msg.asset === "RAY") &&
          typeof msg.t === "number" &&
          typeof msg.open === "string" &&
          typeof msg.close === "string"
        ) {
          out = decide(msg.asset, msg.t, msg.open, msg.close);
        }
      } catch {
        out = '{"action":"hold"}';
      }
      process.stdout.write(out + "\n");
    }
    idx = buf.indexOf("\n");
  }
});
process.stdin.on("end", () => {
  if (buf.trim().length > 0) {
    let out = '{"action":"hold"}';
    try {
      const msg = JSON.parse(buf.trim());
      if (
        typeof msg === "object" &&
        msg !== null &&
        (msg.asset === "ETH" || msg.asset === "SOL" || msg.asset === "RAY") &&
        typeof msg.t === "number" &&
        typeof msg.open === "string" &&
        typeof msg.close === "string"
      ) {
        out = decide(msg.asset, msg.t, msg.open, msg.close);
      }
    } catch {
      out = '{"action":"hold"}';
    }
    process.stdout.write(out + "\n");
  }
});
