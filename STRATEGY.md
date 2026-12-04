# Strategy: Confirmed-Trend BTC Preservation Bot

## Goal

Start with 1 BTC of paper money, trade ETH, SOL and RAY against BTC on
15-minute candles, and maximise **final BTC × (1 − worst drawdown)**.
That score punishes drawdown as hard as it rewards gains, so the bot's first
job is to stay in BTC — the safe asset — and only leave it for a trend that
has already proved itself. A round trip costs 0.6% in fees (0.3% each way),
so a trade must clear well above that to be worth taking.

## How it decides

All decisions use log-prices computed from the exact integer pBTC strings
(`BigInt` parses, `Number` log-ratios). The bot is fully deterministic: no
randomness, no clock, no environment reads, one decision line per candle
line, in lockstep.

Per asset (ETH, SOL, RAY) it tracks:

- **Fast EMA (8 candles) and slow EMA (24 candles)** of log closes.
- **Donchian channel (24 candles)**: the highest and lowest closes of the
  previous 24 candles, excluding the current one.
- **Peak close since entry**, for the trailing stop.
- **An approximate ledger** (BTC balance + position values at latest close)
  used only to size buys. Fills are modelled as landing at the next candle's
  open: a buy decided on candle *t* is treated as filled at candle *t+1*'s
  open (and dropped if the asset has no candle at the next step, since the
  harness rejects it then). This ledger never affects the harness's own
  accounting; it only keeps the bot from over-committing.

### Entry (buy 30% of total holdings)

All of these must hold at once:

1. **Trend up**: fast EMA above slow EMA, and fast EMA rising.
2. **Breakout**: close above the Donchian high of the last 24 closes by at
   least 0.4% (log).
3. **Fee-aware band**: close above the slow EMA by at least 1.0% (log) —
   comfortably more than the 0.6% round-trip fee.
4. **Cooldown**: at least 4 steps since this asset's last sell, so a
   whipsaw exit is not instantly re-entered.
5. **Timing**: no new buys after step 277 of 288 (an order on the last steps
   can never fill, and a late fill has no time to pay for its fee).
6. **At most one open position per asset**, and the spend must fit inside
   the BTC balance (otherwise the harness would reject the buy).

### Exit (sell 100% of the position)

Whichever comes first:

1. **Trend reversal**: fast EMA crosses below slow EMA.
2. **Breakdown**: close below the Donchian low of the last 24 closes.
3. **Trailing stop**: close falls 4% (log) below the highest close since entry.
4. **End of window**: all positions close from step 284 onward, so the final
   steps cannot drag the equity curve down after the trade has paid off.

### What it never does

- No buys in the final ~10 steps; no position is ever held into the close
  without an active exit rule.
- No martingale / averaging down: a losing position is exited, never added to.
- No trading on volume (always `"0"` in this feed), no high/low breakout
  signals (high/low are widened ratio bounds, information only).

## Why this shape

The practice window (Dec 1–4) is a falling market for all three assets
against BTC (−2.5% to −5% over 3 days) with large swings (±6–9% over 6
hours) and ~13–15% buy-and-hold drawdowns. The winning pattern on the live
practice board is the same one used here: few trades (3–10), a confirmed
trend (EMA crossover + breakout), a fee-aware entry band, and tight
drawdown control (~1–2%). This bot's practice result is 10 trades with a
1.78% worst drawdown, i.e. it spends most of the window in BTC and only
rides the upswings that confirm.

## Parameters (chosen for stability, not a sharp peak)

| Parameter | Value |
|---|---|
| Fast / slow EMA | 8 / 24 candles |
| Donchian window | 24 candles |
| Entry band above slow EMA | 1.0% (log) |
| Breakout band above Donchian high | 0.4% (log) |
| Trailing stop | 4.0% (log) below peak |
| Buy size | 30% of total holdings |
| Re-entry cooldown | 4 steps |
| No new buys / exit all | after step 277 / from step 284 |

Neighbouring configurations were tested on the practice window and give the
same or nearly the same score (trailing stop 3.5–5% and entry band 0.8–1.2%
all score identically at 1.0313 BTC; buy sizes 25% and 35% score lower), so
the result is a plateau rather than a single tuned point — which matters,
because the final window (Dec 11–14) is unseen and a sharp peak would not
survive it.
