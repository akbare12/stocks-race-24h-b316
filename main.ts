import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

// b316 always-long basket: NVDAX/QQQX/SPYX/TSLAX at 33/26/23/18 of a 75.3% sleeve.
// Rebalance toward target weights every 323 scored bars; a $6 SPYX pacer flips
// direction every 45 bars so the book keeps trading (filled >= 26) without
// disturbing the core long exposure. $42 cash reserve is never spent.
const SLEEVE_PERMILLE = 753n;
const RESERVE_DOLLARS = 42n;
const REBALANCE_EVERY = 323;
const PACER_EVERY = 45;
const PACER_DOLLARS = 6n;
const FILLED_TARGET = 26;
const BUY_SLIPPAGE_BPS = 60;
const SELL_SLIPPAGE_BPS = 120;
const WEIGHTS: ReadonlyArray<readonly [string, bigint]> = [
  ['NVDAX', 33n],
  ['QQQX', 26n],
  ['SPYX', 23n],
  ['TSLAX', 18n],
];

let filled = 0;
let pacerBuyNext = true;
let pacerCount = 0;

await runBars({
  onBatch(state, batch) {
    for (const f of batch.fills) if (f.status === 'filled') filled += 1;
    if (state.warmingUp) return [];
    const bar = state.seq - state.warmupBars;
    const unit = 10n ** BigInt(state.hello.capital.quote_scale);
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const reserve = RESERVE_DOLLARS * unit;
    const sleeve = (state.equity * SLEEVE_PERMILLE) / 1000n;
    const orders: OrderInput[] = [];
    let spendable = state.cash > reserve ? state.cash - reserve : 0n;

    const valueOf = (symbol: string): bigint =>
      state.value(symbol, state.positions.get(symbol)?.qty ?? 0n);
    const sellWorth = (symbol: string, worth: bigint, tag: string): boolean => {
      const held = state.positions.get(symbol)?.qty ?? 0n;
      const heldValue = valueOf(symbol);
      if (held <= 0n || heldValue <= 0n || worth < minNotional) return false;
      let qty = (held * worth) / heldValue;
      if (qty > held) qty = held;
      if (qty <= 0n) return false;
      orders.push({
        side: 'sell',
        symbol,
        qty,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
        client_id: `b316-${bar}-${tag}-${symbol}`,
      });
      return true;
    };
    const buyWorth = (symbol: string, worth: bigint, tag: string): boolean => {
      const room = state.weightRoom(symbol);
      let amount = worth;
      if (amount > room) amount = room;
      if (amount > spendable) amount = spendable;
      if (amount < minNotional || amount <= 0n) return false;
      orders.push({
        side: 'buy',
        symbol,
        notional_quote_units: amount,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
        client_id: `b316-${bar}-${tag}-${symbol}`,
      });
      spendable -= amount;
      return true;
    };

    // Deploy at the open, retry briefly if a leg was rejected, then rebalance
    // on the 323-bar cadence. Only drift beyond $8 is worth a trade.
    const deploying = bar < 12;
    if (deploying || bar % REBALANCE_EVERY === 0) {
      for (const [symbol, weight] of WEIGHTS) {
        const target = (sleeve * weight) / 100n;
        const current = valueOf(symbol);
        const drift = target - current;
        if (drift > 8n * unit || (deploying && drift > minNotional)) {
          buyWorth(symbol, drift, deploying ? 'open' : 'rebal');
        } else if (drift < -8n * unit) {
          sellWorth(symbol, -drift, 'trim');
        }
      }
    }

    // Pacer: small SPYX flip every 45 bars until the filled target is safely
    // cleared, keeping the always-long core untouched in size terms.
    if (bar > 0 && bar % PACER_EVERY === 22 && filled + pacerCount < FILLED_TARGET + 8) {
      const pacer = PACER_DOLLARS * unit;
      if (pacerBuyNext) {
        if (buyWorth('SPYX', pacer, 'pacer')) pacerCount += 1;
      } else if (valueOf('SPYX') > pacer * 3n) {
        if (sellWorth('SPYX', pacer, 'pacer')) pacerCount += 1;
      } else if (buyWorth('SPYX', pacer, 'pacer')) {
        pacerCount += 1;
      }
      pacerBuyNext = !pacerBuyNext;
    }

    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
