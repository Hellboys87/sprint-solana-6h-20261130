// Floor-dip bot for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// What the dev window shows:
//  * A curve's price almost never falls below its create price: tokens only
//    exist because someone bought them, so when everyone exits the virtual SOL
//    reserve returns to its 30 SOL start and the price returns to create.
//    Buying a launch after it ran +20% means the trip back to the floor is a
//    -20% loss; buying near the floor caps the downside near the entry.
//  * The creator's first buy pumps the price ~+20% at once, so the floor is
//    only attainable on the dip back: about half the coins revisit within
//    +10% of create within ~2000 slots, and entries far above the floor lose
//    much more; entries are allowed up to +12% to keep enough coins trading
//    for the 20-mint guardrail.
//  * Early buys are capped at 1% of the curve's real SOL, so the first buy is
//    tiny (a few milli-SOL) and the fixed tx fee dominates small stakes; the
//    bot therefore only buys when the cap allows at least 0.01 SOL, which is
//    also the round-trip size the guardrails count.
//  * Most trips lose a little (fees plus drift back to the floor) and a few
//    coins run +200%, so exits let winners run: a high take-profit, a tight
//    stop just under the entry, and a trailing stop once the trade is up.
//
// Entry: a coin that dipped back to within maxRunupBps of its create price,
// still holds real SOL, has several distinct buyers, and whose creator has
// not sold. It scales in with small adds while the curve's real SOL grows
// and the price stays near the floor, then lets winners run. One entry per
// coin (a second entry after an exit is allowed only when maxEntriesPerCoin
// is raised from its default of 1).
//
// Pure function of the batches: no clock, no randomness, no I/O.

import { BPS, type BotState, type Batch, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Oldest age (slots since create) at which a first buy may still be decided. */
  maxAge: number;
  /** Price now over create price, in bps, at most at entry (1000 = +10%). */
  maxRunupBps: number;
  /** Highest run-up (bps over create) the coin must have reached before entry. 0 = off. */
  minPeakBps: number;
  /** Real SOL reserve window at decision time (lamports). */
  minRealSol: number;
  maxRealSol: number;
  /** Distinct non-creator buyers seen before entry: window. */
  minBuyers: number;
  maxBuyers: number;
  /** Trades seen before entry, at least. */
  minTrades: number;
  /** Creator's own buys in the create slot: at most this (lamports). */
  maxDevBuy: number;
  /** Creator sold before entry: skip the coin. */
  skipDevSold: boolean;
  /** The most recent trade must be a buy (the dip is being bought, not sold into). */
  lastMustBeBuy: boolean;
  /** Most slots since the coin's last trade for an entry to be considered. */
  maxStaleSlots: number;
  /** Lamports to aim for in the first buy. */
  stakeLamports: number;
  /** Smallest single buy worth paying the tx fee for. */
  minBuyLamports: number;
  /** Slippage allowed on buys (bps). */
  buySlippageBps: number;
  /** Extra buys after the first, while the coin keeps qualifying. */
  maxAdds: number;
  /** An add needs real SOL at least this (lamports) and run-up at most this (bps). */
  addMinRealSol: number;
  addMaxRunupBps: number;
  /** Lamports per add. */
  addLamports: number;
  /** Slots between buys on the same coin. */
  addDelay: number;
  /** Partial take-profit: sell this share once value is tp1Bps over basis. 0 = off. */
  tp1Bps: number;
  tp1PartBps: number;
  /** Exit the rest when value is this far over basis (bps). */
  tpBps: number;
  /** Exit when value is this far under basis (bps). */
  slBps: number;
  /** Trailing stop: once up at least trailArmBps, exit on a fall of trailBps from best. */
  trailArmBps: number;
  trailBps: number;
  /** Exit after holding this many slots. */
  maxHold: number;
  /** Exit when the creator sells while held. */
  exitOnDevSell: boolean;
  /** Most new entries per reply. */
  maxEntriesPerBatch: number;
  /** Most entries per coin over the run (1 = no re-entry after an exit). */
  maxEntriesPerCoin: number;
  /** Slots to wait after an exit before the same coin may be bought again. */
  cooldownSlots: number;
}

export const DEFAULT_PARAMS: Params = {
  maxAge: 2000,
  maxRunupBps: 1200,
  minPeakBps: 0,
  minRealSol: 300_000_000,
  maxRealSol: 30_000_000_000,
  minBuyers: 2,
  maxBuyers: 8,
  minTrades: 2,
  maxDevBuy: 2_500_000_000,
  skipDevSold: true,
  lastMustBeBuy: false,
  maxStaleSlots: 5,
  stakeLamports: 20_000_000,
  minBuyLamports: 10_000_000,
  buySlippageBps: 500,
  maxAdds: 6,
  addMinRealSol: 1_000_000_000,
  addMaxRunupBps: 1000,
  addLamports: 20_000_000,
  addDelay: 5,
  tp1Bps: 0,
  tp1PartBps: 5000,
  tpBps: 20_000,
  // Widened 500->600: at 5% the round-trip curve fee (~2.5%) + drift to the
  // floor stopped out marginal dips before they could bounce; 6% still caps
  // downside near the floor entry while cutting fee-driven whipsaw exits.
  slBps: 600,
  trailArmBps: 4000,
  trailBps: 2500,
  maxHold: 3000,
  exitOnDevSell: true,
  maxEntriesPerBatch: 2,
  maxEntriesPerCoin: 1,
  cooldownSlots: 500,
};

interface Coin {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  vq0: bigint;
  vt0: bigint;
  devBuy: bigint;
  devSold: boolean;
  trades: number;
  buyers: Set<Pubkey>;
  lastTradeSlot: number;
  lastIsBuy: boolean;
  peakRunupBps: bigint;
  done: boolean;
  complete: boolean;
  entered: boolean;
  buysSent: number;
  lastBuySlot: number;
  entries: number;
  coolUntil: number;
}

interface Held {
  openedSlot: number;
  txPaid: bigint;
  best: bigint;
  tookTp1: boolean;
  devSoldAtOpen: boolean;
  lastSellTry: number;
}

const FEE_BPS = 125n;

/** Net SOL a sale of `tokens` against (vq, vt) would return after curve fees. */
function saleProceeds(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const gross = (tokens * vq) / (vt + tokens);
  return gross - (gross * FEE_BPS + BPS - 1n) / BPS;
}

/** Run-up of (vq, vt) over the create price (vq0, vt0), in bps. */
function runupBps(vq: bigint, vt: bigint, vq0: bigint, vt0: bigint): bigint {
  if (vt === 0n || vq0 === 0n) return 0n;
  return (vq * vt0 * BPS) / (vt * vq0) - BPS;
}

export function createStrategy(params: Params = DEFAULT_PARAMS) {
  const P = params;
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  const selling = new Set<Pubkey>();

  function readEvents(batch: Batch): void {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        coins.set(e.mint, {
          mint: e.mint,
          createSlot: e.slot,
          creator: e.creator,
          vq0: BigInt(e.virtual_quote_reserves),
          vt0: BigInt(e.virtual_token_reserves),
          devBuy: 0n,
          devSold: false,
          trades: 0,
          buyers: new Set(),
          lastTradeSlot: e.slot,
          lastIsBuy: true,
          peakRunupBps: 0n,
          done: false,
          complete: false,
          entered: false,
          buysSent: 0,
          lastBuySlot: -1e9,
          entries: 0,
          coolUntil: -1e9,
        });
      } else if (e.event === 'TradeEvent') {
        const c = coins.get(e.mint);
        if (c === undefined) continue;
        c.trades += 1;
        c.lastTradeSlot = e.slot;
        c.lastIsBuy = e.is_buy;
        const r = runupBps(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves), c.vq0, c.vt0);
        if (r > c.peakRunupBps) c.peakRunupBps = r;
        const isDev = e.user === c.creator;
        if (e.is_buy) {
          if (isDev && e.slot === c.createSlot) c.devBuy += BigInt(e.sol_amount);
          else if (!isDev) c.buyers.add(e.user);
        } else if (isDev) {
          c.devSold = true;
        }
      } else {
        const c = coins.get(e.mint);
        if (c !== undefined) {
          c.complete = true;
          c.done = true;
        }
      }
    }
  }

  function hasPending(state: BotState, mint: Pubkey, side: 'buy' | 'sell'): boolean {
    for (const p of state.pending.values()) {
      if (p.order.mint === mint && p.order.side === side) return true;
    }
    return false;
  }

  /** Split a sale so no piece's gross exceeds a quarter of the curve's real SOL. */
  function chunkedSells(mint: Pubkey, tokens: bigint, vq: bigint, vt: bigint, state: BotState, room: number): OrderInput[] {
    const out: OrderInput[] = [];
    if (tokens <= 0n || room <= 0) return out;
    const gross = (tokens * vq) / (vt + tokens);
    const curve = state.curves.get(mint);
    const rq = curve === undefined ? 0n : curve.real_quote_reserves;
    const quarter = rq / 4n;
    let n = 1n;
    if (quarter > 0n && gross > quarter) n = gross / quarter + 1n;
    if (n > BigInt(room)) n = BigInt(room);
    const piece = tokens / n;
    if (piece === 0n) return [{ side: 'sell', mint, token_amount: tokens, max_slippage_bps: 10_000 }];
    for (let i = 0n; i < n; i++) {
      out.push({ side: 'sell', mint, token_amount: i === n - 1n ? tokens - piece * (n - 1n) : piece, max_slippage_bps: 10_000 });
    }
    return out;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      readEvents(batch);
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();
      const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
      for (const m of batch.marks) {
        marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });
      }

      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          held.delete(f.mint);
          selling.delete(f.mint);
          continue;
        }
        const h = held.get(f.mint);
        if (h !== undefined && f.status !== 'rejected') h.txPaid += BigInt(f.tx_fee_lamports);
        if (f.side === 'buy' && f.status === 'filled' && h === undefined) {
          held.set(f.mint, {
            openedSlot: f.slot,
            txPaid: BigInt(f.tx_fee_lamports),
            best: 0n,
            tookTp1: false,
            devSoldAtOpen: coins.get(f.mint)?.devSold ?? false,
            lastSellTry: -1e9,
          });
        }
      }
      for (const mint of [...selling]) if (!hasPending(state, mint, 'sell')) selling.delete(mint);
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && !selling.has(mint) && !hasPending(state, mint, 'buy')) held.delete(mint);
      }

      const priceOf = (mint: Pubkey): { vq: bigint; vt: bigint } | undefined => {
        const mk = marks.get(mint);
        if (mk !== undefined) return mk;
        const cv = state.curves.get(mint);
        if (cv === undefined) return undefined;
        return { vq: cv.virtual_quote_reserves, vt: cv.virtual_token_reserves };
      };

      // Exits first.
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        if (selling.has(mint)) continue;
        const c = coins.get(mint);
        let h = held.get(mint);
        if (h === undefined) {
          h = { openedSlot: state.slot, txPaid: tx, best: 0n, tookTp1: false, devSoldAtOpen: c?.devSold ?? false, lastSellTry: -1e9 };
          held.set(mint, h);
        }
        const pr = priceOf(mint);
        if (pr === undefined) continue;
        const value = saleProceeds(pos.token_amount, pr.vq, pr.vt) - tx;
        const basis = pos.cost_lamports + h.txPaid;
        if (value > h.best) h.best = value;
        let exit = false;
        if (basis > 0n) {
          if (P.tp1Bps > 0 && !h.tookTp1 && value * BPS >= basis * (BPS + BigInt(P.tp1Bps))) {
            const part = (pos.token_amount * BigInt(P.tp1PartBps)) / BPS;
            if (part > 0n && part < pos.token_amount) {
              orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: 10_000 });
              selling.add(mint);
              h.tookTp1 = true;
              h.best = 0n;
              continue;
            }
          }
          if (value * BPS >= basis * (BPS + BigInt(P.tpBps))) exit = true;
          if (value * BPS <= basis * (BPS - BigInt(P.slBps))) exit = true;
          if (h.best * BPS >= basis * (BPS + BigInt(P.trailArmBps)) && value * BPS <= h.best * (BPS - BigInt(P.trailBps))) exit = true;
        }
        if (state.slot - h.openedSlot >= P.maxHold) exit = true;
        if (c !== undefined && P.exitOnDevSell && c.devSold && !h.devSoldAtOpen) exit = true;
        if (!exit) continue;
        if (state.slot - h.lastSellTry < 50) continue;
        h.lastSellTry = state.slot;
        orders.push(...chunkedSells(mint, pos.token_amount, pr.vq, pr.vt, state, cap - orders.length));
        selling.add(mint);
        if (c !== undefined) {
          if (c.entries < P.maxEntriesPerCoin) {
            c.entered = false;
            c.buysSent = 0;
            c.coolUntil = state.slot + P.cooldownSlots;
          } else {
            c.done = true;
          }
        }
      }

      // Entries and adds.
      let free = state.freeCashLamports();
      let open = state.committedPositionCount();
      let entries = 0;
      for (const c of coins.values()) {
        if (orders.length >= cap || entries >= P.maxEntriesPerBatch) break;
        if (c.done || c.complete) continue;
        const age = state.slot - c.createSlot;
        if (age > P.maxAge) {
          c.done = true;
          continue;
        }
        if (hasPending(state, c.mint, 'buy') || selling.has(c.mint)) continue;
        const curve = state.curves.get(c.mint);
        if (curve === undefined || curve.complete) continue;
        const rq = curve.real_quote_reserves;
        const pr = priceOf(c.mint);
        if (pr === undefined) continue;
        const runup = runupBps(pr.vq, pr.vt, c.vq0, c.vt0);
        const isAdd = c.entered && state.positions.has(c.mint);
        if (isAdd) {
          if (c.buysSent > P.maxAdds) continue;
          if (state.slot - c.lastBuySlot < P.addDelay) continue;
          if (rq < BigInt(P.addMinRealSol) || runup > BigInt(P.addMaxRunupBps)) continue;
          const maxBuy = (state.maxBuyLamports(c.mint) * 97n) / 100n;
          const amount = BigInt(P.addLamports) < maxBuy ? BigInt(P.addLamports) : maxBuy;
          if (amount < BigInt(P.minBuyLamports)) continue;
          if (free < amount + tx) continue;
          orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: P.buySlippageBps });
          free -= amount + tx;
          c.buysSent += 1;
          c.lastBuySlot = state.slot;
          continue;
        }
        if (c.entered) continue;
        if (state.slot < c.coolUntil) continue;
        if (open >= state.hello.caps.max_open_positions) break;
        if (state.slot - c.lastTradeSlot > P.maxStaleSlots) continue;
        if (P.skipDevSold && c.devSold) {
          c.done = true;
          continue;
        }
        if (c.devBuy > BigInt(P.maxDevBuy)) {
          c.done = true;
          continue;
        }
        if (c.trades < P.minTrades || c.buyers.size < P.minBuyers || c.buyers.size > P.maxBuyers) continue;
        if (rq < BigInt(P.minRealSol) || rq > BigInt(P.maxRealSol)) continue;
        if (runup > BigInt(P.maxRunupBps) || runup < -200n) continue;
        if (c.peakRunupBps < BigInt(P.minPeakBps)) continue;
        if (P.lastMustBeBuy && !c.lastIsBuy) continue;
        const maxBuy = (state.maxBuyLamports(c.mint) * 97n) / 100n;
        const amount = BigInt(P.stakeLamports) < maxBuy ? BigInt(P.stakeLamports) : maxBuy;
        if (amount < BigInt(P.minBuyLamports)) continue;
        if (free < amount + tx) continue;
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: P.buySlippageBps });
        free -= amount + tx;
        c.entered = true;
        c.buysSent = 1;
        c.lastBuySlot = state.slot;
        c.entries++;
        entries++;
        open++;
      }
      return orders;
    },
  };
}
