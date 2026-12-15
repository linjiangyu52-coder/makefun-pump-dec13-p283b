# Deep-Reserve Resumption

[![make.fun competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/linjiangyu52-coder/makefun-pump-dec13-p283b/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/linjiangyu52-coder/makefun-pump-dec13-p283b/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

A deterministic paper-trading bot for the make.fun pump.fun 6h replay
(`pumpfun-forward-6h`, ranked by net PnL). Paper money only; no real funds traded.

## Strategy

Most fresh curves die in their first burst. This bot only pays for a
*resumption*: a curve that already built a deep real reserve, went quiet for a
spell without collapsing, and then attracts a fresh crowd of distinct buyers
again. The first ticket is a small probe; size is earned afterwards with adds
into a position already in profit while buyer breadth stays wide. Exits are
mechanical — a hard stop, staged profit-taking at +40%, a trailing give-back
limit once the trade has paid, a flow-reversal exit, and a time stop so a dead
position frees one of the five slots. A pacing rule loosens the entry gates
when the round-trip mint count falls behind the guardrail pace, and a
drawdown guard scales size down as equity falls from its peak.

Deterministic: no clock, no randomness, no network. All state derives from
the replay batch stream. `main.ts` is the entrypoint; `vendor/makefun-bot.ts`
is the kit's SDK shim, vendored byte for byte.

Competition: https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750
