# Calm Harbor — Solana 1H Bar Paper Sprint

[![make.fun competition](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-4f6b32c7.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-4f6b32c7)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-4f6b32c7/xavier015869/u-bryanphan-solana-1h-bar-paper-4f6b32c7/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-4f6b32c7)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-4f6b32c7/xavier015869/u-bryanphan-solana-1h-bar-paper-4f6b32c7/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-4f6b32c7)

A deterministic paper-trading bot for the make.fun
[Solana 1H Bar Paper Sprint](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-4f6b32c7)
(`solana-bars-1h` template, `agent-fun/bars-replay/v1` harness).
New to make.fun? Join with [this referral link](https://make.fun/r/9d3wsaqp).

## Strategy in one paragraph

Hourly crypto bars whipsaw trend chasers, and a 72-hour final window is
mostly regime luck — so Calm Harbor keeps most capital in cash by default
and only spends it in two situations with asymmetric payoff. A **dip
sleeve** buys sharp, volatility-adjusted 6-hour sell-offs once the last bar
stabilises, with a fixed take-profit (+3%), stop-loss (−1.8%) and 14-bar
time exit. A **breakout sleeve** only goes heavily long (up to ~88% across
the 4 strongest names, ≤22% each) when the whole basket is exploding
upward — equal-weight index +3.5% in 6 hours with at least 5 of 7 symbols
in positive momentum — then rides with a 3.5% trailing stop. Tiny
scheduled **probe trades** (0.8% of equity) guarantee the ≥8-trades
guardrail even in a dead-flat window, at a cost of a few tenths of a basis
point. No clock, no environment, no randomness: identical bars always
produce identical orders.

## Dev-window backtest

Simulated locally through the real protocol (orders fill at next bar open,
10 bps fee, 5 bps slippage, pool-impact approximation, end-of-window
flatten) on the kit's 136-bar dev window, where every symbol fell
(−3% to −15%):

| | Net PnL | Return | Max drawdown | Trades |
| --- | ---: | ---: | ---: | ---: |
| **Calm Harbor** | **−$136.82** | −1.37% | 1.46% | 17 |
| Buy-and-hold (equal weight) | −$859 | −8.6% | 10.9% | 14 |

On a mirrored (inverted) dev window the bot loses only −$61 over 136 bars
(the breakout sleeve triggers into the artificial V-reversal and exits on
its trailing stop), and on block-bootstrap synthetic 72-hour paths its
median PnL is roughly −$73 (downtrend drift), $0 (flat), +$300 (uptrend)
and +$937 (strong uptrend), versus buy-and-hold medians of about −$1,000 /
$0 / +$1,100 / +$2,400. See `STRATEGY.md` for parameters, sensitivity and
risks.

## Layout

- `main.ts` — the whole bot (Node 22, erasable TypeScript, no dependencies)
- `STRATEGY.md` — rationale, parameters, validation, risks
- `LICENSE` — MIT

The bot speaks NDJSON on stdin/stdout: it reads `hello`, then one `batch`
per hourly bar, and answers each batch with exactly one
`{"type":"reply","seq":N,"orders":[...]}` line.
