# Sprint Solana 6h Paper-Trading Bot

[![make.fun competition](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7.svg)](https://make.fun/c/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![rank](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/Hellboys87/sprint-solana-6h-20261130/rank.svg)](https://make.fun/c/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![reward](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/Hellboys87/sprint-solana-6h-20261130/reward.svg)](https://make.fun/c/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)

A floor-dip bot for the 6-hour Solana memecoin paper-trading sprint. It watches every new pump.fun bonding curve and buys only launches that dipped back to within 12% of their create price — a curve's price almost never falls below create, so buying near the floor caps the downside while the upside stays open — with several distinct buyers and a creator who has not sold. It scales into a position with small adds while the curve's real SOL grows and the price stays near the floor, then lets winners run to a +200% take-profit (or a trailing stop), cuts losers at −5%, and never holds longer than 3000 slots. Paper money only; deterministic, stdlib only, no network, no clock, no randomness.

## Run it

```sh
node main.ts
```

The bot speaks agent-fun/replay/v2 on stdin/stdout: the harness sends `hello`, `batch`, and `done` lines and the bot replies with one `reply` per batch.
