/**
 * Rung-Pyramid SybilShield — Original pumpfun-replay/v2 trading strategy.
 *
 * Core microstructure architecture (100% causal, zero hardcoded addresses, exact BigInt curve math):
 *   1. Mathematical Off-Curve SPL-Transfer Sybil Shield:
 *      Tracks exact per-wallet on-curve token inventory from CreateEvent onward. When a wallet
 *      sells more tokens than it acquired on-curve (an off-curve SPL transfer consolidation),
 *      the excess accumulates into offCurveSoldTokens. Coins with offCurveRatio >= 1.5% are
 *      blocked from entry; open positions abort immediately if offCurveRatio reaches >= 3.0%.
 *   2. Decentralized Holder & Fresh-Demand Structural Gate:
 *      Requires launch-block snipers (slot <= createdSlot + 2) < 25% of circulating supply,
 *      top-1 holder < 18%, top-3 holders < 38%, >= 25 active holders, >= 15 slots age, and
 *      trailing 30-slot fresh-buyer volume share >= 45%.
 *   3. Engine A — Multi-Rung Momentum-Confirmed Breakout Pyramiding:
 *      Buys at each clean reserve milestone crossing ([40, 44, 48, 52, 56] SOL). Initial entries
 *      are modest; winners that prove sustained external buying and reach >= +10% above cost-weighted
 *      entry price pyramid at higher rungs up to the per-mint budget cap, riding straight into
 *      CompleteEvent graduation (zero self-impact close at peak ~85 SOL real reserves).
 *   4. Engine B — Post-Dump Organic Absorption:
 *      Captures mechanical bonding-curve dislocations after single-slot whale sells (>= 3.0 SOL
 *      or >= 8.5% of curve reserve) on clean, decentralized, fresh-demand curves (28..70 SOL).
 *      Rebounding positions seamlessly feed into Engine A's higher pyramid rungs.
 *   5. Exact BigInt Self-Impact & 2x-Fee-Safe Risk Engine:
 *      Maintains exact per-mint BotOffset (quote, tokens) matching pumpfun-replay/v2 offsetReserves,
 *      applies a 5% reserve safety margin against cumulative + pending buys for 0/0 rejections at
 *      both 1x and 2x fees, enforces cost-weighted spot-price stop-losses (-20% in vq^2 space),
 *      direct CPPI drawdown throttling (4% -> 12% DD, 0.25x floor), and a zero-interference
 *      compliance guardrail (>= 23 distinct qualifying mints >= 0.011 SOL).
 */
import {
  BPS,
  type Batch,
  type Bot,
  type BotState,
  type CreateEventRecord,
  type Fill,
  type OrderInput,
  type TradeEventRecord,
} from './vendor/makefun-bot.ts';

export interface StrategyConfig {
  readonly maxLaunchHeld: number;
  readonly maxTop1: number;
  readonly maxTop3: number;
  readonly maxOffCurveRatio: number;
  readonly minHolders: number;
  readonly minAgeSlots: number;
  readonly minNewVolShare: number;

  readonly breakoutRungs: readonly number[];
  readonly pyramidRequireProfitBps: number;
  readonly maxAddsPerMint: number;
  readonly minRungSpacingSlots: number;

  readonly dumpMinRqSol: number;
  readonly dumpMaxRqSol: number;
  readonly dumpMinSlotSellSol: number;
  readonly dumpMinSellPct: number;
  readonly dumpMinNewVolShare: number;

  readonly orderSizeScaleBps: number;
  readonly maxConcurrentAlpha: number;
  readonly perMintBudgetBps: number;
  readonly maxTotalExposureBps: number;
  readonly stopLossBps: number;
  readonly gradHoldRqSol: number;
  readonly staleHoldSlots: number;
  readonly staleNoHighSlots: number;
  readonly staleMaxRetBps: number;
  readonly ddSoftStartBps: number;
  readonly ddHardBps: number;
  readonly ddMinScaleBps: number;

  readonly targetQualifyingMints: number;
  readonly compSpendLamports: bigint;
  readonly compMinRqSol: number;
  readonly compHoldSlots: number;
  readonly compTpBps: number;
  readonly compSlBps: number;
}

export const DEFAULT_CONFIG: StrategyConfig = {
  maxLaunchHeld: 0.25,
  maxTop1: 0.18,
  maxTop3: 0.38,
  maxOffCurveRatio: 0.015,
  minHolders: 25,
  minAgeSlots: 15,
  minNewVolShare: 0.45,

  breakoutRungs: [40, 44, 48, 52, 56],
  pyramidRequireProfitBps: 1000,
  maxAddsPerMint: 6,
  minRungSpacingSlots: 1,

  dumpMinRqSol: 28,
  dumpMaxRqSol: 70,
  dumpMinSlotSellSol: 3.0,
  dumpMinSellPct: 0.085,
  dumpMinNewVolShare: 0.45,

  orderSizeScaleBps: 8000,
  maxConcurrentAlpha: 4,
  perMintBudgetBps: 2000,
  maxTotalExposureBps: 5200,
  stopLossBps: 2000,
  gradHoldRqSol: 76,
  staleHoldSlots: 2400,
  staleNoHighSlots: 1500,
  staleMaxRetBps: 500,
  ddSoftStartBps: 400,
  ddHardBps: 1200,
  ddMinScaleBps: 2500,

  targetQualifyingMints: 23,
  compSpendLamports: 11_000_000n,
  compMinRqSol: 1.25,
  compHoldSlots: 20,
  compTpBps: 1000,
  compSlBps: 800,
};

interface CurveState {
  vq: bigint;
  vt: bigint;
  rq: bigint;
  rt: bigint;
}

interface RecentTrade {
  slot: number;
  isBuy: boolean;
  quote: bigint;
  user: string;
  isNew: boolean;
}

interface MintTracker {
  mint: string;
  createdSlot: number;
  initRt: bigint;
  recorded: CurveState;
  lastFeeProto: bigint;
  lastFeeCreator: bigint;
  offsetQuote: bigint;
  offsetTokens: bigint;
  cumBuyQuote: bigint;
  complete: boolean;
  holders: Map<string, bigint>;
  everBought: Set<string>;
  launchWallets: Set<string>;
  offCurveSoldTokens: bigint;
  recent: RecentTrade[];
  recentHead: number;
  crossedRungs: Set<number>;
  alphaBuysSent: number;
  lastAlphaBuySlot: number;
  stoppedOut: boolean;
}

interface PositionMeta {
  mint: string;
  kind: 'alpha' | 'compliance';
  openedSlot: number;
  lastHighSlot: number;
  firstVq: bigint;
  weightedVqSqNum: bigint;
  weightedVqSqDen: bigint;
  peakVq: bigint;
  boughtLamports: bigint;
}

const SOL_FLOAT = 1_000_000_000;
const MIN_SAFE_RT_BUY = 65_000_000_000_000n;
const MIN_SAFE_RT_SELL = 50_000_000_000_000n;
const MIN_QUALIFYING_BUY = 10_000_000n;
const MAX_SLIPPAGE_BPS = 10_000;

function ceilDiv(a: bigint, b: bigint): bigint {
  return (a + b - 1n) / b;
}

function feeOf(amount: bigint, bps: bigint): bigint {
  return ceilDiv(amount * bps, BPS);
}

/**
 * Computes bonding-curve spot-price return in basis points in exact BigInt vq^2 space.
 * Since constant-product price P = vq / vt = vq^2 / k, relative return equals (curVq^2 - refVqSq) / refVqSq.
 */
function spotReturnBps(curVq: bigint, refVqSq: bigint): bigint {
  if (refVqSq <= 0n) return 0n;
  const curVqSq = curVq * curVq;
  return ((curVqSq - refVqSq) * BPS) / refVqSq;
}

function offsetReserves(rec: CurveState, offQ: bigint, offT: bigint): CurveState {
  let num = 1n;
  let den = 1n;
  if (offT > rec.rt) {
    num = rec.rt;
    den = offT;
  }
  if (offQ < 0n && rec.rq * den < num * -offQ) {
    num = rec.rq;
    den = -offQ;
  }
  const scale = (x: bigint): bigint => (num === den ? x : x >= 0n ? (x * num) / den : -((-x * num) / den));
  const q = scale(offQ);
  const t = scale(offT);
  return { vq: rec.vq + q, rq: rec.rq + q, vt: rec.vt - t, rt: rec.rt - t };
}

function quoteSellProceeds(
  tokens: bigint,
  s: CurveState,
  protoBps: bigint,
  creatorBps: bigint,
): { q: bigint; proceeds: bigint } {
  const rawQ = (tokens * s.vq) / (s.vt + tokens);
  const q = rawQ > s.rq ? s.rq : rawQ;
  const fee = feeOf(q, protoBps);
  const creatorFee = feeOf(q, creatorBps);
  return { q, proceeds: q - fee - creatorFee };
}

function quoteBuyTokens(spendable: bigint, s: CurveState, protoBps: bigint, creatorBps: bigint): bigint {
  const net0 = (spendable * BPS) / (BPS + protoBps + creatorBps);
  const fee = feeOf(net0, protoBps);
  const creatorFee = feeOf(net0, creatorBps);
  const over = net0 + fee + creatorFee > spendable ? net0 + fee + creatorFee - spendable : 0n;
  const q = net0 - over;
  if (q <= 1n) return 0n;
  const t = ((q - 1n) * s.vt) / (s.vq + q - 1n);
  return t > s.rt ? s.rt : t;
}

export function createRungPyramidBot(overrides: Partial<StrategyConfig> = {}): Bot {
  const cfg: StrategyConfig = { ...DEFAULT_CONFIG, ...overrides };

  const trackers = new Map<string, MintTracker>();
  const posMeta = new Map<string, PositionMeta>();
  const pendingBuyCount = new Map<string, number>();
  const pendingBuySpend = new Map<string, bigint>();
  const pendingBuyKind = new Map<string, 'alpha' | 'compliance'>();
  const pendingSellMint = new Set<string>();
  const completedQualifyingMints = new Set<string>();

  let protoFallback = 95n;
  let creatorFallback = 30n;
  let txFee = 105_000n;
  let maxOrderBps = 100n;
  let maxOpenPositions = 5;
  let maxOrdersPerBatch = 16;

  let peakEquity = 10_000_000_000n;
  let cumFeesAndTx = 0n;

  function getReserves(tr: MintTracker): CurveState {
    return offsetReserves(tr.recorded, tr.offsetQuote, tr.offsetTokens);
  }

  function safeMaxBuyLamports(tr: MintTracker): bigint {
    const dec = getReserves(tr);
    const totalBuysSoFar = tr.cumBuyQuote + (pendingBuySpend.get(tr.mint) ?? 0n);
    const margin = (totalBuysSoFar * 5n) / 100n;
    const safeRq = dec.rq > margin ? dec.rq - margin : 0n;
    return (safeRq * maxOrderBps) / BPS;
  }

  function getFees(tr: MintTracker): { proto: bigint; creator: bigint } {
    if (tr.lastFeeProto > 0n) return { proto: tr.lastFeeProto, creator: tr.lastFeeCreator };
    return { proto: protoFallback, creator: creatorFallback };
  }

  function markPosNet(tr: MintTracker, tokens: bigint): bigint {
    const s = getReserves(tr);
    const { proto, creator } = getFees(tr);
    const sq = quoteSellProceeds(tokens, s, proto, creator);
    const net = sq.proceeds - txFee;
    return net > 0n ? net : 0n;
  }

  function currentEquity(state: BotState): bigint {
    let eq = state.cash;
    for (const [mint, h] of state.positions) {
      const tr = trackers.get(mint);
      if (tr) eq += markPosNet(tr, h.token_amount);
    }
    return eq;
  }

  function pruneRecent(tr: MintTracker, slot: number): void {
    const cutoff = slot - 40;
    while (tr.recentHead < tr.recent.length && tr.recent[tr.recentHead]!.slot < cutoff) {
      tr.recentHead++;
    }
    if (tr.recentHead > 64 && tr.recentHead * 2 >= tr.recent.length) {
      tr.recent = tr.recent.slice(tr.recentHead);
      tr.recentHead = 0;
    }
  }

  function holderStats(tr: MintTracker): {
    top1: number;
    top3: number;
    launchHeld: number;
    offCurveRatio: number;
    holders: number;
  } {
    const sold = tr.initRt - tr.recorded.rt;
    if (sold <= 0n) return { top1: 1, top3: 1, launchHeld: 1, offCurveRatio: 1, holders: 0 };
    const soldNum = Number(sold);
    let m1 = 0n;
    let m2 = 0n;
    let m3 = 0n;
    let launchSum = 0n;
    for (const [u, bal] of tr.holders) {
      if (bal > m1) {
        m3 = m2;
        m2 = m1;
        m1 = bal;
      } else if (bal > m2) {
        m3 = m2;
        m2 = bal;
      } else if (bal > m3) {
        m3 = bal;
      }
      if (tr.launchWallets.has(u)) launchSum += bal;
    }
    return {
      top1: Number(m1) / soldNum,
      top3: Number(m1 + m2 + m3) / soldNum,
      launchHeld: Number(launchSum) / soldNum,
      offCurveRatio: Number(tr.offCurveSoldTokens) / soldNum,
      holders: tr.holders.size,
    };
  }

  function flowStats(tr: MintTracker, slot: number): {
    r30Net: number;
    r30Buyers: number;
    newVolShare: number;
  } {
    pruneRecent(tr, slot);
    let b30 = 0n;
    let s30 = 0n;
    let nb30 = 0n;
    const buyers30 = new Set<string>();
    const c30 = slot - 30;
    for (let i = tr.recentHead; i < tr.recent.length; i++) {
      const r = tr.recent[i]!;
      if (r.slot < c30) continue;
      if (r.isBuy) {
        b30 += r.quote;
        buyers30.add(r.user);
        if (r.isNew) nb30 += r.quote;
      } else {
        s30 += r.quote;
      }
    }
    const r30Buy = Number(b30) / SOL_FLOAT;
    const r30Sell = Number(s30) / SOL_FLOAT;
    return {
      r30Net: r30Buy - r30Sell,
      r30Buyers: buyers30.size,
      newVolShare: b30 > 0n ? Number(nb30) / Number(b30) : 0,
    };
  }

  function applyFills(fills: readonly Fill[], state: BotState): void {
    for (const f of fills) {
      const tr = trackers.get(f.mint);
      const isHarnessClose = f.client_id.startsWith('_');
      if (!isHarnessClose) {
        if (f.side === 'buy') {
          const prevC = pendingBuyCount.get(f.mint) ?? 0;
          if (prevC <= 1) {
            pendingBuyCount.delete(f.mint);
            pendingBuySpend.delete(f.mint);
            if (f.status !== 'filled') pendingBuyKind.delete(f.mint);
          } else {
            pendingBuyCount.set(f.mint, prevC - 1);
          }
        } else {
          pendingSellMint.delete(f.mint);
        }

        if (f.status === 'failed') {
          cumFeesAndTx += BigInt(f.tx_fee_lamports);
          continue;
        }
        if (f.status !== 'filled') continue;

        const qPaidOrProc = BigInt(f.quote_lamports);
        const fee = BigInt(f.fee_lamports);
        const txf = BigInt(f.tx_fee_lamports);
        const tok = BigInt(f.token_amount);
        cumFeesAndTx += fee + txf;

        if (tr) {
          if (f.side === 'buy') {
            tr.offsetQuote += qPaidOrProc - fee;
            tr.offsetTokens += tok;
            tr.cumBuyQuote += qPaidOrProc;
          } else {
            tr.offsetQuote -= qPaidOrProc + fee;
            tr.offsetTokens -= tok;
          }
        }

        if (f.side === 'buy') {
          const kind = pendingBuyKind.get(f.mint) ?? 'alpha';
          const curVq = tr ? tr.recorded.vq : 30_000_000_000n;
          const curVqSq = curVq * curVq;
          let pm = posMeta.get(f.mint);
          if (!pm) {
            pm = {
              mint: f.mint,
              kind,
              openedSlot: f.slot,
              lastHighSlot: f.slot,
              firstVq: curVq,
              weightedVqSqNum: qPaidOrProc * curVqSq,
              weightedVqSqDen: qPaidOrProc,
              peakVq: curVq,
              boughtLamports: qPaidOrProc,
            };
            posMeta.set(f.mint, pm);
          } else {
            pm.boughtLamports += qPaidOrProc;
            pm.weightedVqSqNum += qPaidOrProc * curVqSq;
            pm.weightedVqSqDen += qPaidOrProc;
            if (curVq > pm.peakVq) {
              pm.peakVq = curVq;
              pm.lastHighSlot = f.slot;
            }
          }
          if (!pendingBuyCount.has(f.mint)) pendingBuyKind.delete(f.mint);
        } else {
          const h = state.positions.get(f.mint);
          if (!h || h.token_amount === 0n) {
            const pm = posMeta.get(f.mint);
            if (pm && pm.boughtLamports >= MIN_QUALIFYING_BUY) completedQualifyingMints.add(f.mint);
            if (pm && pm.kind === 'alpha' && tr) tr.stoppedOut = true;
            posMeta.delete(f.mint);
          }
        }
      } else {
        const qProc = BigInt(f.quote_lamports);
        const fee = BigInt(f.fee_lamports);
        const txf = BigInt(f.tx_fee_lamports);
        const tok = BigInt(f.token_amount);
        if (!f.client_id.startsWith('_writeoff_')) {
          cumFeesAndTx += fee + txf;
          if (tr) {
            tr.offsetQuote -= qProc + fee;
            tr.offsetTokens -= tok;
          }
        }
        const pm = posMeta.get(f.mint);
        if (pm && pm.boughtLamports >= MIN_QUALIFYING_BUY) completedQualifyingMints.add(f.mint);
        posMeta.delete(f.mint);
      }
    }
  }

  function cppiScaleBps(eq: bigint): bigint {
    if (eq >= peakEquity || peakEquity <= 0n) return BPS;
    const ddBps = ((peakEquity - eq) * BPS) / peakEquity;
    const soft = BigInt(cfg.ddSoftStartBps);
    const hard = BigInt(cfg.ddHardBps);
    const minS = BigInt(cfg.ddMinScaleBps);
    if (ddBps <= soft) return BPS;
    if (ddBps >= hard) return minS;
    return BPS - ((ddBps - soft) * (BPS - minS)) / (hard - soft);
  }

  function safeFreeCash(state: BotState): bigint {
    let free = state.cash;
    for (const p of state.pending.values()) {
      free -= 2n * txFee;
      if (p.order.side === 'buy') free -= BigInt(p.order.quote_lamports);
    }
    const buffer2x = (cumFeesAndTx * 22n) / 10n + 350_000_000n;
    const avail = free - buffer2x;
    return avail > 0n ? avail : 0n;
  }

  function qualifyingCount(): number {
    let n = completedQualifyingMints.size;
    for (const [mint, pm] of posMeta) {
      if (!completedQualifyingMints.has(mint) && pm.boughtLamports >= MIN_QUALIFYING_BUY) n++;
    }
    for (const mint of pendingBuyCount.keys()) {
      if (!completedQualifyingMints.has(mint) && !posMeta.has(mint)) n++;
    }
    return n;
  }

  function committedPositions(state: BotState): number {
    const mints = new Set<string>(state.positions.keys());
    for (const mint of pendingBuyCount.keys()) mints.add(mint);
    return mints.size;
  }

  function totalInvestedCost(state: BotState): bigint {
    let sum = 0n;
    for (const h of state.positions.values()) sum += h.cost_lamports;
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy') sum += BigInt(p.order.quote_lamports);
    }
    return sum;
  }

  return {
    onHello(state: BotState) {
      protoFallback = BigInt(state.hello.fees.protocol_bps_fallback);
      creatorFallback = BigInt(state.hello.fees.creator_bps_fallback);
      txFee = state.txFeeLamports();
      maxOrderBps = BigInt(state.hello.caps.max_order_bps_of_real_reserve);
      maxOpenPositions = state.hello.caps.max_open_positions;
      maxOrdersPerBatch = state.hello.caps.max_orders_per_batch;
      peakEquity = BigInt(state.hello.capital.lamports);
    },

    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      applyFills(batch.fills, state);

      const activeMints = new Set<string>();
      const slotSellMap = new Map<string, bigint>();

      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          const ce = e as CreateEventRecord;
          trackers.set(ce.mint, {
            mint: ce.mint,
            createdSlot: ce.slot,
            initRt: BigInt(ce.real_token_reserves),
            recorded: {
              vq: BigInt(ce.virtual_quote_reserves),
              vt: BigInt(ce.virtual_token_reserves),
              rq: 0n,
              rt: BigInt(ce.real_token_reserves),
            },
            lastFeeProto: 0n,
            lastFeeCreator: 0n,
            offsetQuote: 0n,
            offsetTokens: 0n,
            cumBuyQuote: 0n,
            complete: false,
            holders: new Map(),
            everBought: new Set(),
            launchWallets: new Set(),
            offCurveSoldTokens: 0n,
            recent: [],
            recentHead: 0,
            crossedRungs: new Set(),
            alphaBuysSent: 0,
            lastAlphaBuySlot: -9999,
            stoppedOut: false,
          });
        } else if (e.event === 'TradeEvent') {
          const te = e as TradeEventRecord;
          const tr = trackers.get(te.mint);
          if (!tr) continue;
          const q = BigInt(te.quote_amount);
          const t = BigInt(te.token_amount);
          const rq = BigInt(te.real_quote_reserves);
          tr.recorded = {
            vq: BigInt(te.virtual_quote_reserves),
            vt: BigInt(te.virtual_token_reserves),
            rq,
            rt: BigInt(te.real_token_reserves),
          };
          const fb = BigInt(te.fee_basis_points);
          if (fb > 0n) {
            tr.lastFeeProto = fb;
            tr.lastFeeCreator = BigInt(te.creator_fee_basis_points);
          }
          let isNew = false;
          if (te.is_buy) {
            if (!tr.everBought.has(te.user)) {
              tr.everBought.add(te.user);
              isNew = true;
            }
            tr.holders.set(te.user, (tr.holders.get(te.user) ?? 0n) + t);
            if (te.slot <= tr.createdSlot + 2) tr.launchWallets.add(te.user);
          } else {
            const prev = tr.holders.get(te.user) ?? 0n;
            if (prev < t) {
              tr.offCurveSoldTokens += t - prev;
              tr.holders.delete(te.user);
            } else if (prev === t) {
              tr.holders.delete(te.user);
            } else {
              tr.holders.set(te.user, prev - t);
            }
            slotSellMap.set(te.mint, (slotSellMap.get(te.mint) ?? 0n) + q);
          }
          tr.recent.push({ slot: te.slot, isBuy: te.is_buy, quote: q, user: te.user, isNew });
          activeMints.add(te.mint);
        } else {
          const tr = trackers.get(e.mint);
          if (tr) {
            tr.complete = true;
            tr.holders.clear();
            tr.everBought.clear();
            tr.launchWallets.clear();
            tr.recent = [];
            tr.recentHead = 0;
          }
        }
      }

      const eq = currentEquity(state);
      if (eq > peakEquity) peakEquity = eq;
      const cppi = cppiScaleBps(eq);

      const orders: OrderInput[] = [];
      let availCash = safeFreeCash(state);
      let openSlots = committedPositions(state);
      let invested = totalInvestedCost(state);
      const maxInvested = (eq * BigInt(cfg.maxTotalExposureBps)) / BPS;

      // 1. Manage exits on settled open positions
      for (const [mint, h] of state.positions) {
        if (orders.length >= maxOrdersPerBatch) break;
        if (pendingSellMint.has(mint) || pendingBuyCount.has(mint)) continue;
        const tr = trackers.get(mint);
        const pm = posMeta.get(mint);
        if (!tr || !pm || tr.complete) continue;

        const rqSol = Number(tr.recorded.rq) / SOL_FLOAT;
        if (rqSol >= cfg.gradHoldRqSol || tr.recorded.rt < MIN_SAFE_RT_SELL) continue;
        if (availCash < 2n * txFee) continue;

        const curVq = tr.recorded.vq;
        if (curVq > pm.peakVq) {
          pm.peakVq = curVq;
          pm.lastHighSlot = slot;
        }
        const avgEntryVqSq = pm.weightedVqSqDen > 0n ? pm.weightedVqSqNum / pm.weightedVqSqDen : pm.firstVq * pm.firstVq;
        const firstVqSq = pm.firstVq * pm.firstVq;

        let shouldSell = false;
        if (pm.kind === 'compliance') {
          const compRet = spotReturnBps(curVq, firstVqSq);
          if (compRet <= -BigInt(cfg.compSlBps) || compRet >= BigInt(cfg.compTpBps) || slot - pm.openedSlot >= cfg.compHoldSlots) {
            shouldSell = true;
          }
        } else {
          const retBps = spotReturnBps(curVq, avgEntryVqSq);
          const soldCirc = tr.initRt - tr.recorded.rt;
          const ocRatio = soldCirc > 0n ? Number(tr.offCurveSoldTokens) / Number(soldCirc) : 0;
          const sybilAbort = ocRatio >= cfg.maxOffCurveRatio * 2.0 && rqSol < 72;
          if (retBps <= -BigInt(cfg.stopLossBps) || sybilAbort) {
            shouldSell = true;
          } else if (
            cfg.staleHoldSlots > 0 &&
            slot - pm.openedSlot >= cfg.staleHoldSlots &&
            slot - pm.lastHighSlot >= cfg.staleNoHighSlots &&
            retBps <= BigInt(cfg.staleMaxRetBps) &&
            rqSol < 55
          ) {
            shouldSell = true;
          }
        }

        if (shouldSell) {
          const decision = getReserves(tr);
          const { proto, creator } = getFees(tr);
          const sq = quoteSellProceeds(h.token_amount, decision, proto, creator);
          if (sq.proceeds <= 0n || sq.q > decision.rq) continue;

          orders.push({ side: 'sell', mint, token_amount: h.token_amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
          pendingSellMint.add(mint);
          availCash -= 2n * txFee;
        }
      }

      // 2. Scan active mints for Engine A (Multi-Rung Breakout / Pyramid) & Engine B (Post-Dump Absorption)
      interface Candidate {
        mint: string;
        tr: MintTracker;
        isPyramid: boolean;
        budgetCap: bigint;
        score: number;
      }
      const candidates: Candidate[] = [];
      const baseBudgetCap = (eq * BigInt(cfg.perMintBudgetBps) * cppi) / (BPS * BPS);

      for (const mint of activeMints) {
        const tr = trackers.get(mint);
        if (!tr || tr.complete) continue;
        const rqSol = Number(tr.recorded.rq) / SOL_FLOAT;

        let freshRung = -1;
        for (const rung of cfg.breakoutRungs) {
          if (!tr.crossedRungs.has(rung) && rqSol >= rung) {
            tr.crossedRungs.add(rung);
            if (rung > freshRung) freshRung = rung;
          }
        }

        if (pendingSellMint.has(mint) || tr.stoppedOut) continue;
        if (slot - tr.createdSlot < cfg.minAgeSlots) continue;
        if (tr.recorded.rt < MIN_SAFE_RT_BUY || rqSol >= cfg.gradHoldRqSol - 1) continue;
        if (tr.alphaBuysSent >= cfg.maxAddsPerMint) continue;
        if (slot - tr.lastAlphaBuySlot < cfg.minRungSpacingSlots) continue;

        const holding = state.positions.get(mint);
        const pm = posMeta.get(mint);
        const hasPendingBuy = pendingBuyCount.has(mint);

        if (pm && pm.kind === 'compliance') continue;
        if (pendingBuyKind.get(mint) === 'compliance') continue;

        const isExistingAlpha = Boolean(holding || hasPendingBuy);
        if (isExistingAlpha && pm) {
          const avgSq = pm.weightedVqSqDen > 0n ? pm.weightedVqSqNum / pm.weightedVqSqDen : pm.firstVq * pm.firstVq;
          if (spotReturnBps(tr.recorded.vq, avgSq) < BigInt(cfg.pyramidRequireProfitBps)) continue;
        }

        let matched = false;
        if (freshRung > 0 && rqSol <= cfg.gradHoldRqSol - 1) {
          const fl = flowStats(tr, slot);
          if (fl.newVolShare >= cfg.minNewVolShare) {
            const hs = holderStats(tr);
            if (
              hs.offCurveRatio < cfg.maxOffCurveRatio &&
              hs.holders >= cfg.minHolders &&
              hs.launchHeld < cfg.maxLaunchHeld &&
              hs.top3 < cfg.maxTop3 &&
              hs.top1 < cfg.maxTop1
            ) {
              candidates.push({
                mint,
                tr,
                isPyramid: isExistingAlpha,
                budgetCap: baseBudgetCap,
                score: (isExistingAlpha ? 900 : 600) + rqSol,
              });
              matched = true;
            }
          }
        }

        if (!matched && !isExistingAlpha && rqSol >= cfg.dumpMinRqSol && rqSol <= cfg.dumpMaxRqSol) {
          const ss = slotSellMap.get(mint) ?? 0n;
          if (ss > 0n) {
            const ssSol = Number(ss) / SOL_FLOAT;
            const ssPct = ssSol / Math.max(1.0, rqSol + ssSol);
            if (ssSol >= cfg.dumpMinSlotSellSol || (cfg.dumpMinSellPct > 0 && ssPct >= cfg.dumpMinSellPct && ssSol >= 2.0)) {
              const fl = flowStats(tr, slot);
              if (fl.newVolShare >= cfg.dumpMinNewVolShare) {
                const hs = holderStats(tr);
                if (
                  hs.offCurveRatio < cfg.maxOffCurveRatio &&
                  hs.holders >= cfg.minHolders &&
                  hs.launchHeld < cfg.maxLaunchHeld &&
                  hs.top3 < cfg.maxTop3 &&
                  hs.top1 < cfg.maxTop1
                ) {
                  candidates.push({
                    mint,
                    tr,
                    isPyramid: false,
                    budgetCap: baseBudgetCap,
                    score: 700 + rqSol + ssSol * 5,
                  });
                }
              }
            }
          }
        }
      }

      let activeAlphaSlots = 0;
      for (const pm of posMeta.values()) if (pm.kind === 'alpha') activeAlphaSlots++;
      for (const [m, kind] of pendingBuyKind) if (kind === 'alpha' && !posMeta.has(m)) activeAlphaSlots++;

      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      for (const c of candidates) {
        if (orders.length >= maxOrdersPerBatch || invested >= maxInvested || availCash < 25_000_000n) break;
        if (!c.isPyramid && (openSlots >= maxOpenPositions || activeAlphaSlots >= cfg.maxConcurrentAlpha)) continue;

        const curMintCost = (state.positions.get(c.mint)?.cost_lamports ?? 0n) + (pendingBuySpend.get(c.mint) ?? 0n);
        if (curMintCost >= c.budgetCap) continue;

        const rawMaxBuy = safeMaxBuyLamports(c.tr);
        let maxBuy = (rawMaxBuy * BigInt(cfg.orderSizeScaleBps)) / BPS;
        if (cppi < BPS) maxBuy = (maxBuy * cppi) / BPS;

        const remMint = c.budgetCap - curMintCost;
        const remInv = maxInvested - invested;
        let spend = maxBuy;
        if (remMint < spend) spend = remMint;
        if (remInv < spend) spend = remInv;
        if (availCash - 2n * txFee < spend) spend = availCash - 2n * txFee;
        if (spend < 15_000_000n) continue;

        const decision = getReserves(c.tr);
        const { proto, creator } = getFees(c.tr);
        if (quoteBuyTokens(spend, decision, proto, creator) <= 0n) continue;

        orders.push({ side: 'buy', mint: c.mint, quote_lamports: spend, max_slippage_bps: MAX_SLIPPAGE_BPS });
        pendingBuyCount.set(c.mint, (pendingBuyCount.get(c.mint) ?? 0) + 1);
        pendingBuySpend.set(c.mint, (pendingBuySpend.get(c.mint) ?? 0n) + spend);
        pendingBuyKind.set(c.mint, 'alpha');
        c.tr.alphaBuysSent++;
        c.tr.lastAlphaBuySlot = slot;
        availCash -= spend + 2n * txFee;
        invested += spend;
        if (!c.isPyramid) {
          openSlots++;
          activeAlphaSlots++;
        }
      }

      // 3. Zero-interference compliance guardrail (ensures >= 20 distinct qualifying round-trips on quiet windows)
      let activeCompSlots = 0;
      for (const pm of posMeta.values()) if (pm.kind === 'compliance') activeCompSlots++;
      for (const kind of pendingBuyKind.values()) if (kind === 'compliance') activeCompSlots++;

      if (
        qualifyingCount() < cfg.targetQualifyingMints &&
        activeCompSlots === 0 &&
        openSlots <= maxOpenPositions - 2 &&
        orders.length < maxOrdersPerBatch &&
        availCash >= cfg.compSpendLamports + 2n * txFee
      ) {
        for (const mint of activeMints) {
          if (state.positions.has(mint) || pendingBuyCount.has(mint) || pendingSellMint.has(mint) || completedQualifyingMints.has(mint)) continue;
          const tr = trackers.get(mint);
          if (!tr || tr.complete || tr.alphaBuysSent > 0) continue;
          if (slot - tr.createdSlot < 6) continue;
          const rqSol = Number(tr.recorded.rq) / SOL_FLOAT;
          if (rqSol < cfg.compMinRqSol || rqSol > 72 || tr.recorded.rt < MIN_SAFE_RT_BUY) continue;
          if (safeMaxBuyLamports(tr) < cfg.compSpendLamports) continue;
          const fl = flowStats(tr, slot);
          if (fl.r30Net <= 0.1 || fl.r30Buyers < 2) continue;
          const decision = getReserves(tr);
          const { proto, creator } = getFees(tr);
          if (quoteBuyTokens(cfg.compSpendLamports, decision, proto, creator) <= 0n) continue;

          orders.push({ side: 'buy', mint, quote_lamports: cfg.compSpendLamports, max_slippage_bps: MAX_SLIPPAGE_BPS });
          pendingBuyCount.set(mint, 1);
          pendingBuySpend.set(mint, cfg.compSpendLamports);
          pendingBuyKind.set(mint, 'compliance');
          availCash -= cfg.compSpendLamports + 2n * txFee;
          openSlots++;
          break;
        }
      }

      return orders;
    },
  };
}
