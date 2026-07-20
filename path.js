/**
 * path.js — Multi-asset swap path engine
 *
 * Computes 2-leg routes between IOB.XRP, IOB.XLM, and BTWTY.BTC
 * via their shared BTS liquidity pools.
 *
 * Pool topology (as of chain state):
 *   Pool A  1.19.133  BTS (1.3.0) / IOB.XRP  (1.3.5537)
 *   Pool B  1.19.399  BTS (1.3.0) / IOB.XLM  (1.3.6444)
 *   Pool C  1.19.539  BTS (1.3.0) / BTWTY.BTC (1.3.6637)
 *
 * Asset precisions:
 *   BTS        1.3.0     precision 5  (satoshi = 0.00001 BTS)
 *   IOB.XRP    1.3.5537  precision 4
 *   IOB.XLM    1.3.6444  precision 4
 *   BTWTY.BTC  1.3.6637  precision 8
 */

import { getObjects } from "./rpc.js";

// ── Hardcoded asset & pool constants ────────────────────────────────────────

export const ASSETS = {
  BTS:       { id: "1.3.0",    symbol: "BTS",       precision: 5, icon: "bts" },
  IOB_XRP:   { id: "1.3.5537", symbol: "IOB.XRP",   precision: 4, icon: "xrp" },
  IOB_XLM:   { id: "1.3.6444", symbol: "IOB.XLM",   precision: 4, icon: "xlm" },
  BTWTY_BTC: { id: "1.3.6637", symbol: "BTWTY.BTC", precision: 8, icon: "btc" },
};

/**
 * Map each tradeable token to its BTS liquidity pool.
 * BTS is always asset_a in all three pools.
 */
export const POOL_MAP = {
  xrp: { poolId: "1.19.133", asset: ASSETS.IOB_XRP },
  xlm: { poolId: "1.19.399", asset: ASSETS.IOB_XLM },
  btc: { poolId: "1.19.539", asset: ASSETS.BTWTY_BTC },
};

/** All pool definitions (for fetching state) */
const ALL_POOLS = Object.values(POOL_MAP).map(p => ({
  poolId: p.poolId,
  assetA: ASSETS.BTS,
  assetB: p.asset,
}));

/**
 * Get the 2-leg path for a given swap direction.
 * Every path goes: sell from-asset → BTS → buy to-asset.
 *
 * @param {string} from — 'xrp', 'xlm', or 'btc'
 * @param {string} to   — 'xrp', 'xlm', or 'btc'
 * @returns {Array} — two leg definitions
 */
export function getPath(from = "xrp", to = "xlm") {
  const fromPool = POOL_MAP[from];
  const toPool   = POOL_MAP[to];
  if (!fromPool || !toPool || from === to) {
    throw new Error(`Invalid path: ${from} → ${to}`);
  }
  return [
    {
      poolId:    fromPool.poolId,
      assetA:    ASSETS.BTS,
      assetB:    fromPool.asset,
      sell:      "B",         // sell the from-asset (B) → receive BTS (A)
      sellAsset: fromPool.asset,
      buyAsset:  ASSETS.BTS,
    },
    {
      poolId:    toPool.poolId,
      assetA:    ASSETS.BTS,
      assetB:    toPool.asset,
      sell:      "A",         // sell BTS (A) → receive the to-asset (B)
      sellAsset: ASSETS.BTS,
      buyAsset:  toPool.asset,
    },
  ];
}

// ── AMM formula ──────────────────────────────────────────────────────────────

/**
 * Constant-product AMM output (no fee applied here; fee is handled separately).
 *
 * dy = (y * dx) / (x + dx)
 *
 * @param {number} dx      — amount being sold (in human units)
 * @param {number} x       — reserve of the asset being sold
 * @param {number} y       — reserve of the asset being bought
 * @returns {number}       — amount received
 */
function cpOutput(dx, x, y) {
  return (y * dx) / (x + dx);
}

// ── Live pool state ──────────────────────────────────────────────────────────

/**
 * Fetch live balances and fee for all three pools from the chain.
 *
 * @returns {Promise<Array<{
 *   poolId: string,
 *   balA: number,   // human-readable balance of BTS
 *   balB: number,   // human-readable balance of the paired asset
 *   takerFeeBps: number,
 * }>>}
 */
export async function fetchPoolState() {
  const ids = ALL_POOLS.map(p => p.poolId);
  const raw = await getObjects(ids);

  return ALL_POOLS.map(pool => {
    const obj = raw[pool.poolId];
    if (!obj) throw new Error(`Pool ${pool.poolId} not found on chain`);

    const balA = parseInt(obj.balance_a, 10) / Math.pow(10, pool.assetA.precision);
    const balB = parseInt(obj.balance_b, 10) / Math.pow(10, pool.assetB.precision);
    const takerFeeBps = parseInt(obj.taker_fee_percent, 10);

    return { poolId: pool.poolId, balA, balB, takerFeeBps };
  });
}

// ── Path computation ─────────────────────────────────────────────────────────

/**
 * Compute the full route for a given input amount.
 *
 * @param {number} inputAmount       — amount of asset to sell (human units)
 * @param {Array}  poolStates        — result of fetchPoolState()
 * @param {number} [slippagePct=0.5] — acceptable slippage %
 * @param {string} [from='xrp']     — sell asset key
 * @param {string} [to='xlm']       — buy asset key
 */
export function computePath(inputAmount, poolStates, slippagePct = 0.5, from = "xrp", to = "xlm") {
  const slippageFactor = 1 - slippagePct / 100;
  const path = getPath(from, to);
  let currentAmount = inputAmount;
  const legs = [];

  for (let i = 0; i < path.length; i++) {
    const leg   = path[i];
    // Find state for this poolId
    const state = poolStates.find(s => s.poolId === leg.poolId);

    const isSellA  = leg.sell === "A";
    const reserveIn  = isSellA ? state.balA : state.balB;
    const reserveOut = isSellA ? state.balB : state.balA;

    // Fee deducted from input before AMM
    const feeMultiplier = 1 - state.takerFeeBps / 10_000;
    const effectiveIn   = currentAmount * feeMultiplier;
    const amountOut     = cpOutput(effectiveIn, reserveIn, reserveOut);
    const minToReceive  = amountOut * slippageFactor;

    // Price impact: how much the trade moves the pool price (%)
    const priceImpactPct = (currentAmount / (reserveIn + currentAmount)) * 100;

    legs.push({
      poolId:         leg.poolId,
      sellSymbol:     leg.sellAsset.symbol,
      buySymbol:      leg.buyAsset.symbol,
      amountIn:       currentAmount,
      amountOut,
      minToReceive,
      takerFeeBps:    state.takerFeeBps,
      reserveIn,
      reserveOut,
      priceImpactPct,
    });

    currentAmount = amountOut;
  }

  const outputAmount = legs[1].amountOut;
  const midBts       = legs[0].amountOut;
  const rate         = outputAmount / inputAmount;

  return { inputAmount, midBts, outputAmount, rate, legs, from, to };
}

// ── Transaction builder ──────────────────────────────────────────────────────

/**
 * Build a rawbeeteos:// deep-link for the 2-operation swap.
 * Operation type 63 = liquidity_pool_exchange
 */
export function buildDeepLink(accountId, pathResult) {
  const { legs, from, to } = pathResult;
  const path = getPath(from, to);

  const operations = legs.map((leg, i) => {
    const legDef     = path[i];
    const sellAsset  = legDef.sellAsset;
    const buyAsset   = legDef.buyAsset;
    const sellFactor = Math.pow(10, sellAsset.precision);
    const buyFactor  = Math.pow(10, buyAsset.precision);

    return [
      63,
      {
        fee: { amount: "100000", asset_id: "1.3.0" },
        account: accountId,
        pool: leg.poolId,
        amount_to_sell: {
          amount: String(Math.floor(leg.amountIn  * sellFactor)),
          asset_id: sellAsset.id,
        },
        min_to_receive: {
          amount: String(Math.floor(leg.minToReceive * buyFactor)),
          asset_id: buyAsset.id,
        },
        extensions: [],
      },
    ];
  });

  const now = Date.now();
  const expiration = new Date(now + 24 * 60 * 60 * 1000).toISOString().split(".")[0];

  const txContent = {
    ref_block_num: 0,
    ref_block_prefix: 0,
    expiration,
    operations,
    extensions: [],
    signatures: [],
  };

  const label = `${from}-${to}`;
  const transaction = {
    type: "api",
    id: `${now}-iob-${label}`,
    payload: {
      method: "injectedCall",
      params: ["signAndBroadcast", JSON.stringify(txContent), []],
      appName: `IOB ${label.toUpperCase()} Path`,
      chain: "BTS",
      browser: "web browser",
      origin: window.location.origin,
      memo: false,
    },
  };

  return `rawbeeteos://api?chain=BTS&request=${encodeURIComponent(JSON.stringify(transaction))}`;
}

/**
 * Return the raw transaction JSON (for copy/download).
 */
export function buildTransactionJSON(accountId, pathResult) {
  const deepLink = buildDeepLink(accountId, pathResult);
  const url = new URL(deepLink.replace(/^rawbeeteos:\/\//, "https://placeholder/"));
  const tx  = JSON.parse(decodeURIComponent(url.searchParams.get("request")));
  return JSON.stringify(tx, null, 2);
}
