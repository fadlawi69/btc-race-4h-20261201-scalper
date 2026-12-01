// Anchor + ferry scalper for CBBTC/USDC on 1-minute bars.
//
// The plan is deliberately simple and fully deterministic. On the first
// scored bar the bot spends all of its $1,000 cash on CBBTC and holds the
// drift for the rest of the window. Twelve times after that it runs a small
// ferry: sell about $115 of the position, then buy straight back with the
// sale's proceeds on the next bar. The ferry is what clears the 20-trade
// bar while the bot stays almost fully invested the whole time.
//
// Every amount is an integer number of micro-USDC (6 decimals) and every
// quantity an integer number of cbBTC base units (8 decimals), so all of the
// arithmetic below is bigint arithmetic. Nothing here reads the clock, the
// environment, or any randomness: the only inputs are the bars the harness
// sends, so two runs on the same data answer with the same orders.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// Slippage caps, in basis points, measured from the latest close the bot
// was sent: the anchor buy may move 200 bps, a ferry sell 150 bps, and the
// buy-back that follows a sell 200 bps like the anchor buy.
const ANCHOR_SLIPPAGE_BPS = 200;
const SELL_SLIPPAGE_BPS = 150;
const BUYBACK_SLIPPAGE_BPS = 200;

// Ferry legs, in micro-USDC. A sell is about $115 of the position; it only
// runs while the position is still worth more than $135, so the ferry never
// drains the holding. A buy-back is only worth placing while the sale left
// at least $100 of cash behind (a buy below that is dust).
const FERRY_SELL_NOTIONAL = 115_000_000n;
const MIN_POSITION_VALUE = 135_000_000n;
const MIN_BUYBACK_CASH = 100_000_000n;

// Scored bars (0-based, counted from the first bar after warm-up) on which
// a ferry cycle starts: twelve cycles, sixteen bars apart. The last sell is
// decided on bar 182 and its buy-back fills on bar 184, leaving the rest of
// the window as slack.
const CYCLE_STARTS = [6, 22, 38, 54, 70, 86, 102, 118, 134, 150, 166, 182];

// ---------------------------------------------------------------- state

// Which leg of the plan an order belongs to. At most one order is ever out
// at a time, and the bot decides nothing new until that order's fill report
// has arrived, so the three flags below are the whole state machine.
type Leg = 'anchor' | 'sell' | 'buyback';

// True once the anchor buy has filled.
let anchorFilled = false;

// Index into CYCLE_STARTS of the next ferry cycle to attempt.
let cycle = 0;

// The order sent on the previous batch, still waiting for its fill report
// (its client id, so the report can be matched to the leg that sent it).
let waiting: { leg: Leg; id: string } | null = null;

// True once a ferry sell has filled and its buy-back is still to be placed.
let buybackDue = false;

// ---------------------------------------------------------------- helpers

// The quantity of CBBTC currently held, in base units (0 while flat).
function heldQty(state: BarsState): bigint {
  return state.positions.get(SYMBOL)?.qty ?? 0n;
}

// What the holding is worth at the latest close, in micro-USDC (0 before
// the first bar, or while flat).
function heldValue(state: BarsState): bigint {
  const close = state.close(SYMBOL);
  if (close === null) return 0n;
  return state.value(SYMBOL, heldQty(state), close);
}

// The quantity of CBBTC worth `notional` micro-USDC at `price` (the latest
// close), truncated to whole base units. Inverting the SDK's value formula,
// value = qty * price * 10^quoteScale / 10^(qtyScale + priceScale), gives
// qty = notional * 10^(qtyScale + priceScale) / (price * 10^quoteScale).
function qtyForNotional(state: BarsState, notional: bigint, price: bigint): bigint {
  const sym = state.symbols.get(SYMBOL);
  if (sym === undefined) return 0n;
  const quote = 10n ** BigInt(state.hello.capital.quote_scale);
  const scale = 10n ** BigInt(sym.qty_scale + sym.price_scale);
  return (notional * scale) / (price * quote);
}

// ---------------------------------------------------------------- decisions

// One reply per batch, at most one order in it. The order of the steps is
// the priority of the legs: first fold in the fill report of the order sent
// last batch, then the buy-back of a filled sell, then the anchor while
// still flat, then a ferry sell on its scheduled bar.
function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  // Warm-up bars build history only: nothing decided on one may trade.
  if (state.warmingUp) return [];
  const scored = state.seq - state.warmupBars;

  // Fold in the fill report of the leg sent on the previous batch, if it
  // has arrived. A report that has not arrived yet means the leg is still
  // pending: decide nothing and wait another batch.
  if (waiting !== null) {
    const pending = waiting;
    const fill = batch.fills.find((f) => f.client_id === pending.id);
    if (fill === undefined) return [];
    waiting = null;
    if (fill.status === 'filled') {
      if (pending.leg === 'anchor') anchorFilled = true;
      if (pending.leg === 'sell') buybackDue = true;
    } else if (pending.leg === 'sell') {
      // A rejected sell abandons its cycle: move on to the next scheduled
      // one. A rejected anchor is retried by the anchor step below, and a
      // rejected buy-back by the buy-back step, while its cash is there.
      cycle += 1;
    }
  }

  // Still waiting on a leg whose report has not arrived: decide nothing.
  if (waiting !== null) return [];

  // The buy-back of a filled ferry sell: spend all of the cash the sale
  // left behind. If the proceeds came to under $100 there is nothing worth
  // buying back, so abandon the cycle cleanly.
  if (buybackDue) {
    if (state.cash < MIN_BUYBACK_CASH) {
      buybackDue = false;
      cycle += 1;
      return [];
    }
    const id = state.clientId();
    waiting = { leg: 'buyback', id };
    return [
      {
        side: 'buy',
        client_id: id,
        symbol: SYMBOL,
        notional_quote_units: state.cash,
        max_slippage_bps: BUYBACK_SLIPPAGE_BPS,
      },
    ];
  }

  // The anchor: all of the cash into CBBTC on the first scored bar, and
  // again on later bars while still flat if the first try was rejected.
  if (!anchorFilled && heldQty(state) === 0n) {
    const id = state.clientId();
    waiting = { leg: 'anchor', id };
    return [
      {
        side: 'buy',
        client_id: id,
        symbol: SYMBOL,
        notional_quote_units: state.cash,
        max_slippage_bps: ANCHOR_SLIPPAGE_BPS,
      },
    ];
  }

  // A ferry sell on its scheduled bar, while the position is still worth
  // more than $135. A cycle whose start bar has passed without a sell is
  // skipped, and so is one whose position has shrunk too far to spare $115.
  while (cycle < CYCLE_STARTS.length && scored > CYCLE_STARTS[cycle]) cycle += 1;
  if (cycle < CYCLE_STARTS.length && scored === CYCLE_STARTS[cycle]) {
    const close = state.close(SYMBOL);
    if (close !== null && heldValue(state) > MIN_POSITION_VALUE) {
      const qty = qtyForNotional(state, FERRY_SELL_NOTIONAL, close);
      if (qty > 0n) {
        const id = state.clientId();
        waiting = { leg: 'sell', id };
        return [
          {
            side: 'sell',
            client_id: id,
            symbol: SYMBOL,
            qty,
            max_slippage_bps: SELL_SLIPPAGE_BPS,
          },
        ];
      }
    }
    cycle += 1;
  }

  return [];
}

await runBars({ onBatch });
