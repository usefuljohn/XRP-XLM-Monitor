/**
 * app.js — Application controller
 *
 * Wires the DOM to the RPC client and path engine.
 * No framework, no build step — runs directly in the browser via ES modules.
 */

import { connect, isConnected, lookupAccount, getObjects, getAccountBalances } from "./rpc.js";
import { ASSETS, POOL_MAP, getPath, fetchPoolState, computePath, buildDeepLink, buildTransactionJSON } from "./path.js";

// ── DOM refs ──────────────────────────────────────────────────────────────

const $connStatus     = document.getElementById("conn-status");
const $btnConnect     = document.getElementById("btn-connect");
const $btnRefresh     = document.getElementById("btn-refresh");

const $sellSelect     = document.getElementById("sell-asset-select");
const $buySelect      = document.getElementById("buy-asset-select");

const $amountInput    = document.getElementById("amount-input");
const $labelAmount    = document.getElementById("label-amount");
const $slippageInput  = document.getElementById("slippage-input");
const $accountInput   = document.getElementById("account-input");
const $accountVerify  = document.getElementById("account-verify");

const $iconSell       = document.getElementById("icon-sell");
const $symbolSell     = document.getElementById("symbol-sell");
const $iconBuy        = document.getElementById("icon-buy");
const $symbolBuy      = document.getElementById("symbol-buy");
const $tagPool1       = document.getElementById("tag-pool-1");
const $tagPool2       = document.getElementById("tag-pool-2");

const $resultsSection = document.getElementById("results-section");
const $resSell        = document.getElementById("res-sell");
const $resMid         = document.getElementById("res-mid");
const $resReceive     = document.getElementById("res-receive");
const $resRate        = document.getElementById("res-rate");
const $legsBody       = document.getElementById("legs-body");
const $reservesBody   = document.getElementById("reserves-body");

const $txSection      = document.getElementById("tx-section");
const $txJsonPreview  = document.getElementById("tx-json-preview");
const $btnDeeplink    = document.getElementById("btn-deeplink");
const $btnCopyJson    = document.getElementById("btn-copy-json");
const $btnDownloadJson= document.getElementById("btn-download-json");
const $btnCopyDeeplink= document.getElementById("btn-copy-deeplink");

const $logOutput      = document.getElementById("log-output");

// ── Asset key helpers ─────────────────────────────────────────────────────

const ASSET_KEYS = { xrp: ASSETS.IOB_XRP, xlm: ASSETS.IOB_XLM, btc: ASSETS.BTWTY_BTC };

function getSellKey() { return $sellSelect.value; }
function getBuyKey()  { return $buySelect.value; }
function sellAsset()  { return ASSET_KEYS[getSellKey()]; }
function buyAsset()   { return ASSET_KEYS[getBuyKey()]; }

// ── State ─────────────────────────────────────────────────────────────────

let _poolStates   = null;
let _pathResult   = null;
let _refreshTimer = null;

// ── Logging ───────────────────────────────────────────────────────────────

function log(msg, type = "info") {
  const line = document.createElement("div");
  line.className = `log-line ${type}`;
  const ts = new Date().toLocaleTimeString();
  line.innerHTML = `<span class="log-time">${ts}</span>${escHtml(msg)}`;
  $logOutput.appendChild(line);
  $logOutput.scrollTop = $logOutput.scrollHeight;
}

function escHtml(str) {
  return String(str).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// ── Connection ────────────────────────────────────────────────────────────

async function doConnect() {
  $btnConnect.disabled = true;
  setStatus("connecting", "Connecting…");
  log("Connecting to BitShares node…");

  try {
    await connect((status, detail) => {
      setStatus(status, detail);
      if (detail) log(detail, status === "connected" ? "success" : "info");
    });
    $btnRefresh.disabled = false;
    log("Connected. Fetching live pool data…", "success");
    await doRefresh();
    startAutoRefresh();
  } catch (err) {
    setStatus("error", "Connection failed");
    log(`Connection failed: ${err.message}`, "error");
    $btnConnect.disabled = false;
  }
}

function setStatus(status, detail) {
  $connStatus.className = `status-badge ${status}`;
  const labels = { disconnected: "Disconnected", connecting: "Connecting…", connected: "Connected", error: "Error" };
  $connStatus.textContent = detail ? `${labels[status] ?? status}: ${detail}` : (labels[status] ?? status);
}

// ── Refresh (fetch + compute) ─────────────────────────────────────────────

async function doRefresh() {
  if (!isConnected()) { log("Not connected — please connect first.", "warning"); return; }
  $btnRefresh.disabled = true;
  log("Fetching live pool balances…");
  try {
    _poolStates = await fetchPoolState();
  } catch (err) {
    log(`Failed to fetch pool state: ${err.message}`, "error");
    $btnRefresh.disabled = false;
    return;
  }
  computeAndRender();
  $btnRefresh.disabled = false;
}

function startAutoRefresh() {
  if (_refreshTimer) clearInterval(_refreshTimer);
  _refreshTimer = setInterval(() => { if (isConnected()) doRefresh(); }, 15_000);
}

// ── Path selection ────────────────────────────────────────────────────────

function updatePathUI() {
  const from = getSellKey();
  const to   = getBuyKey();
  const sa   = sellAsset();
  const ba   = buyAsset();
  const path = getPath(from, to);

  $labelAmount.textContent = `Amount to sell (${sa.symbol})`;
  $symbolSell.textContent  = sa.symbol;
  $symbolBuy.textContent   = ba.symbol;
  $iconSell.className      = `asset-icon ${sa.icon}`;
  $iconSell.textContent    = sa.symbol.split(".").pop().charAt(0);
  $iconBuy.className       = `asset-icon ${ba.icon}`;
  $iconBuy.textContent     = ba.symbol.split(".").pop().charAt(0);
  $tagPool1.textContent    = `Pool ${path[0].poolId}`;
  $tagPool2.textContent    = `Pool ${path[1].poolId}`;

  log(`Path: ${sa.symbol} → BTS → ${ba.symbol}`);
  if (_poolStates) computeAndRender();
}

function onSellChange() {
  if (getSellKey() === getBuyKey()) {
    // swap them
    $buySelect.value = getSellKey() === "xrp" ? "xlm" : "xrp";
  }
  updatePathUI();
}

function onBuyChange() {
  if (getBuyKey() === getSellKey()) {
    $sellSelect.value = getBuyKey() === "xrp" ? "xlm" : "xrp";
  }
  updatePathUI();
}

// ── Compute & render ──────────────────────────────────────────────────────

function computeAndRender() {
  if (!_poolStates) return;
  const amount   = parseFloat($amountInput.value)   || 0;
  const slippage = parseFloat($slippageInput.value) || 0.5;
  if (amount <= 0) { $resultsSection.classList.add("hidden"); return; }

  const from = getSellKey();
  const to   = getBuyKey();

  try {
    _pathResult = computePath(amount, _poolStates, slippage, from, to);
  } catch (err) {
    log(`Computation error: ${err.message}`, "error");
    return;
  }

  const { inputAmount, midBts, outputAmount, rate, legs } = _pathResult;
  const sa = sellAsset();
  const ba = buyAsset();

  $resSell.textContent    = `${fmt(inputAmount, 4)} ${sa.symbol}`;
  $resMid.textContent     = `${fmt(midBts, 5)} BTS`;
  $resReceive.textContent = `${fmt(outputAmount, ba.precision)} ${ba.symbol}`;
  $resRate.textContent    = `${fmt(rate, 6)} ${ba.symbol.split(".").pop()}/${sa.symbol.split(".").pop()}`;
  $resRate.className      = "s-value success";

  // Legs table
  $legsBody.innerHTML = legs.map((leg, i) => `
    <tr>
      <td>Leg ${i + 1}</td>
      <td><code>${leg.poolId}</code></td>
      <td>${escHtml(leg.sellSymbol)}</td>
      <td>${escHtml(leg.buySymbol)}</td>
      <td>${fmt(leg.amountIn, 6)}</td>
      <td>${fmt(leg.amountOut, 6)}</td>
      <td>${fmt(leg.minToReceive, 6)}</td>
      <td>${leg.takerFeeBps}</td>
      <td class="${leg.priceImpactPct > 1 ? "warn" : ""}">${leg.priceImpactPct.toFixed(3)}%</td>
    </tr>
  `).join("");

  // Reserves table
  const path = getPath(from, to);
  $reservesBody.innerHTML = _poolStates
    .filter(s => path.some(l => l.poolId === s.poolId))
    .map(state => {
      const legDef = path.find(l => l.poolId === state.poolId);
      return `
        <tr>
          <td><code>${state.poolId}</code></td>
          <td>${escHtml(legDef.assetA.symbol)}</td>
          <td>${fmt(state.balA, legDef.assetA.precision)}</td>
          <td>${escHtml(legDef.assetB.symbol)}</td>
          <td>${fmt(state.balB, legDef.assetB.precision)}</td>
        </tr>
      `;
    }).join("");

  $resultsSection.classList.remove("hidden");

  const accountId = $accountInput.value.trim();
  if (accountId && /^1\.2\.\d+$/.test(accountId)) {
    renderTransaction(accountId);
  } else {
    $txSection.classList.add("hidden");
  }
}

async function verifyAccount() {
  const id = $accountInput.value.trim();
  if (!id || !/^1\.2\.\d+$/.test(id)) { $accountVerify.classList.add("hidden"); return; }

  $accountVerify.textContent = "Verifying…";
  $accountVerify.className = "account-name-badge loading";
  $accountVerify.classList.remove("hidden");

  try {
    const name = await lookupAccount(id);
    $accountVerify.textContent = `✓ ${name}`;
    $accountVerify.className = "account-name-badge success";
    localStorage.setItem("iob_account_id", id);
    if (_pathResult) renderTransaction(id);
  } catch (err) {
    $accountVerify.textContent = "⚠ Account not found";
    $accountVerify.className = "account-name-badge error";
    $txSection.classList.add("hidden");
  }
}

function renderTransaction(accountId) {
  if (!_pathResult) return;
  try {
    const json = buildTransactionJSON(accountId, _pathResult);
    $txJsonPreview.textContent = json;
    $txSection.classList.remove("hidden");
  } catch (err) {
    log(`Transaction build error: ${err.message}`, "error");
  }
}

// ── Number formatting ─────────────────────────────────────────────────────

function fmt(n, precision = 4) {
  if (!isFinite(n)) return "—";
  return n.toLocaleString(undefined, { minimumFractionDigits: 0, maximumFractionDigits: precision });
}

// ── Copy Feedback ─────────────────────────────────────────────────────────

function showCopyFeedback(btn) {
  const originalText = btn.textContent;
  btn.textContent = "Copied!";
  btn.classList.add("copied");
  setTimeout(() => { btn.textContent = originalText; btn.classList.remove("copied"); }, 2000);
}

// ── Event listeners ───────────────────────────────────────────────────────

$btnConnect.addEventListener("click", doConnect);
$btnRefresh.addEventListener("click", doRefresh);
$sellSelect.addEventListener("change", onSellChange);
$buySelect.addEventListener("change", onBuyChange);

[$amountInput, $slippageInput].forEach(el => {
  el.addEventListener("input", () => { if (_poolStates) computeAndRender(); });
});

let _verifyTimeout = null;
$accountInput.addEventListener("input", () => {
  if (_verifyTimeout) clearTimeout(_verifyTimeout);
  _verifyTimeout = setTimeout(verifyAccount, 500);
});

// Transaction buttons
$btnDeeplink.addEventListener("click", () => {
  const accountId = $accountInput.value.trim();
  if (!_pathResult || !accountId) return;
  try {
    const link = buildDeepLink(accountId, _pathResult);
    window.location.href = link;
    log("Opened deep link in Beet wallet.", "success");
  } catch (err) { log(`Deep link error: ${err.message}`, "error"); }
});

$btnCopyJson.addEventListener("click", async () => {
  const text = $txJsonPreview.textContent;
  if (!text) return;
  try { await navigator.clipboard.writeText(text); showCopyFeedback($btnCopyJson); log("Transaction JSON copied to clipboard.", "success"); }
  catch { log("Clipboard write failed — please copy manually.", "warning"); }
});

$btnDownloadJson.addEventListener("click", () => {
  const text = $txJsonPreview.textContent;
  if (!text) return;
  const blob = new Blob([text], { type: "application/json" });
  const url  = URL.createObjectURL(blob);
  const a    = document.createElement("a");
  a.href     = url;
  a.download = `iob-${getSellKey()}-${getBuyKey()}-tx-${Date.now()}.json`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
  log("Transaction JSON downloaded.", "success");
});

$btnCopyDeeplink.addEventListener("click", async () => {
  const accountId = $accountInput.value.trim();
  if (!_pathResult || !accountId) return;
  try {
    const link = buildDeepLink(accountId, _pathResult);
    await navigator.clipboard.writeText(link);
    showCopyFeedback($btnCopyDeeplink);
    log("Deep link copied to clipboard.", "success");
  } catch { log("Clipboard write failed.", "warning"); }
});

// ── Initialize ────────────────────────────────────────────────────────────

const savedAccount = localStorage.getItem("iob_account_id");
if (savedAccount) {
  $accountInput.value = savedAccount;
  const dashAcct = document.getElementById("dash-account-input");
  if (dashAcct) dashAcct.value = savedAccount;
}

log("Multi-asset swap tool loaded (IOB.XRP · IOB.XLM · BTWTY.BTC). Click 'Connect to Node' to begin.");

// ══════════════════════════════════════════════════════════════════════════
// ── Pool Dashboard Logic ─────────────────────────────────────────────────
// ══════════════════════════════════════════════════════════════════════════

const DASH_POOLS = [
  { poolId: "1.19.133", name: "BTS / IOB.XRP",   cssClass: "pool-xrp" },
  { poolId: "1.19.399", name: "BTS / IOB.XLM",   cssClass: "pool-xlm" },
  { poolId: "1.19.539", name: "BTS / BTWTY.BTC", cssClass: "pool-btc" },
];

const BTS_PRICE_URL = "https://api.coinpaprika.com/v1/tickers/bts-bitshares";
const XRP_PRICE_URL = "https://api.coinpaprika.com/v1/tickers/xrp-xrp";
const XLM_PRICE_URL = "https://api.coinpaprika.com/v1/tickers/xlm-stellar";
const BTC_PRICE_URL = "https://api.coinpaprika.com/v1/tickers/btc-bitcoin";

// DOM refs for dashboard
const $dashAcctInput  = document.getElementById("dash-account-input");
const $dashAcctName   = document.getElementById("dash-account-name");
const $btnLoadPools   = document.getElementById("btn-load-pools");
const $dashContent    = document.getElementById("dash-content");
const $dashHeroValue  = document.getElementById("dash-hero-value");
const $dashHeroSub    = document.getElementById("dash-hero-sub");
const $dashHero       = document.getElementById("dash-hero-section");
const $dashGrid       = document.getElementById("dash-grid");

// Sync dashboard account input ↔ swap account input
if ($dashAcctInput) {
  $dashAcctInput.addEventListener("input", () => { if ($accountInput) $accountInput.value = $dashAcctInput.value; });
}
if ($accountInput) {
  $accountInput.addEventListener("input", () => { if ($dashAcctInput) $dashAcctInput.value = $accountInput.value; });
}

async function fetchUsdPrice(url) {
  try { const res = await fetch(url); const data = await res.json(); return data?.quotes?.USD?.price ?? null; }
  catch { return null; }
}

async function loadDashboard() {
  const accountId = $dashAcctInput?.value.trim();
  if (!accountId || !/^1\.2\.\d+$/.test(accountId)) {
    if ($dashAcctName) { $dashAcctName.textContent = "⚠ Enter a valid account ID (e.g. 1.2.12345)"; $dashAcctName.className = "dash-account-name error"; }
    return;
  }

  if (!isConnected()) {
    log("Dashboard: not connected — connecting first…", "warning");
    try { await connect((status, detail) => { setStatus(status, detail); if (detail) log(detail, status === "connected" ? "success" : "info"); }); }
    catch (err) { log(`Dashboard: connection failed: ${err.message}`, "error"); return; }
  }

  $btnLoadPools.disabled = true;
  $btnLoadPools.classList.add("spinning");
  $btnLoadPools.textContent = "Loading…";
  if ($dashAcctName) { $dashAcctName.textContent = "Verifying account…"; $dashAcctName.className = "dash-account-name loading"; }

  try {
    const accountName = await lookupAccount(accountId);
    $dashAcctName.textContent = `✓ ${accountName}`;
    $dashAcctName.className = "dash-account-name";
    localStorage.setItem("iob_account_id", accountId);
    if ($accountInput) $accountInput.value = accountId;

    const poolIds = DASH_POOLS.map(p => p.poolId);
    const poolObjs = await getObjects(poolIds);

    const shareAssetIds = [];
    const allAssetIds = new Set();
    for (const dp of DASH_POOLS) {
      const pool = poolObjs[dp.poolId];
      if (!pool) continue;
      shareAssetIds.push(pool.share_asset);
      allAssetIds.add(pool.share_asset);
      allAssetIds.add(pool.asset_a);
      allAssetIds.add(pool.asset_b);
    }

    const assetObjs = await getObjects([...allAssetIds]);
    const userBalances = await getAccountBalances(accountId, shareAssetIds);

    const [btsPrice, xrpPrice, xlmPrice, btcPrice] = await Promise.all([
      fetchUsdPrice(BTS_PRICE_URL), fetchUsdPrice(XRP_PRICE_URL),
      fetchUsdPrice(XLM_PRICE_URL), fetchUsdPrice(BTC_PRICE_URL),
    ]);

    let totalTvlUsd = 0;
    const poolResults = [];

    for (const dp of DASH_POOLS) {
      const pool = poolObjs[dp.poolId];
      if (!pool) { poolResults.push({ ...dp, error: "Pool not found on chain" }); continue; }

      const assetA = assetObjs[pool.asset_a];
      const assetB = assetObjs[pool.asset_b];
      const shareAsset = assetObjs[pool.share_asset];
      if (!assetA || !assetB || !shareAsset) { poolResults.push({ ...dp, error: "Asset data unavailable" }); continue; }

      const precA = assetA.precision, precB = assetB.precision, precShare = shareAsset.precision;
      const balA = parseInt(pool.balance_a, 10) / Math.pow(10, precA);
      const balB = parseInt(pool.balance_b, 10) / Math.pow(10, precB);
      const totalSupply = parseInt(shareAsset.options.max_supply, 10);
      const dynId = shareAsset.dynamic_asset_data_id;
      let currentSupply = totalSupply;
      if (dynId) {
        try { const dynObjs = await getObjects([dynId]); const dynData = dynObjs[dynId]; if (dynData?.current_supply) currentSupply = parseInt(dynData.current_supply, 10); }
        catch { /* use fallback */ }
      }
      const currentSupplyHuman = currentSupply / Math.pow(10, precShare);

      const userBal = userBalances?.find(b => b.asset_id === pool.share_asset);
      const userShareRaw = userBal ? parseInt(userBal.amount, 10) : 0;
      const userShareHuman = userShareRaw / Math.pow(10, precShare);
      const sharePct = currentSupply > 0 ? (userShareRaw / currentSupply) : 0;
      const userBalA = balA * sharePct;
      const userBalB = balB * sharePct;

      let usdA = 0, usdB = 0;
      const symA = assetA.symbol.toUpperCase();
      const symB = assetB.symbol.toUpperCase();

      if (symA === "BTS" && btsPrice) usdA = userBalA * btsPrice;
      else if (symA.includes("XRP") && xrpPrice) usdA = userBalA * xrpPrice;
      else if (symA.includes("XLM") && xlmPrice) usdA = userBalA * xlmPrice;
      else if (symA.includes("BTC") && btcPrice) usdA = userBalA * btcPrice;

      if (symB === "BTS" && btsPrice) usdB = userBalB * btsPrice;
      else if (symB.includes("XRP") && xrpPrice) usdB = userBalB * xrpPrice;
      else if (symB.includes("XLM") && xlmPrice) usdB = userBalB * xlmPrice;
      else if (symB.includes("BTC") && btcPrice) usdB = userBalB * btcPrice;

      const poolTvlUsd = usdA + usdB;
      totalTvlUsd += poolTvlUsd;

      poolResults.push({
        ...dp, pool,
        assetA: { symbol: assetA.symbol, precision: precA },
        assetB: { symbol: assetB.symbol, precision: precB },
        balA, balB, currentSupplyHuman, userShareHuman, sharePct,
        userBalA, userBalB, usdA, usdB, poolTvlUsd,
      });
    }

    renderDashboard(poolResults, totalTvlUsd, btsPrice);
    log(`Dashboard loaded for ${accountName} — Total TVL: $${totalTvlUsd.toFixed(2)}`, "success");

  } catch (err) {
    log(`Dashboard error: ${err.message}`, "error");
    if ($dashAcctName) { $dashAcctName.textContent = `⚠ ${err.message}`; $dashAcctName.className = "dash-account-name error"; }
  } finally {
    $btnLoadPools.disabled = false;
    $btnLoadPools.classList.remove("spinning");
    $btnLoadPools.textContent = "Load My Pools";
  }
}

function fmtDash(n, decimals = 4) {
  if (!isFinite(n)) return "—";
  return n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: decimals });
}

function fmtUsdDash(n) {
  if (!isFinite(n) || n === 0) return "$0.00";
  if (n >= 1_000_000) return "$" + (n / 1_000_000).toFixed(2) + "M";
  if (n >= 1_000) return "$" + (n / 1_000).toFixed(2) + "K";
  return "$" + n.toFixed(2);
}

function renderDashboard(poolResults, totalTvlUsd, btsPrice) {
  if ($dashHero) $dashHero.classList.remove("hidden");
  if ($dashHeroValue) {
    $dashHeroValue.textContent = fmtUsdDash(totalTvlUsd);
    $dashHeroValue.classList.add("dash-flash");
    setTimeout(() => $dashHeroValue.classList.remove("dash-flash"), 600);
  }
  if ($dashHeroSub) {
    $dashHeroSub.innerHTML = `Across <strong>${poolResults.length}</strong> pools · BTS/USD: ${btsPrice ? "$" + btsPrice.toFixed(4) : "N/A"}`;
  }

  if ($dashGrid) {
    $dashGrid.innerHTML = poolResults.map(p => {
      if (p.error) {
        return `
          <div class="dash-pool-card ${p.cssClass}">
            <div class="dash-pool-header">
              <span class="dash-pool-name">${escHtml(p.name)}</span>
              <span class="dash-pool-id">${p.poolId}</span>
            </div>
            <div class="dash-stat-row">
              <span class="dash-stat-label">Error</span>
              <span class="dash-stat-value warn">${escHtml(p.error)}</span>
            </div>
          </div>`;
      }
      const sharePctDisplay = (p.sharePct * 100).toFixed(4);
      return `
        <div class="dash-pool-card ${p.cssClass}">
          <div class="dash-pool-header">
            <span class="dash-pool-name">${escHtml(p.name)}</span>
            <span class="dash-pool-id">${p.poolId}</span>
          </div>
          <div class="dash-stat-row">
            <span class="dash-stat-label">Your LP Shares</span>
            <span class="dash-stat-value">${fmtDash(p.userShareHuman)}</span>
          </div>
          <div class="dash-stat-row">
            <span class="dash-stat-label">Pool Share</span>
            <span class="dash-stat-value">${sharePctDisplay}%</span>
          </div>
          <div class="dash-share-bar">
            <div class="dash-share-track">
              <div class="dash-share-fill" style="width:${Math.min(p.sharePct * 100, 100).toFixed(2)}%"></div>
            </div>
            <span class="dash-share-pct">${sharePctDisplay}%</span>
          </div>
          <div class="dash-stat-row">
            <span class="dash-stat-label">Your ${escHtml(p.assetA.symbol)}</span>
            <span class="dash-stat-value">${fmtDash(p.userBalA, p.assetA.precision)}</span>
          </div>
          <div class="dash-stat-row">
            <span class="dash-stat-label">Your ${escHtml(p.assetB.symbol)}</span>
            <span class="dash-stat-value">${fmtDash(p.userBalB, p.assetB.precision)}</span>
          </div>
          <div class="dash-stat-row">
            <span class="dash-stat-label">Your TVL (USD)</span>
            <span class="dash-stat-value highlight">${fmtUsdDash(p.poolTvlUsd)}</span>
          </div>
        </div>`;
    }).join("");
  }

  const emptyEl = document.getElementById("dash-empty-state");
  if (emptyEl) emptyEl.style.display = "none";
  if ($dashGrid) $dashGrid.style.display = "";
}

if ($btnLoadPools) $btnLoadPools.addEventListener("click", loadDashboard);
if ($dashAcctInput) $dashAcctInput.addEventListener("keydown", (e) => { if (e.key === "Enter") loadDashboard(); });
