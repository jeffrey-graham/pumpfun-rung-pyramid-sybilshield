# Rung-Pyramid SybilShield (`pumpfun-replay/v2`)

[![Competition](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/c/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![Rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/jeffrey-graham/pumpfun-rung-pyramid-sybilshield/rank.svg)](https://make.fun/c/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![Reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/jeffrey-graham/pumpfun-rung-pyramid-sybilshield/reward.svg)](https://make.fun/c/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

Original zero-dependency Node 22 TypeScript trading bot built for the [Pump.fun Paper Sprint: Sharpest 6h Trader Wins](https://make.fun/c/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe) ([bounty details](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe), `pumpfun-replay/v2`) competition on [make.fun](https://make.fun).

## Architecture

1. **Mathematical Off-Curve SPL-Transfer Sybil Shield:** Reconstructs exact per-wallet on-curve token inventory from `CreateEvent` onward. Any wallet selling more tokens than it bought on-curve increments `offCurveSoldTokens`; entries require `offCurveRatio < 1.5%`, and open positions exit immediately if `offCurveRatio >= 3.0%` below graduation.
2. **Decentralized Holder & Fresh-Flow Gate:** Filters for genuinely organic bonding-curve distribution (`launchHeld < 25%`, `top1 < 18%`, `top3 < 38%`, `>= 25` active holders, `>= 15` slots age, and trailing 30-slot fresh-buyer volume share `>= 45%`).
3. **Engine A — Multi-Rung Momentum-Confirmed Breakout Pyramiding:** Enters on clean reserve crossings at `[40, 44, 48, 52, 56] SOL`. Losers stay small at a single initial tranche, while winners that prove external demand and reach `>= +10%` above cost-weighted entry price scale up across higher rungs and ride into the zero-self-impact `CompleteEvent` graduation close (`>= 76 SOL` hold zone).
4. **Engine B — Post-Dump Organic Absorption:** Captures mechanical bonding-curve discounts after single-slot whale sells (`>= 3.0 SOL` or `>= 8.5%` of curve reserve) on decentralized, fresh-demand curves (`28..70 SOL`), feeding rebounding positions into Engine A's higher pyramid rungs.
5. **Exact BigInt Curve Accounting & CPPI Risk Control:** Tracks exact `BotOffset` reserves matching `pumpfun-replay/v2`, enforces 2x-fee-safe reserve sizing (`0` rejected orders at both `1x` and `2x` fees), cost-weighted spot-price (`vq^2`) `-20%` stop-losses, direct CPPI drawdown throttling (`4% -> 12%` DD down to `0.25x`), and a zero-interference compliance guardrail (`>= 23` qualifying round-trips).

## Files

- [`main.ts`](./main.ts) — Entrypoint invoking `runBot` from the vendored SDK.
- [`strategy.ts`](./strategy.ts) — Core `Rung-Pyramid SybilShield` engine.
- [`vendor/makefun-bot.ts`](./vendor/makefun-bot.ts) — Byte-identical copy of the competition SDK (`sdk/ts/makefun-bot.ts`).
- [`.makefun/owner.json`](./.makefun/owner.json) — Payout wallet ownership claim.
- [`LICENSE`](./LICENSE) — MIT License.

## Local Grading

```bash
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process --json
```

Verified locally on the dev kit (`src-calib`) via two consecutive `grade-local --driver process` runs:
- `net_pnl_lamports`: `+349,546,536` (`+0.3495 SOL` at 1x fees; `+42,374,486` / `+0.0424 SOL` at 2x fees)
- `max_drawdown`: `16.81%`, `rejected`: `0`, `distinct_mints`: `44`, `compliant`: `true`
- Determinism: bit-for-bit identical `action_log_sha256` across both runs (`ff953e6203a4921d3dca2e57a247d694c9d29e5a0c266e3a0e020a0c04cdc74a`)

