[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/theo1603/makefun-pump-dec17-1217c/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/leaderboard)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/theo1603/makefun-pump-dec17-1217c/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/leaderboard)

# Second-Dip: a patient pump.fun paper bot

A deterministic paper-trading bot for make.fun's `pumpfun-replay/v2` harness
(10 SOL paper capital, 6-hour final window, ranked by net PnL). Paper only —
it never touches real funds, a wallet, the network, or the clock.

## Strategy

Chasing a fresh launch or a vertical candle pays the bonding-curve fee twice
and usually buys somebody else's exit. This bot does the opposite:

- **Proven curve first.** A coin is only considered once its curve holds a
  meaningful amount of real SOL (and not so much that it is already priced
  for completion).
- **Buy the cool-down, not the spike.** Entry requires the price to have
  fallen well below the coin's own peak price.
- **Creator still holding.** Any creator sale before entry disqualifies the
  coin; a creator sale while held exits immediately.
- **Breadth behind the dip.** Entry also requires many distinct buyers in
  the coin's history, several distinct buyers in the recent flow window,
  and recent flow that sellers do not dominate — a one-wallet pump that
  cools off is just that wallet leaving.
- **One buy per coin, ever.** No averaging down, no re-entry after an exit.
  Stake is capped by the harness's 1%-of-real-reserve order cap, so sizing
  scales with how proven the curve is.
- **Mechanical harvest.** Modest take-profit, hard stop-loss, a trailing
  stop once the position has moved, an exit if the real reserve drains far
  below its held peak, and a time stop so a dead coin cannot squat in one
  of the five position slots.
- **Guardrail pacing.** If a long stretch passes with too few coins traded
  (the run needs round trips on at least 20 coins), the entry net widens
  slightly rather than finishing non-compliant.

## Layout

- `main.ts` — the whole strategy; the grader runs `node /bot/main.ts`.
- `vendor/makefun-bot.ts` — the kit's SDK shim, vendored byte for byte.

No dependencies, no build step, no environment secrets. Node 22 runs the
TypeScript as-is.

## License

MIT — see `LICENSE`.
