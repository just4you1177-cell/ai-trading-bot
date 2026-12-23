'use strict';
/*
 * AI Trading Bot — standalone website + Telegram bot server
 * (no dependencies, Node 18+). One process, one deployment.
 * Signals only. No auto-trading, no order placement, no exchange API keys.
 * Telegram token (optional) comes only from TELEGRAM_BOT_TOKEN env var.
 * v1.6.0: broker (Binance/MEXC) + market type (Spot/Futures, default
 * Futures) selection with REAL Futures candles/funding/open interest
 * (Binance www.binance.com/fapi, MEXC contract.mexc.co — fapi.binance.com
 * and contract.mexc.com are geo-blocked, never used), leverage +
 * liquidation-aware entry plan, strength 80 default, SL-hit reduction.
 * No silent Spot<->Futures fallback: unavailable data = honest error/WAIT.
 * Scalping mode: trend first on 4H+1H (HH/HL = uptrend, only BUY;
 * LH/LL = downtrend, only SELL; sideways/conflict = WAIT, never
 * counter-trend), entry on 5m (primary) / 3m (confirmation) after a
 * pullback into an order block / FVG zone. Kraken has no 3m interval,
 * so real 1m candles are aggregated into 3m; Binance fallback has 3m.
 * Market discovery: CoinGecko top-100; signal candles/prices: selected
 * broker+market (Spot: data-api.binance.vision / api.mexc.com;
 * Futures: www.binance.com/fapi / contract.mexc.co).
 * No silent broker fallback for a signal.
 * Prices are never fabricated: failures return a clean error.
 * Flat layout: index.html may sit in the repo root (GitHub phone upload)
 * or in public/; only whitelisted static files are ever served.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');
const { createTelegramBot } = require('./telegram');

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const NODE_ENV = process.env.NODE_ENV || 'production';
const ANALYZE_COOLDOWN_MS = Number(process.env.ANALYZE_COOLDOWN_MS || 30000);
const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const DATA_FILE = path.join(ROOT, 'data', 'db.json');
const STALE_MS = 30 * 60 * 1000;          // auto-refresh on open if older
const DAILY_MS = 24 * 60 * 60 * 1000;     // scheduled daily re-analysis
const VERSION = '1.6.0';
const BROKERS = {
  binance: { id: 'binance', label: 'Binance', api: 'https://data-api.binance.vision/api/v3',
    futuresApi: 'https://www.binance.com/fapi/v1', futuresDataApi: 'https://www.binance.com/futures/data',
    pair: (sym) => sym + 'USDT', futuresPair: (sym) => sym + 'USDT' },
  mexc: { id: 'mexc', label: 'MEXC', api: 'https://api.mexc.com/api/v3',
    futuresApi: 'https://contract.mexc.co/api/v1/contract',
    pair: (sym) => sym + 'USDT', futuresPair: (sym) => sym + '_USDT' },
};
function pairFor(exchange, symbol, marketType) {
  const b = BROKERS[exchange] || BROKERS.binance;
  return marketType === 'spot' ? b.pair(symbol) : b.futuresPair(symbol);
}
function normalizeSettings(input = {}) {
  const exchange = String(input.exchange || process.env.EXCHANGE || 'binance').toLowerCase() === 'mexc' ? 'mexc' : 'binance';
  const marketType = String(input.marketType || process.env.MARKET_TYPE || 'futures').toLowerCase() === 'spot' ? 'spot' : 'futures';
  let leverage = Number(input.leverage ?? process.env.LEVERAGE ?? 10);
  if (!isFinite(leverage)) leverage = 10;
  leverage = Math.min(125, Math.max(1, Math.round(leverage)));
  const marginMode = String(input.marginMode || process.env.MARGIN_MODE || 'isolated').toLowerCase() === 'cross' ? 'cross' : 'isolated';
  const setupTf = Number(input.setupTf ?? process.env.SETUP_TF ?? 15) === 30 ? 30 : 15;
  const entryTfPref = ['3m', '5m'].includes(String(input.entryTfPref || '').toLowerCase()) ? String(input.entryTfPref).toLowerCase() : 'auto';
  let minStrength = Number(input.minStrength ?? process.env.MIN_STRENGTH ?? 80);
  if (!isFinite(minStrength)) minStrength = 80;
  minStrength = Math.min(95, Math.max(50, Math.round(minStrength)));
  return { exchange, brokerLabel: BROKERS[exchange].label, marketType, marketLabel: marketType === 'spot' ? 'Spot' : 'Futures', leverage, marginMode, setupTf, entryTfPref, minStrength };
}
function settingsKey(st) { return [st.exchange, st.marketType, st.leverage, st.marginMode, st.setupTf, st.entryTfPref, st.minStrength].join('|'); }
function liquidationPlan(direction, entry, sl, leverage, marginMode) {
  // Conservative estimate only. Maintenance margin + fees buffer assumed
  // 0.6%; the broker app's own liquidation price is final. Cross margin
  // depends on account balance, so the isolated estimate is used for the
  // safety gate in both modes (safer, never optimistic).
  const mmr = 0.006;
  const lev = Math.max(1, Number(leverage) || 1);
  const liqDistPct = Math.max(0.001, 1 / lev - mmr);
  const liquidation = direction === 'BUY' ? entry * (1 - liqDistPct) : entry * (1 + liqDistPct);
  const slDistPct = entry > 0 ? Math.abs(entry - sl) / entry : 0;
  const safe = liqDistPct >= slDistPct * 1.3 && (direction === 'BUY' ? liquidation < sl : liquidation > sl);
  const maxSafeLeverage = Math.max(1, Math.min(125, Math.floor(1 / (slDistPct * 1.3 + mmr))));
  return { liquidation, liqDistPct, slDistPct, safe, maxSafeLeverage, leverage: lev, marginMode: marginMode || 'isolated', estimate: true };
}
function outcomeFromCandles(signal, candles) {
  // Chronological TP vs SL first-hit from candle high/low since signal time.
  const start = new Date(signal.at).getTime();
  for (const c of candles || []) {
    if (c.t + 5 * 60 * 1000 < start) continue;
    const hitSl = signal.direction === 'BUY' ? c.l <= signal.sl : c.h >= signal.sl;
    const hitTp2 = signal.direction === 'BUY' ? c.h >= signal.tp2 : c.l <= signal.tp2;
    const hitTp1 = signal.direction === 'BUY' ? c.h >= signal.tp1 : c.l <= signal.tp1;
    if (hitSl && (hitTp1 || hitTp2)) return { outcome: 'SL HIT', ambiguous: true, at: new Date(c.t).toISOString() };
    if (hitSl) return { outcome: 'SL HIT', ambiguous: false, at: new Date(c.t).toISOString() };
    if (hitTp2) return { outcome: 'TP2 HIT', ambiguous: false, at: new Date(c.t).toISOString() };
    if (hitTp1) return { outcome: 'TP1 HIT', ambiguous: false, at: new Date(c.t).toISOString() };
  }
  return { outcome: 'OPEN', ambiguous: false, at: null };
}

/* ---------------- price formatting (shared rule with the frontend) ------- */
function fmtPrice(p) {
  if (p === null || p === undefined || !isFinite(p)) return '—';
  const a = Math.abs(p);
  if (a === 0) return '0.00';
  const decimals = Math.min(10, Math.max(2, Math.ceil(-Math.log10(a)) + 5));
  return p.toLocaleString('en-US', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
}

/* ---------------- persistence (JSON file) -------------------------------- */
let db = { snapshot: null, signals: [], telegram: { offset: 0, lastAlerts: {} } };
function loadDb() {
  try {
    // Flat GitHub-upload layout ships no data/ folder: create it at runtime.
    fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
    if (fs.existsSync(DATA_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        db = {
          snapshot: parsed.snapshot || null,
          signals: parsed.signals || [],
          telegram: (parsed.telegram && typeof parsed.telegram === 'object')
            ? { offset: Number(parsed.telegram.offset) || 0, lastAlerts: parsed.telegram.lastAlerts || {} }
            : { offset: 0, lastAlerts: {} },
        };
      }
    }
  } catch (e) { console.error('Could not read data/db.json:', e.message); }
}
function saveDb() {
  try {
    fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
    fs.writeFileSync(DATA_FILE, JSON.stringify(db, null, 2));
  } catch (e) { console.error('Could not write data/db.json:', e.message); }
}
loadDb();

/* ---------------- small helpers ------------------------------------------ */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function fetchJson(url, timeoutMs = 15000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: { 'accept': 'application/json', 'user-agent': 'ai-trading-bot-website/1.0' },
    });
    if (!res.ok) throw new Error('HTTP ' + res.status + ' from ' + new URL(url).hostname);
    return await res.json();
  } finally { clearTimeout(t); }
}
const STABLES = new Set(['USDT','USDC','DAI','FDUSD','TUSD','USDE','USDS','PYUSD','USDD','FRAX','LUSD','GUSD','BUSD','USDP','USD1','RLUSD']);
function isTradable(symbol) {
  const s = String(symbol || '').toUpperCase();
  if (!s || STABLES.has(s)) return false;
  if (/(UP|DOWN|BULL|BEAR)$/.test(s) && s.length > 4) return false; // leveraged tokens
  return true;
}

/* ---------------- market data -------------------------------------------- */
let marketCache = { at: 0, coins: [], btcDominance: null, fearGreed: null, source: null };
const brokerCache = {};
const candleCache = new Map();
const flowCache = new Map();
const tickerCache = {};

async function fetchFearGreed() {
  try {
    const j = await fetchJson('https://api.alternative.me/fng/?limit=1');
    const v = j && j.data && j.data[0] && Number(j.data[0].value);
    return isFinite(v) ? { value: v, label: j.data[0].value_classification || '' } : null;
  } catch (e) { return null; }
}

async function fetchMarketCoinGecko() {
  const coins = await fetchJson(
    'https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd&order=market_cap_desc&per_page=100&page=1&price_change_percentage=24h'
  );
  if (!Array.isArray(coins) || !coins.length) throw new Error('CoinGecko returned no coins');
  let btcDominance = null;
  try {
    const g = await fetchJson('https://api.coingecko.com/api/v3/global');
    const d = g && g.data && g.data.market_cap_percentage && g.data.market_cap_percentage.btc;
    if (isFinite(d)) btcDominance = Number(d);
  } catch (e) { /* dominance is optional */ }
  return {
    source: 'CoinGecko + Kraken',
    btcDominance,
    coins: coins.map((c, i) => ({
      rank: c.market_cap_rank || i + 1,
      id: c.id,
      symbol: String(c.symbol || '').toUpperCase(),
      name: c.name || c.symbol,
      price: Number(c.current_price),
      change24h: Number(c.price_change_percentage_24h),
      volume24h: Number(c.total_volume),
      marketCap: Number(c.market_cap),
    })).filter((c) => c.symbol && isFinite(c.price) && c.price > 0),
  };
}

async function fetchBrokerSymbols(exchange, marketType = 'futures') {
  const key = exchange + '|' + marketType;
  const cached = brokerCache[key];
  if (cached && Date.now() - cached.at < 30 * 60 * 1000) return cached.symbols;
  const broker = BROKERS[exchange];
  const symbols = new Set();
  const maxLev = new Map();
  if (marketType === 'futures' && exchange === 'binance') {
    const info = await fetchJson(broker.futuresApi + '/exchangeInfo');
    for (const x of (info && info.symbols) || []) {
      if (x.status === 'TRADING' && x.quoteAsset === 'USDT' && x.contractType === 'PERPETUAL' && x.baseAsset) {
        symbols.add(String(x.baseAsset).toUpperCase());
      }
    }
  } else if (marketType === 'futures' && exchange === 'mexc') {
    const j = await fetchJson(broker.futuresApi + '/detail');
    for (const x of (j && j.data) || []) {
      if (x.quoteCoin === 'USDT' && x.baseCoin && !x.isHidden) {
        const base = String(x.baseCoin).toUpperCase();
        symbols.add(base);
        if (isFinite(x.maxLeverage)) maxLev.set(base, Number(x.maxLeverage));
      }
    }
  } else {
    const info = await fetchJson(broker.api + '/exchangeInfo');
    for (const x of (info && info.symbols) || []) {
      const trading = exchange === 'binance' ? x.status === 'TRADING' : (x.status === '1' || x.status === 1 || x.status === 'TRADING');
      if (trading && x.quoteAsset === 'USDT' && x.baseAsset) symbols.add(String(x.baseAsset).toUpperCase());
    }
  }
  if (!symbols.size) throw new Error(broker.label + ' ' + marketType + ' symbol list khali aayi');
  brokerCache[key] = { at: Date.now(), symbols, maxLev };
  return symbols;
}
async function fetchBrokerTickers(exchange, marketType = 'futures') {
  const key = exchange + '|' + marketType;
  if (tickerCache[key] && Date.now() - tickerCache[key].at < 60 * 1000) return tickerCache[key].map;
  const broker = BROKERS[exchange];
  const map = new Map();
  if (marketType === 'futures' && exchange === 'mexc') {
    const j = await fetchJson(broker.futuresApi + '/ticker');
    for (const t of (j && j.data) || []) {
      if (!String(t.symbol || '').endsWith('_USDT')) continue;
      map.set(t.symbol.slice(0, -5), {
        price: Number(t.lastPrice),
        change24h: isFinite(t.riseFallRate) ? Number(t.riseFallRate) * 100 : NaN,
        volume24h: Number(t.amount24),
      });
    }
  } else {
    const base = marketType === 'futures' ? broker.futuresApi : broker.api;
    const rows = await fetchJson(base + '/ticker/24hr');
    for (const t of Array.isArray(rows) ? rows : []) {
      if (!String(t.symbol || '').endsWith('USDT')) continue;
      map.set(t.symbol.slice(0, -4), {
        price: Number(t.lastPrice), change24h: Number(t.priceChangePercent),
        volume24h: Number(t.quoteVolume),
      });
    }
  }
  if (!map.size) throw new Error(broker.label + ' ' + marketType + ' tickers khali aaye');
  tickerCache[key] = { at: Date.now(), map };
  return map;
}
async function fetchMarketBinance() {
  const tickers = await fetchJson('https://data-api.binance.vision/api/v3/ticker/24hr');
  if (!Array.isArray(tickers)) throw new Error('Binance returned no tickers');
  const coins = tickers
    .filter((t) => t.symbol.endsWith('USDT'))
    .map((t) => ({
      symbol: t.symbol.slice(0, -4),
      name: t.symbol.slice(0, -4),
      price: Number(t.lastPrice),
      change24h: Number(t.priceChangePercent),
      volume24h: Number(t.quoteVolume),
      marketCap: null,
    }))
    .filter((c) => isTradable(c.symbol) && isFinite(c.price) && c.price > 0)
    .sort((a, b) => b.volume24h - a.volume24h)
    .slice(0, 100)
    .map((c, i) => ({ ...c, rank: i + 1, id: c.symbol.toLowerCase() }));
  if (!coins.length) throw new Error('Binance returned no usable coins');
  return { source: 'Binance public data', btcDominance: null, coins };
}

async function fetchMarket(force = false, exchange = 'binance', marketType = 'futures') {
  if (!force && marketCache.coins.length && marketCache.exchange === exchange && marketCache.marketType === marketType && Date.now() - marketCache.at < 5 * 60 * 1000) return marketCache;
  let market;
  try { market = await fetchMarketCoinGecko(); }
  catch (e1) {
    try { market = await fetchMarketBinance(); }
    catch (e2) { throw new Error('Live market data unavailable (' + e1.message + '; fallback: ' + e2.message + '). Check the server internet connection and try again.'); }
  }
  // Overlay selected broker+market's own price/change/volume and mark
  // listing. Discovery may come from CoinGecko; signal prices never do.
  // If the exact broker/market data fails, this throws — no fallback to
  // the other market or broker for a signal.
  const broker = BROKERS[exchange];
  const [symbols, tickers] = await Promise.all([fetchBrokerSymbols(exchange, marketType), fetchBrokerTickers(exchange, marketType)]);
  market.coins = market.coins.map((c) => {
    const t = tickers.get(c.symbol);
    const listed = symbols.has(c.symbol) && Boolean(t) && isFinite(t.price) && t.price > 0;
    return { ...c, listed, brokerPrice: listed ? t.price : null,
      price: listed ? t.price : c.price,
      change24h: listed && isFinite(t.change24h) ? t.change24h : c.change24h,
      volume24h: listed && isFinite(t.volume24h) ? t.volume24h : c.volume24h };
  });
  market.exchange = exchange;
  market.marketType = marketType;
  market.source = 'Discovery: CoinGecko top-100 · Signal data: ' + broker.label + ' ' +
    (marketType === 'spot' ? 'Spot USDT' : 'Futures USDT perpetual (asal futures candles/funding/OI)') +
    ' · Asal liquidation broker app mein confirm karo';
  market.fearGreed = await fetchFearGreed();
  market.at = Date.now();
  marketCache = market;
  return market;
}

/* ---------------- candles (selected broker + market) --------------------- */
async function fetchCandlesBroker(exchange, symbol, intervalMin, limit = 220, marketType = 'futures') {
  const cacheKey = exchange + '|' + marketType + '|' + symbol + '|' + intervalMin + '|' + limit;
  const hit = candleCache.get(cacheKey);
  if (hit && Date.now() - hit.at < 45 * 1000) return hit.candles;
  const broker = BROKERS[exchange];
  const pair = pairFor(exchange, symbol, marketType);
  const intervalMap = { 1: '1m', 3: '3m', 5: '5m', 15: '15m', 30: '30m', 60: '1h', 240: '4h' };
  let interval = intervalMap[intervalMin];
  if (!interval) throw new Error('Unsupported timeframe ' + intervalMin);
  let candles;
  if (marketType === 'futures' && exchange === 'mexc') {
    // MEXC Futures intervals: Min1/Min5/Min15/Min30/Min60/Hour4. No Min3:
    // aggregate real 1m futures candles into 3m.
    if (intervalMin === 3) {
      const m1 = await fetchCandlesBroker(exchange, symbol, 1, 660, marketType);
      const m3 = aggregateCandles(m1, 3);
      if (m3.length < 30) throw new Error('Not enough MEXC Futures 3m candles for ' + symbol);
      candleCache.set(cacheKey, { at: Date.now(), candles: m3 });
      return m3;
    }
    const mexcInterval = { 1: 'Min1', 5: 'Min5', 15: 'Min15', 30: 'Min30', 60: 'Min60', 240: 'Hour4' }[intervalMin];
    const j = await fetchJson(broker.futuresApi + '/kline/' + encodeURIComponent(pair) + '?interval=' + mexcInterval);
    const d = j && j.data;
    if (!j || j.success !== true || !d || !Array.isArray(d.time) || d.time.length < 30) {
      throw new Error(symbol + ' MEXC Futures par listed nahi ya candles kam hain');
    }
    candles = d.time.map((t, i) => ({ t: Number(t) * 1000, o: +d.open[i], h: +d.high[i], l: +d.low[i], c: +d.close[i], v: +d.vol[i] }))
      .filter((c) => isFinite(c.t) && isFinite(c.c) && c.c > 0)
      .slice(-limit);
  } else {
    if (exchange === 'mexc' && marketType === 'spot' && intervalMin === 3) {
      // MEXC Spot has no 3m: aggregate real 1m candles.
      const m1 = await fetchCandlesBroker(exchange, symbol, 1, 660, marketType);
      const m3 = aggregateCandles(m1, 3);
      if (m3.length < 30) throw new Error('Not enough ' + broker.label + ' Spot 3m candles for ' + symbol);
      candleCache.set(cacheKey, { at: Date.now(), candles: m3 });
      return m3;
    }
    if (exchange === 'mexc' && marketType === 'spot' && intervalMin === 60) interval = '60m';
    const base = marketType === 'futures' ? broker.futuresApi : broker.api;
    const rows = await fetchJson(base + '/klines?symbol=' + encodeURIComponent(pair) +
      '&interval=' + interval + '&limit=' + limit);
    if (!Array.isArray(rows) || rows.length < 30) {
      throw new Error(symbol + ' ' + broker.label + ' ' + (marketType === 'spot' ? 'Spot' : 'Futures') + ' par listed nahi ya candles kam hain');
    }
    candles = rows.map((r) => ({ t: Number(r[0]), o: +r[1], h: +r[2], l: +r[3], c: +r[4], v: +r[5] }))
      .filter((c) => isFinite(c.t) && isFinite(c.c) && c.c > 0);
  }
  if (candles.length < 30) throw new Error(symbol + ' ke ' + broker.label + ' ' + marketType + ' candles kam hain');
  candleCache.set(cacheKey, { at: Date.now(), candles });
  if (candleCache.size > 400) candleCache.clear();
  return candles;
}
function aggregateCandles(candles, minutes) {
  const spanMs = minutes * 60 * 1000;
  const buckets = new Map();
  for (const c of candles || []) {
    if (!c || !isFinite(c.t)) continue;
    const start = Math.floor(c.t / spanMs) * spanMs;
    let b = buckets.get(start);
    if (!b) { b = { t: start, o: c.o, h: c.h, l: c.l, c: c.c, v: 0, n: 0 }; buckets.set(start, b); }
    b.h = Math.max(b.h, c.h); b.l = Math.min(b.l, c.l); b.c = c.c;
    b.v += Number(c.v) || 0; b.n += 1;
  }
  return [...buckets.values()].filter((b) => b.n >= minutes)
    .sort((a, b) => a.t - b.t).map(({ n, ...rest }) => rest);
}
async function fetchOrderFlow(exchange, symbol, marketType = 'futures') {
  const fk = exchange + '|' + marketType + '|' + symbol;
  const fh = flowCache.get(fk);
  if (fh && Date.now() - fh.at < 30 * 1000) return fh.flow;
  // Micro order-flow proxy: order-book imbalance (top levels) + spread,
  // from the exact selected broker+market book. Labelled proxy in UI.
  try {
    const broker = BROKERS[exchange];
    const pair = pairFor(exchange, symbol, marketType);
    let bids, asks;
    if (marketType === 'futures' && exchange === 'mexc') {
      const j = await fetchJson(broker.futuresApi + '/depth/' + encodeURIComponent(pair) + '?limit=20', 8000);
      const d = j && j.data;
      if (!d) throw new Error('MEXC Futures depth unavailable');
      bids = d.bids; asks = d.asks;
    } else {
      const base = marketType === 'futures' ? broker.futuresApi : broker.api;
      const depth = await fetchJson(base + '/depth?symbol=' + encodeURIComponent(pair) + '&limit=20', 8000);
      bids = depth.bids; asks = depth.asks;
    }
    const bid = bids && bids[0] ? Number(bids[0][0]) : NaN;
    const ask = asks && asks[0] ? Number(asks[0][0]) : NaN;
    const sum = (rows) => (rows || []).reduce((a, r) => a + (Number(r[0]) * Number(r[1]) || 0), 0);
    const bidUsd = sum(bids), askUsd = sum(asks);
    const imbalance = bidUsd + askUsd > 0 ? (bidUsd - askUsd) / (bidUsd + askUsd) : 0;
    const flow = {
      bid, ask,
      spreadPct: bid > 0 && ask > 0 ? ((ask - bid) / ((ask + bid) / 2)) * 100 : null,
      imbalance, bidUsd, askUsd, kind: 'order-book imbalance proxy',
    };
    flowCache.set(fk, { at: Date.now(), flow });
    return flow;
  } catch (e) { return null; }
}

const futuresInfoCache = new Map();
async function fetchFuturesInfo(exchange, symbol) {
  // Real futures extras: funding rate + next funding, mark/index price,
  // open interest, max leverage where publicly obtainable (MEXC detail;
  // Binance public API does not expose leverage brackets — honest null).
  const key = exchange + '|' + symbol;
  const hit = futuresInfoCache.get(key);
  if (hit && Date.now() - hit.at < 60 * 1000) return hit.info;
  const broker = BROKERS[exchange];
  const pair = broker.futuresPair(symbol);
  let info;
  if (exchange === 'binance') {
    const [prem, oi] = await Promise.all([
      fetchJson(broker.futuresApi + '/premiumIndex?symbol=' + encodeURIComponent(pair), 10000),
      fetchJson(broker.futuresDataApi + '/openInterestHist?symbol=' + encodeURIComponent(pair) + '&period=5m&limit=2', 10000)
        .catch(() => null),
    ]);
    const lastOi = Array.isArray(oi) && oi.length ? oi[oi.length - 1] : null;
    info = {
      fundingRate: isFinite(prem.lastFundingRate) ? Number(prem.lastFundingRate) : null,
      nextFundingTime: isFinite(prem.nextFundingTime) ? Number(prem.nextFundingTime) : null,
      markPrice: isFinite(prem.markPrice) ? Number(prem.markPrice) : null,
      indexPrice: isFinite(prem.indexPrice) ? Number(prem.indexPrice) : null,
      openInterest: lastOi && isFinite(lastOi.sumOpenInterest) ? Number(lastOi.sumOpenInterest) : null,
      openInterestValue: lastOi && isFinite(lastOi.sumOpenInterestValue) ? Number(lastOi.sumOpenInterestValue) : null,
      maxLeverage: null,
      maxLeverageNote: 'Binance public API max leverage nahi deta — app mein confirm karo',
    };
  } else {
    const [fund, tick, detail] = await Promise.all([
      fetchJson(broker.futuresApi + '/funding_rate/' + encodeURIComponent(pair), 10000),
      fetchJson(broker.futuresApi + '/ticker?symbol=' + encodeURIComponent(pair), 10000).catch(() => null),
      fetchJson(broker.futuresApi + '/detail?symbol=' + encodeURIComponent(pair), 10000).catch(() => null),
    ]);
    const f = (fund && fund.data) || {};
    const t = (tick && tick.data) || {};
    const det = (detail && detail.data) || {};
    const contractSize = isFinite(det.contractSize) ? Number(det.contractSize) : null;
    const holdVol = isFinite(t.holdVol) ? Number(t.holdVol) : null;
    const oiCoin = holdVol !== null && contractSize ? holdVol * contractSize : null;
    info = {
      fundingRate: isFinite(f.fundingRate) ? Number(f.fundingRate) : (isFinite(t.fundingRate) ? Number(t.fundingRate) : null),
      nextFundingTime: isFinite(f.nextSettleTime) ? Number(f.nextSettleTime) : null,
      markPrice: isFinite(f.fairPrice) ? Number(f.fairPrice) : (isFinite(t.fairPrice) ? Number(t.fairPrice) : null),
      indexPrice: isFinite(f.idxPrice) ? Number(f.idxPrice) : (isFinite(t.indexPrice) ? Number(t.indexPrice) : null),
      openInterest: oiCoin,
      openInterestValue: oiCoin !== null && isFinite(t.lastPrice) ? oiCoin * Number(t.lastPrice) : null,
      maxLeverage: isFinite(det.maxLeverage) ? Number(det.maxLeverage) : null,
      maxLeverageNote: isFinite(det.maxLeverage) ? 'MEXC contract detail se' : 'app mein confirm karo',
      contractSize,
    };
  }
  if (info.fundingRate === null && info.markPrice === null) {
    throw new Error(symbol + ' ka ' + broker.label + ' Futures funding/mark data nahi mila');
  }
  futuresInfoCache.set(key, { at: Date.now(), info });
  if (futuresInfoCache.size > 300) futuresInfoCache.clear();
  return info;
}

/* ---------------- SMC analysis (pure functions) --------------------------- */
function atr(candles, period = 14) {
  if (candles.length < 2) return 0;
  const trs = [];
  for (let i = 1; i < candles.length; i++) {
    const c = candles[i], p = candles[i - 1];
    trs.push(Math.max(c.h - c.l, Math.abs(c.h - p.c), Math.abs(c.l - p.c)));
  }
  const slice = trs.slice(-period);
  return slice.reduce((a, b) => a + b, 0) / slice.length;
}
function swings(candles, n = 2) {
  const highs = [], lows = [];
  for (let i = n; i < candles.length - n; i++) {
    let isHigh = true, isLow = true;
    for (let k = 1; k <= n; k++) {
      if (candles[i].h <= candles[i - k].h || candles[i].h <= candles[i + k].h) isHigh = false;
      if (candles[i].l >= candles[i - k].l || candles[i].l >= candles[i + k].l) isLow = false;
    }
    if (isHigh) highs.push({ i, price: candles[i].h });
    if (isLow) lows.push({ i, price: candles[i].l });
  }
  return { highs, lows };
}
function structure(candles) {
  const { highs, lows } = swings(candles);
  const last = candles[candles.length - 1];
  const lh = highs.slice(-2), ll = lows.slice(-2);
  let trend = 'neutral';
  if (lh.length === 2 && ll.length === 2) {
    if (lh[1].price > lh[0].price && ll[1].price > ll[0].price) trend = 'bullish';
    else if (lh[1].price < lh[0].price && ll[1].price < ll[0].price) trend = 'bearish';
    else if (lh[1].price > lh[0].price || ll[1].price > ll[0].price) trend = 'bullish';
    else if (lh[1].price < lh[0].price || ll[1].price < ll[0].price) trend = 'bearish';
  }
  let event = null;
  const lastHigh = highs[highs.length - 1], lastLow = lows[lows.length - 1];
  if (lastHigh && last.c > lastHigh.price) event = trend === 'bearish' ? 'CHoCH up' : 'BOS up';
  else if (lastLow && last.c < lastLow.price) event = trend === 'bullish' ? 'CHoCH down' : 'BOS down';
  return { trend, event, highs, lows };
}
function strictTrend(candles) {
  // Strict market structure: HH+HL = bullish (uptrend), LH+LL = bearish
  // (downtrend). Anything else (mixed swings, too few swings) = sideways.
  if (!Array.isArray(candles) || candles.length < 10) return 'sideways';
  const { highs, lows } = swings(candles);
  const lh = highs.slice(-2), ll = lows.slice(-2);
  if (lh.length < 2 || ll.length < 2) return 'sideways';
  if (lh[1].price > lh[0].price && ll[1].price > ll[0].price) return 'bullish';
  if (lh[1].price < lh[0].price && ll[1].price < ll[0].price) return 'bearish';
  return 'sideways';
}
function smallTfConfirmation(tf, direction) {
  // Entry confirmation on 5m (primary) or 3m: BOS/CHoCH in the trend
  // direction, or a displacement candle in the trend direction.
  const want = direction === 'BUY' ? 'up' : 'down';
  for (const [label, candles] of [['5m', tf.m5], ['3m', tf.m3]]) {
    if (!Array.isArray(candles) || candles.length < 10) continue;
    const st = structure(candles);
    if (st.event && st.event.endsWith(want)) return { tf: label, kind: st.event };
  }
  for (const [label, candles] of [['5m', tf.m5], ['3m', tf.m3]]) {
    if (!Array.isArray(candles) || candles.length < 10) continue;
    const a = atr(candles);
    if (!(a > 0)) continue;
    const last = candles[candles.length - 1];
    for (let i = candles.length - 1; i >= Math.max(0, candles.length - 2); i--) {
      const c = candles[i];
      const body = c.c - c.o;
      if (direction === 'BUY' && body >= 1.2 * a && last.c >= (c.o + c.c) / 2) {
        return { tf: label, kind: 'displacement up' };
      }
      if (direction === 'SELL' && -body >= 1.2 * a && last.c <= (c.o + c.c) / 2) {
        return { tf: label, kind: 'displacement down' };
      }
    }
  }
  return null;
}
function liquiditySweep(candles) {
  const { highs, lows } = swings(candles.slice(0, -12));
  const recent = candles.slice(-12);
  const refHigh = highs.length ? Math.max(...highs.slice(-3).map((s) => s.price)) : null;
  const refLow = lows.length ? Math.min(...lows.slice(-3).map((s) => s.price)) : null;
  let sweptHigh = false, sweptLow = false;
  for (const c of recent) {
    if (refHigh && c.h > refHigh && c.c < refHigh) sweptHigh = true;
    if (refLow && c.l < refLow && c.c > refLow) sweptLow = true;
  }
  return { sweptHigh, sweptLow };
}
function orderBlock(candles, direction, atrVal) {
  // Last opposite candle before a displacement move in `direction`.
  for (let i = candles.length - 3; i >= Math.max(0, candles.length - 60); i--) {
    const c = candles[i], next = candles[i + 1];
    const move = Math.abs(next.c - next.o);
    if (move < 1.2 * atrVal) continue;
    if (direction === 'BUY' && c.c < c.o && next.c > next.o) return { low: c.l, high: c.h, i };
    if (direction === 'SELL' && c.c > c.o && next.c < next.o) return { low: c.l, high: c.h, i };
  }
  return null;
}
function fairValueGap(candles, direction) {
  for (let i = candles.length - 1; i >= Math.max(2, candles.length - 60); i--) {
    if (direction === 'BUY' && candles[i].l > candles[i - 2].h) {
      return { low: candles[i - 2].h, high: candles[i].l, i };
    }
    if (direction === 'SELL' && candles[i].h < candles[i - 2].l) {
      return { low: candles[i].h, high: candles[i - 2].l, i };
    }
  }
  return null;
}

function rsi(candles, period = 14) {
  if (!Array.isArray(candles) || candles.length < period + 1) return null;
  let gain = 0, loss = 0;
  for (let i = candles.length - period; i < candles.length; i++) {
    const d = candles[i].c - candles[i - 1].c;
    if (d > 0) gain += d; else loss -= d;
  }
  if (loss === 0) return 100;
  return 100 - 100 / (1 + gain / loss);
}
function analyzeCoinData(coin, tf, opts = {}) {
  // Scalping: trend first (4H+1H), entry on 5m/3m after pullback into an
  // OB/FVG zone + BOS/CHoCH/displacement confirmation. Never counter-trend.
  // tf: { h4, h1, m15, m5, m3, entryTf } — m15/m5/m3 may be null when that
  // timeframe's data is unavailable (then: honest WAIT, actual TF labelled).
  const settings = normalizeSettings(opts.settings || {});
  const broker = BROKERS[settings.exchange];
  const price = coin.price;
  const generatedAt = opts.generatedAt || new Date().toISOString();
  const trend4h = strictTrend(tf.h4);
  const trend1h = strictTrend(tf.h1);
  const s4 = structure(tf.h4), s1 = structure(tf.h1);
  const setupCandles = Array.isArray(tf.mSetup) ? tf.mSetup : tf.m15;
  const setupTf = settings.setupTf;
  const s15 = Array.isArray(setupCandles) && setupCandles.length >= 10 ? structure(setupCandles) : null;
  const trend15m = s15 ? s15.trend : 'unavailable';
  const trendSetup = trend15m;
  const atr1 = atr(tf.h1) || price * 0.01;
  const atr5 = (Array.isArray(tf.m5) && atr(tf.m5)) || (Array.isArray(tf.m3) && atr(tf.m3)) || atr1 * 0.25;
  const sweep = liquiditySweep(tf.h1);
  const entryTf = tf.entryTf ||
    (tf.m5 && tf.m3 ? '5m/3m' : tf.m5 ? '5m' : tf.m3 ? '3m' : 'unavailable');

  // 1) Trend first: both 4H and 1H must agree, strictly.
  let allowedDirection = null, trend = 'Sideways / conflict', trendDirection = 'sideways';
  if (trend4h === 'bullish' && trend1h === 'bullish') {
    allowedDirection = 'BUY'; trendDirection = 'uptrend';
    trend = 'Uptrend (4H+1H HH/HL)';
  } else if (trend4h === 'bearish' && trend1h === 'bearish') {
    allowedDirection = 'SELL'; trendDirection = 'downtrend';
    trend = 'Downtrend (4H+1H LH/LL)';
  } else {
    trend = 'Sideways / conflict (4H ' + trend4h + ', 1H ' + trend1h + ')';
  }
  const bias = allowedDirection ||
    (trend4h === 'bearish' || (trend4h !== 'bullish' && trend1h === 'bearish') ? 'SELL' : 'BUY');
  const direction = (opts.forceDirection === 'BUY' || opts.forceDirection === 'SELL')
    ? opts.forceDirection : bias;
  const dirTrend = direction === 'BUY' ? 'bullish' : 'bearish';
  const counterTrend = !allowedDirection || direction !== allowedDirection;

  // 2) Scalping entry zone: 5m OB/FVG first, then 3m. (1H zone is only
  // confluence — the entry/SL must come from the small timeframe.)
  const ob5 = Array.isArray(tf.m5) ? orderBlock(tf.m5, direction, atr(tf.m5) || atr5) : null;
  const fvg5 = Array.isArray(tf.m5) ? fairValueGap(tf.m5, direction) : null;
  const ob3 = Array.isArray(tf.m3) ? orderBlock(tf.m3, direction, atr(tf.m3) || atr5) : null;
  const fvg3 = Array.isArray(tf.m3) ? fairValueGap(tf.m3, direction) : null;
  const ob1h = orderBlock(tf.h1, direction, atr1);
  const fvg1h = fairValueGap(tf.h1, direction);
  const ob = ob5 || ob3 || ob1h;
  const fvg = fvg5 || fvg3 || fvg1h;
  const zonePick = ob5 ? { ...ob5, kind: 'Order block', tf: '5m' }
    : fvg5 ? { ...fvg5, kind: 'Fair value gap', tf: '5m' }
    : ob3 ? { ...ob3, kind: 'Order block', tf: '3m' }
    : fvg3 ? { ...fvg3, kind: 'Fair value gap', tf: '3m' } : null;
  const zone = zonePick;

  // 3) Pullback into the zone + small-TF confirmation.
  const smallCandles = Array.isArray(tf.m5) ? tf.m5 : (Array.isArray(tf.m3) ? tf.m3 : null);
  let pullback = false;
  if (zone && smallCandles) {
    const touched = smallCandles.slice(-12).some((c) => c.l <= zone.high && c.h >= zone.low);
    const nearZone = direction === 'BUY'
      ? price >= zone.low - 0.5 * atr5 && price <= zone.high + 2.5 * atr5
      : price <= zone.high + 0.5 * atr5 && price >= zone.low - 2.5 * atr5;
    pullback = touched && nearZone;
  }
  const confirmation = smallTfConfirmation(tf, direction);

  const range = tf.h1.slice(-50);
  const rangeHigh = Math.max(...range.map((c) => c.h));
  const rangeLow = Math.min(...range.map((c) => c.l));
  const positionPct = rangeHigh > rangeLow ? ((price - rangeLow) / (rangeHigh - rangeLow)) * 100 : 50;
  const inDiscount = positionPct <= 50;
  const lastSmall = smallCandles ? smallCandles[smallCandles.length - 1] : null;
  const displacement = lastSmall && atr5 > 0
    ? Math.abs(lastSmall.c - lastSmall.o) / atr5 : 0;

  let strength = 0;
  const reasons = [];
  reasons.push('Trend: ' + trend + (allowedDirection
    ? ' — sirf ' + allowedDirection + ' allowed, counter-trend blocked'
    : ' — WAIT, koi signal nahi'));
  reasons.push('Scalping (3m/5m entry) · Entry TF: ' + entryTf);
  if (allowedDirection && direction === allowedDirection) strength += 25;
  if (s15 && s15.trend === dirTrend) { strength += 12; reasons.push(setupTf + 'm setup structure agrees (' + s15.trend + (s15.event ? ', ' + s15.event : '') + ')'); }
  const setupOb = Array.isArray(setupCandles) ? orderBlock(setupCandles, direction, atr(setupCandles) || atr5) : null;
  const setupFvg = Array.isArray(setupCandles) ? fairValueGap(setupCandles, direction) : null;
  if (setupOb || setupFvg) { strength += 8; reasons.push(setupTf + 'm SMC zone: ' + (setupOb ? 'order block' : 'FVG')); }
  const flow = opts.orderFlow || null;
  const flowAligned = flow && ((direction === 'BUY' && flow.imbalance >= 0.15) || (direction === 'SELL' && flow.imbalance <= -0.15));
  if (flowAligned) { strength += 8; reasons.push('Micro order flow (order-book proxy) ' + direction + ' ke saath hai'); }
  if ((direction === 'BUY' && sweep.sweptLow) || (direction === 'SELL' && sweep.sweptHigh)) {
    strength += 10; reasons.push('Liquidity sweep ' + (direction === 'BUY' ? 'below lows' : 'above highs') + ' then reclaim');
  }
  if (ob) { strength += 14; reasons.push('Order block zone $' + fmtPrice(ob.low) + ' – $' + fmtPrice(ob.high)); }
  if (fvg) { strength += 10; reasons.push('Fair value gap $' + fmtPrice(fvg.low) + ' – $' + fmtPrice(fvg.high)); }
  if (zone) reasons.push('Entry zone (' + zone.tf + ' ' + zone.kind + '): $' + fmtPrice(zone.low) + ' – $' + fmtPrice(zone.high));
  if ((direction === 'BUY' && inDiscount) || (direction === 'SELL' && !inDiscount)) {
    strength += 10; reasons.push('Price in ' + (inDiscount ? 'discount' : 'premium') + ' (' + positionPct.toFixed(0) + '% of range)');
  } else reasons.push('Price in ' + (inDiscount ? 'discount' : 'premium') + ' — not ideal for ' + direction);
  if (pullback) reasons.push('Pullback into ' + zone.tf + ' zone ho gaya');
  if (confirmation) {
    strength += 20;
    reasons.push('Entry confirmation: ' + confirmation.tf + ' ' + confirmation.kind);
  } else {
    reasons.push(entryTf === 'unavailable'
      ? 'entry ka intezar — 5m/3m data unavailable, confirmation nahi mil sakta'
      : 'entry ka intezar — 5m/3m BOS/CHoCH ya displacement confirmation abhi nahi');
  }
  if (displacement >= 1) { strength += 8; reasons.push('Displacement candle (' + displacement.toFixed(1) + '× ATR body, small TF)'); }
  else if (displacement >= 0.6) strength += 4;
  strength = Math.min(100, Math.round(strength));

  // Entry / tight SL just outside the 5m/3m entry zone / TP at liquidity.
  // Entry at the zone edge nearest price (retest level), not the stale
  // zone mid — after a BOS push the mid is too far from live price.
  const entry = zone ? (direction === 'BUY' ? zone.high : zone.low) : price;
  const entryZone = zone ? { low: zone.low, high: zone.high } : { low: price, high: price };
  const poolHighs = [], poolLows = [];
  for (const c of [tf.h1, tf.m15, tf.m5, tf.m3]) {
    if (!Array.isArray(c) || c.length < 10) continue;
    const sw = swings(c);
    poolHighs.push(...sw.highs.map((x) => x.price));
    poolLows.push(...sw.lows.map((x) => x.price));
  }
  let sl, tp1, tp2;
  // SL buffer: zone ke bahar ATR buffer. R:R poora karne ke liye SL tang
  // kabhi nahi hota — agar mehfooz SL se R:R kharab ho to WAIT hoga.
  const slBuffer = Math.max(0.75 * atr5, entry * 0.002);
  if (direction === 'BUY') {
    sl = zone ? Math.min(zone.low - slBuffer, entry - 0.9 * atr5) : entry - Math.max(0.9 * atr5, entry * 0.004);
    const risk = entry - sl;
    const targets = [...new Set(poolHighs.filter((p) => p > entry + 0.3 * risk))].sort((a, b) => a - b);
    tp1 = targets.length ? targets[0] : entry + 1.8 * risk;
    const further = targets.filter((p) => p > tp1 + 0.5 * risk);
    tp2 = further.length ? further[0] : Math.max(entry + 3 * risk, tp1 + 0.5 * risk);
  } else {
    sl = zone ? Math.max(zone.high + slBuffer, entry + 0.9 * atr5) : entry + Math.max(0.9 * atr5, entry * 0.004);
    const risk = sl - entry;
    const targets = [...new Set(poolLows.filter((p) => p < entry - 0.3 * risk))].sort((a, b) => b - a);
    tp1 = targets.length ? targets[0] : entry - 1.8 * risk;
    const further = targets.filter((p) => p < tp1 - 0.5 * risk);
    tp2 = further.length ? further[0] : Math.min(entry - 3 * risk, tp1 - 0.5 * risk);
  }
  const riskDist = Math.abs(entry - sl);
  const rr = riskDist > 0 ? Math.abs(tp1 - entry) / riskDist : 0;
  const entryDistAtr = atr1 > 0 ? Math.abs(price - entry) / atr1 : 99;

  const ctx = opts.marketContext || {};
  const btcGateBlocked = (direction === 'SELL' && ctx.btcChange24h >= 2 && ctx.breadth >= 60) ||
    (direction === 'BUY' && ctx.btcChange24h <= -2 && ctx.breadth <= 40);
  const setupRsi = rsi(setupCandles);
  const exhausted = !pullback && ((direction === 'BUY' && (positionPct >= 88 || (setupRsi !== null && setupRsi >= 74))) ||
    (direction === 'SELL' && (positionPct <= 12 || (setupRsi !== null && setupRsi <= 26))));
  const liq = liquidationPlan(direction, entry, sl, settings.leverage, settings.marginMode);
  const validUntil = new Date(new Date(generatedAt).getTime() + 15 * 60 * 1000).toISOString();
  const movedTowardTp = direction === 'BUY' ? price - entry : entry - price;
  const movedTowardSl = direction === 'BUY' ? entry - price : price - entry;
  const entryMissed = movedTowardTp > 0.9 * atr5 || movedTowardSl > 0.6 * riskDist ||
    (direction === 'BUY' ? price <= sl || price >= tp1 : price >= sl || price <= tp1);
  const cooldownActive = Boolean(opts.cooldownActive);
  const listed = coin.listed !== false;
  const isFutures = settings.marketType !== 'spot';
  const finfo = isFutures ? (opts.futuresInfo || null) : null;
  const fundingRate = finfo && isFinite(finfo.fundingRate) ? finfo.fundingRate : null;
  // Funding gate: bohat zyada funding direction ke khilaf ho to WAIT
  // (BUY par longs funding dein ge, SELL par shorts). 0.05% = sakht hadd.
  const fundingAgainst = fundingRate !== null &&
    ((direction === 'BUY' && fundingRate >= 0.0005) || (direction === 'SELL' && fundingRate <= -0.0005));
  const fundingWarn = fundingRate !== null && !fundingAgainst &&
    ((direction === 'BUY' && fundingRate >= 0.0003) || (direction === 'SELL' && fundingRate <= -0.0003));
  if (fundingWarn) reasons.push('⚠️ Funding ' + (fundingRate * 100).toFixed(4) + '% ' + direction + ' ke khilaf ja raha hai — hoshiyar');
  if (fundingAgainst) reasons.push('🛑 Funding ' + (fundingRate * 100).toFixed(4) + '% bohat zyada ' + direction + ' ke khilaf hai — WAIT');
  const maxLev = finfo && isFinite(finfo.maxLeverage) ? finfo.maxLeverage : null;
  const leverageOverMax = isFutures && maxLev !== null && settings.leverage > maxLev;
  const spotShortBlocked = !isFutures && direction === 'SELL';
  if (spotShortBlocked) reasons.push('⚠️ Spot par SELL/short nahi hota — ye sirf Futures mein mumkin hai, Spot par ye signal trade mat karo');
  const checks = [
    { label: 'Broker+market par listed (' + broker.label + ' ' + settings.marketLabel + ')', pass: listed, detail: listed ? pairFor(settings.exchange, coin.symbol, settings.marketType) : coin.symbol + ' ' + broker.label + ' ' + settings.marketLabel + ' par nahi hai' },
    { label: 'Trend first: 4H+1H agree (HH/HL ya LH/LL)', pass: Boolean(allowedDirection), detail: trend },
    { label: 'Counter-trend blocked', pass: !counterTrend, detail: allowedDirection ? 'sirf ' + allowedDirection : 'sideways/conflict — WAIT' },
    { label: 'Strength ≥ ' + settings.minStrength + '/100', pass: strength >= settings.minStrength, detail: strength + '/100' },
    { label: 'BTC momentum gate', pass: !btcGateBlocked, detail: btcGateBlocked ? 'BTC tez ' + (direction === 'SELL' ? 'upar' : 'neeche') + ' hai — ' + direction + ' blocked' : 'BTC ' + (isFinite(ctx.btcChange24h) ? ctx.btcChange24h.toFixed(2) + '% 24h' : '—') + ', breadth ' + (ctx.breadth ?? '—') + '%' },
    { label: 'Move thaka hua nahi (chase nahi)', pass: !exhausted, detail: exhausted ? 'price bohat ' + (direction === 'BUY' ? 'upar' : 'neeche') + ' ja chuka — pullback ka intezar' : 'position ' + positionPct.toFixed(0) + '%' + (setupRsi !== null ? ', RSI ' + setupRsi.toFixed(0) : '') },
    { label: 'Cooldown (2 SL ke baad rukna)', pass: !cooldownActive, detail: cooldownActive ? 'aaj 2 SL hit — bot ruka hua hai' : 'cooldown nahi hai' },
    ...(isFutures ? [
      { label: 'Futures data asal hai (funding/mark/OI)', pass: Boolean(finfo), detail: finfo
        ? 'funding ' + (fundingRate !== null ? (fundingRate * 100).toFixed(4) + '%' : '—') + ' · mark $' + fmtPrice(finfo.markPrice)
        : 'Futures data nahi mila — WAIT, Spot data se signal nahi banega' },
      { label: 'Funding direction ke khilaf zyada nahi', pass: !fundingAgainst, detail: fundingRate === null ? 'funding data nahi' : (fundingRate * 100).toFixed(4) + '%' + (fundingAgainst ? ' — bohat zyada khilaf, WAIT' : fundingWarn ? ' — khilaf hai, hoshiyar' : ' — theek hai') },
      { label: 'Leverage coin ki max hadd ke andar', pass: !leverageOverMax, detail: maxLev !== null
        ? settings.leverage + 'x / max ' + maxLev + 'x' + (leverageOverMax ? ' — leverage kam karo' : '')
        : settings.leverage + 'x · max leverage app mein confirm karo' },
      { label: 'Liquidation se pehle mehfooz SL', pass: liq.safe, detail: liq.safe
        ? 'SL ' + (liq.slDistPct * 100).toFixed(2) + '% · est. liquidation ' + (liq.liqDistPct * 100).toFixed(2) + '% door'
        : settings.leverage + 'x par SL liquidation ke qareeb/aage hai — max mehfooz ' + liq.maxSafeLeverage + 'x' },
    ] : [
      { label: 'Spot par trade mumkin hai', pass: !spotShortBlocked, detail: spotShortBlocked
        ? '⚠️ Spot par SELL/short nahi hota — Futures select karo ya WAIT' : 'Spot BUY mumkin hai, leverage/liquidation nahi' },
    ]),
    { label: 'Entry fresh hai (miss nahi hui)', pass: !entryMissed, detail: entryMissed ? 'entry miss ho gayi — trade mat lo' : 'valid ' + validUntil.slice(11, 16) + ' UTC tak' },
    { label: 'Reward ≥ 1:1.5', pass: rr >= 1.5, detail: '1:' + rr.toFixed(2) },
    { label: 'Entry zone within 2× ATR', pass: entryDistAtr <= 2, detail: entryDistAtr.toFixed(2) + '× ATR away' },
    { label: 'Order block / FVG zone (5m/3m)', pass: Boolean(zone), detail: zone ? zone.tf + ' ' + zone.kind : 'None found' },
    { label: 'Pullback into zone', pass: pullback, detail: pullback ? 'zone touch ho gaya' : 'price zone mein nahi aaya' },
    { label: '5m/3m confirmation (BOS/CHoCH/displacement)', pass: Boolean(confirmation), detail: confirmation ? confirmation.tf + ' ' + confirmation.kind : 'entry ka intezar' },
  ];
  const isSignal = checks.every((c) => c.pass);
  const failedReasons = checks.filter((c) => !c.pass).map((c) => c.label + ' (' + c.detail + ')');
  if (!confirmation) {
    failedReasons.push(entryTf === 'unavailable'
      ? 'entry ka intezar: 5m/3m data unavailable — confirmation ke baghair signal nahi'
      : 'entry ka intezar: 5m/3m BOS/CHoCH ya displacement confirmation abhi nahi mila');
  }

  return {
    symbol: coin.symbol, name: coin.name, rank: coin.rank, price,
    change24h: coin.change24h, volume24h: coin.volume24h,
    direction, status: isSignal ? 'SIGNAL' : 'WAIT',
    strength, entry, entryZone, sl, tp1, tp2, rr,
    exchange: settings.exchange, brokerLabel: broker.label,
    marketType: settings.marketType, marketLabel: settings.marketLabel,
    pair: pairFor(settings.exchange, coin.symbol, settings.marketType),
    dataPair: pairFor(settings.exchange, coin.symbol, settings.marketType),
    dataNote: isFutures
      ? broker.label + ' Futures USDT perpetual ki asal candles/funding/OI · Asal liquidation broker app mein confirm karo'
      : broker.label + ' Spot USDT ki asal candles · Spot par leverage/liquidation nahi hota' + (spotShortBlocked ? ' · ⚠️ Spot SELL/short mumkin nahi' : ''),
    leverage: isFutures ? settings.leverage : null,
    marginMode: isFutures ? settings.marginMode : null,
    liquidation: isFutures ? liq.liquidation : null,
    liqDistPct: isFutures ? liq.liqDistPct : null, slDistPct: liq.slDistPct,
    maxSafeLeverage: isFutures ? liq.maxSafeLeverage : null, leverageSafe: isFutures ? liq.safe : true,
    fundingRate, fundingWarn, fundingAgainst,
    nextFundingTime: finfo ? finfo.nextFundingTime : null,
    markPrice: finfo ? finfo.markPrice : null,
    indexPrice: finfo ? finfo.indexPrice : null,
    openInterest: finfo ? finfo.openInterest : null,
    openInterestValue: finfo ? finfo.openInterestValue : null,
    maxLeverage: maxLev,
    spotShortBlocked,
    tradePlan: {
      tp1PartialPct: 50,
      tp1Action: 'TP1 par aadhi position band karo, baqi ka SL entry par le aao (breakeven)',
      tp2Action: 'TP2 par baqi position band karo',
      riskNote: 'Ek trade par account ka 1% se zyada risk mat lo',
    },
    orderChecklist: isFutures ? [
      '1) ' + broker.label + ' app mein Futures kholo, pair ' + pairFor(settings.exchange, coin.symbol, settings.marketType) + ' select karo',
      '2) Margin mode ' + settings.marginMode + ' aur leverage ' + settings.leverage + 'x set karo',
      '3) ' + direction + ' limit order entry zone $' + fmtPrice(entryZone.low) + ' – $' + fmtPrice(entryZone.high) + ' mein lagao',
      '4) SL $' + fmtPrice(sl) + ' foran lagao — SL liquidation ($' + fmtPrice(liq.liquidation) + ' est.) se pehle hai, app mein confirm karo',
      '5) TP1 $' + fmtPrice(tp1) + ' par aadhi position band + SL breakeven, TP2 $' + fmtPrice(tp2) + ' par baqi band',
      '6) Signal valid ' + validUntil.slice(11, 16) + ' UTC tak — price zone se bahar ho to order cancel kar do',
    ] : [
      '1) ' + broker.label + ' app mein Spot kholo, pair ' + pairFor(settings.exchange, coin.symbol, settings.marketType) + ' select karo',
      direction === 'SELL'
        ? '2) ⚠️ Spot par SELL/short nahi hota — ye trade Spot par mat lagao, Futures select karo'
        : '2) BUY limit order entry zone $' + fmtPrice(entryZone.low) + ' – $' + fmtPrice(entryZone.high) + ' mein lagao',
      '3) SL $' + fmtPrice(sl) + ' ka plan rakho (Spot par stop-limit jahan mumkin ho)',
      '4) TP1 $' + fmtPrice(tp1) + ' par aadha becho, TP2 $' + fmtPrice(tp2) + ' par baqi',
      '5) Signal valid ' + validUntil.slice(11, 16) + ' UTC tak — price zone se bahar ho to order cancel kar do',
    ],
    setupTf, setupTrend: trendSetup, orderFlow: flow,
    generatedAt, validUntil, entryMissed, cooldownActive,
    plan: {
      step1Trend: '4H ' + trend4h + ' + 1H ' + trend1h + ' → ' + (allowedDirection || 'WAIT'),
      step2Setup: setupTf + 'm SMC setup: ' + trendSetup + (setupOb ? ', order block' : setupFvg ? ', FVG' : ''),
      step3Entry: entryTf + ' entry: ' + (confirmation ? confirmation.kind : 'confirmation ka intezar') +
        (flowAligned ? ' + order-flow proxy aligned' : ''),
    },
    atr: atr1, positionPct, trend4h, trend1h, trend15m,
    trend, trendDirection, allowedDirection,
    mode: 'Scalping (3m/5m entry)', scalping: true,
    entryTf, entryTfLabel: 'Entry TF: ' + entryTf,
    confirmation, pullback,
    structureEvents: {
      h4: s4.event, h1: s1.event, m15: s15 ? s15.event : null, mSetup: s15 ? s15.event : null,
      m5: Array.isArray(tf.m5) ? structure(tf.m5).event : null,
      m3: Array.isArray(tf.m3) ? structure(tf.m3).event : null,
    },
    zone: zone ? { low: zone.low, high: zone.high, kind: zone.kind, tf: zone.tf } : null,
    checks, reasons, failedReasons,
  };
}

/* ---------------- full market analysis ------------------------------------ */
let runningAnalysis = null;

function prelimScore(coin) {
  const turnover = coin.marketCap > 0 ? coin.volume24h / coin.marketCap : 0;
  return Math.abs(coin.change24h || 0) * 2 + Math.min(turnover, 1) * 20 + Math.max(0, 30 - (coin.rank || 100) * 0.3);
}

async function analyzeOne(coin, settingsInput, marketContext, cooldownActive) {
  const settings = normalizeSettings(settingsInput || {});
  if (coin.listed === false) throw new Error(coin.symbol + ' ' + settings.brokerLabel + ' ' + settings.marketLabel + ' par listed nahi hai — signal nahi ban sakta');
  const ex = settings.exchange;
  const mt = settings.marketType;
  const [h4, h1, mSetup] = await Promise.all([
    fetchCandlesBroker(ex, coin.symbol, 240, 220, mt),
    fetchCandlesBroker(ex, coin.symbol, 60, 220, mt),
    fetchCandlesBroker(ex, coin.symbol, settings.setupTf, 220, mt),
  ]);
  const [m5r, m3r] = await Promise.allSettled([
    fetchCandlesBroker(ex, coin.symbol, 5, 220, mt), fetchCandlesBroker(ex, coin.symbol, 3, 220, mt),
  ]);
  let m5 = m5r.status === 'fulfilled' ? m5r.value : null;
  let m3 = m3r.status === 'fulfilled' ? m3r.value : null;
  if (settings.entryTfPref === '5m') m3 = m3; // dono rakho, label preference dikhata hai
  const entryTf = settings.entryTfPref !== 'auto' ? settings.entryTfPref
    : (m5 && m3 ? '5m/3m' : m5 ? '5m' : m3 ? '3m' : 'unavailable');
  const orderFlow = await fetchOrderFlow(ex, coin.symbol, mt);
  let futuresInfo = null, futuresInfoError = null;
  if (mt === 'futures') {
    try { futuresInfo = await fetchFuturesInfo(ex, coin.symbol); }
    catch (e) { futuresInfoError = e.message; }
  }
  const lastClose = (m5 && m5[m5.length - 1].c) || (m3 && m3[m3.length - 1].c) || coin.price;
  const brokerCoin = { ...coin, price: lastClose };
  const result = analyzeCoinData(brokerCoin,
    { h4, h1, m15: mSetup, mSetup, m5, m3, entryTf },
    { settings, marketContext, cooldownActive, orderFlow, futuresInfo });
  if (!m5 || !m3) {
    result.smallTfError = [
      !m5 ? '5m: ' + (m5r.reason && m5r.reason.message) : null,
      !m3 ? '3m: ' + (m3r.reason && m3r.reason.message) : null,
    ].filter(Boolean).join('; ');
  }
  if (futuresInfoError) result.futuresInfoError = futuresInfoError;
  result.candles = h1.slice(-120);
  return result;
}

async function updateOutcomes() {
  let changed = false;
  const open = db.signals.filter((x) => !x.outcome || x.outcome === 'OPEN').slice(0, 20);
  for (const sig of open) {
    try {
      const candles = await fetchCandlesBroker(sig.exchange || 'binance', sig.symbol, 5, 500, sig.marketType || 'spot');
      const r = outcomeFromCandles(sig, candles);
      if (r.outcome !== 'OPEN' && r.outcome !== sig.outcome) {
        sig.outcome = r.outcome; sig.outcomeAt = r.at; sig.outcomeAmbiguous = r.ambiguous;
        changed = true;
      }
    } catch (e) { /* outcome next check par */ }
  }
  if (changed) saveDb();
  return changed;
}
function cooldownActiveNow() {
  const dayAgo = Date.now() - DAILY_MS;
  const slToday = db.signals.filter((x) => x.outcome === 'SL HIT' &&
    new Date(x.outcomeAt || x.at).getTime() > dayAgo).length;
  return slToday >= 2;
}

async function runAnalysis(settingsInput) {
  const settings = normalizeSettings(settingsInput || {});
  if (runningAnalysis) return runningAnalysis;
  runningAnalysis = (async () => {
    const market = await fetchMarket(true, settings.exchange, settings.marketType);
    const tradable = market.coins.filter((c) => isTradable(c.symbol) && c.listed);
    const up = tradable.filter((c) => (c.change24h || 0) > 0).length;
    const breadth = tradable.length ? Math.round((up / tradable.length) * 100) : 0;
    const btc = market.coins.find((c) => c.symbol === 'BTC');
    const fg = market.fearGreed ? market.fearGreed.value : null;
    let regime = 'Neutral';
    if (breadth >= 60 && (btc ? btc.change24h >= 0 : true)) regime = 'Risk-on';
    else if (breadth <= 40 || (fg !== null && fg <= 25)) regime = 'Risk-off';

    const ranked = [...tradable].sort((a, b) => prelimScore(b) - prelimScore(a));
    const candidates = [];
    const seen = new Set();
    for (const c of ranked) {
      if (candidates.length >= 12) break;
      candidates.push(c); seen.add(c.symbol);
    }
    for (const sym of ['BTC', 'ETH']) {
      const c = tradable.find((x) => x.symbol === sym);
      if (c && !seen.has(sym)) { candidates.push(c); seen.add(sym); }
    }

    const analyzed = [], errors = [];
    await updateOutcomes();
    const marketContext = { btcChange24h: btc ? btc.change24h : null, breadth };
    const cooldown = cooldownActiveNow();
    for (let i = 0; i < candidates.length; i += 2) {
      const batch = candidates.slice(i, i + 2);
      const settled = await Promise.allSettled(batch.map((c) => analyzeOne(c, settings, marketContext, cooldown)));
      settled.forEach((r, idx) => {
        if (r.status === 'fulfilled') analyzed.push(r.value);
        else errors.push({ symbol: batch[idx].symbol, error: r.reason.message });
      });
      if (i + 2 < candidates.length) await sleep(700);
    }
    if (!analyzed.length) {
      throw new Error('Could not analyze any candidate coin. ' + (errors[0] ? errors[0].symbol + ': ' + errors[0].error : ''));
    }
    analyzed.sort((a, b) => {
      if ((a.status === 'SIGNAL') !== (b.status === 'SIGNAL')) return a.status === 'SIGNAL' ? -1 : 1;
      return b.strength - a.strength;
    });
    const pick = analyzed[0];

    const analyzedSymbols = new Set(analyzed.map((a) => a.symbol));
    const errorSymbols = new Set(errors.map((e) => e.symbol));
    const scanList = ranked.slice(0, 40).map((c) => ({
      rank: c.rank, symbol: c.symbol, name: c.name, price: c.price,
      change24h: c.change24h, volume24h: c.volume24h,
      prelimScore: Math.round(prelimScore(c)),
      tag: analyzedSymbols.has(c.symbol) ? 'SMC ✓' : errorSymbols.has(c.symbol) ? 'no pair' : '',
    }));

    const performance = {};
    for (const sig of db.signals) {
      const k = (sig.exchange || 'binance') + '|' + (sig.marketType || 'spot');
      if (!performance[k]) performance[k] = { exchange: sig.exchange || 'binance', marketType: sig.marketType || 'spot', total: 0, tp: 0, sl: 0, open: 0, winRate: null };
      const g = performance[k]; g.total += 1;
      if (sig.outcome && sig.outcome.indexOf('TP') === 0) g.tp += 1;
      else if (sig.outcome === 'SL HIT') g.sl += 1;
      else g.open += 1;
    }
    for (const g of Object.values(performance)) {
      const closed = g.tp + g.sl;
      g.winRate = closed ? Math.round((g.tp / closed) * 100) : null;
    }
    const snapshot = {
      at: new Date().toISOString(),
      version: VERSION, settings, settingsKey: settingsKey(settings),
      cooldownActive: cooldown,
      source: market.source,
      market: {
        regime, breadth, scannedCount: market.coins.length, tradableCount: tradable.length,
        btcPrice: btc ? btc.price : null, btcChange24h: btc ? btc.change24h : null,
        btcDominance: market.btcDominance,
        fearGreed: market.fearGreed,
        topMover: ranked[0] ? { symbol: ranked[0].symbol, change24h: ranked[0].change24h } : null,
      },
      pick, performance,
      candidates: analyzed.map(({ candles, ...rest }) => rest),
      scanList,
      errors,
    };

    if (pick.status === 'SIGNAL') {
      const dupe = db.signals.some((s) =>
        s.symbol === pick.symbol && s.direction === pick.direction && (s.exchange || 'binance') === pick.exchange &&
        (s.marketType || 'spot') === pick.marketType &&
        Math.abs(s.entry - pick.entry) / pick.entry < 0.001 &&
        Date.now() - new Date(s.at).getTime() < DAILY_MS);
      if (!dupe) {
        db.signals.unshift({
          at: snapshot.at, symbol: pick.symbol, direction: pick.direction,
          entry: pick.entry, sl: pick.sl, tp1: pick.tp1, tp2: pick.tp2,
          strength: pick.strength, rr: pick.rr, outcome: 'OPEN',
          exchange: pick.exchange, marketType: pick.marketType, pair: pick.pair, leverage: pick.leverage,
          marginMode: pick.marginMode, liquidation: pick.liquidation, fundingRate: pick.fundingRate,
          validUntil: pick.validUntil, setupTf: pick.setupTf,
        });
        db.signals = db.signals.slice(0, 100);
      }
    }
    db.snapshot = snapshot;
    saveDb();
    return snapshot;
  })();
  try { return await runningAnalysis; }
  finally { runningAnalysis = null; }
}

async function analyzeCoinBySymbol(symbol, settingsInput) {
  const settings = normalizeSettings(settingsInput || {});
  const clean = String(symbol || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!clean) throw new Error('Give a coin symbol, e.g. BTC');
  const market = await fetchMarket(false, settings.exchange, settings.marketType);
  const coin = market.coins.find((c) => c.symbol === clean);
  if (!coin) throw new Error(clean + ' was not found in the top-100 market scan.');
  if (!coin.listed) throw new Error(clean + ' ' + settings.brokerLabel + ' ' + settings.marketLabel + ' par listed nahi hai — is broker/market par signal nahi ban sakta');
  const tradable = market.coins.filter((c) => isTradable(c.symbol) && c.listed);
  const breadth = tradable.length ? Math.round((tradable.filter((c) => (c.change24h || 0) > 0).length / tradable.length) * 100) : 0;
  const btc = market.coins.find((c) => c.symbol === 'BTC');
  await updateOutcomes();
  return analyzeOne(coin, settings, { btcChange24h: btc ? btc.change24h : null, breadth }, cooldownActiveNow());
}

/* ---------------- Telegram bot (same engine, same strict rules) ---------- */
const telegramBot = createTelegramBot({
  runAnalysis: () => runAnalysis(normalizeSettings({})),
  analyzeCoin: (symbol) => analyzeCoinBySymbol(symbol, normalizeSettings({})),
  getSettings: () => normalizeSettings({}),
  getSnapshot: () => db.snapshot,
  getHistory: () => db.signals,
  fmtPrice,
  getState: () => db.telegram,
  saveState: (state) => { db.telegram = state; saveDb(); },
});

/* ---------------- HTTP server --------------------------------------------- */
const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8', '.webmanifest': 'application/manifest+json; charset=utf-8', '.txt': 'text/plain; charset=utf-8', '.xml': 'application/xml; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };

function securityHeaders(res) {
  res.setHeader('x-content-type-options', 'nosniff');
  res.setHeader('x-frame-options', 'DENY');
  res.setHeader('referrer-policy', 'strict-origin-when-cross-origin');
  res.setHeader('permissions-policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('cross-origin-opener-policy', 'same-origin');
  // Inline CSS/JS frontend: allow inline, block everything external.
  res.setHeader('content-security-policy',
    "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; " +
    "img-src 'self' data:; connect-src 'self'; font-src 'self'; manifest-src 'self'; " +
    "frame-ancestors 'none'; base-uri 'self'; form-action 'self'");
}
function sendJson(res, status, obj, extraHeaders) {
  const body = JSON.stringify(obj);
  securityHeaders(res);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...(extraHeaders || {}) });
  res.end(body);
}
function clientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (fwd) return String(fwd).split(',')[0].trim();
  return (req.socket && req.socket.remoteAddress) || 'unknown';
}
// Per-IP cooldown so public visitors cannot hammer upstream market APIs.
const lastAnalyzeByIp = new Map();
function analyzeRateLimited(req) {
  const ip = clientIp(req);
  const now = Date.now();
  const last = lastAnalyzeByIp.get(ip) || 0;
  const waitMs = ANALYZE_COOLDOWN_MS - (now - last);
  if (waitMs > 0) return Math.ceil(waitMs / 1000);
  lastAnalyzeByIp.set(ip, now);
  if (lastAnalyzeByIp.size > 5000) { // keep the map from growing forever
    for (const [k, v] of lastAnalyzeByIp) if (now - v > ANALYZE_COOLDOWN_MS) lastAnalyzeByIp.delete(k);
  }
  return 0;
}

const server = http.createServer(async (req, res) => {
  let url;
  try { url = new URL(req.url, 'http://localhost'); }
  catch (e) { return sendJson(res, 400, { error: 'Bad request' }); }
  try {
    if (url.pathname === '/healthz') {
      return sendJson(res, 200, {
        ok: true, status: 'ok', service: 'ai-trading-bot-website', version: VERSION,
        settings: normalizeSettings({}),
        uptimeSeconds: Math.round(process.uptime()),
        snapshotAt: db.snapshot ? db.snapshot.at : null,
        telegram: { enabled: telegramBot.enabled, alerts: telegramBot.alertsEnabled },
      });
    }
    const querySettings = normalizeSettings(Object.fromEntries(url.searchParams.entries()));
    if (url.pathname === '/api/dashboard') {
      const stale = !db.snapshot || db.snapshot.settingsKey !== settingsKey(querySettings) ||
        Date.now() - new Date(db.snapshot.at).getTime() > STALE_MS;
      if (stale) {
        try { await runAnalysis(querySettings); }
        catch (e) {
          if (!db.snapshot) return sendJson(res, 502, { error: e.message });
          return sendJson(res, 200, { snapshot: db.snapshot, history: db.signals, warning: 'Refresh failed: ' + e.message });
        }
      }
      return sendJson(res, 200, { snapshot: db.snapshot, history: db.signals });
    }
    if (url.pathname === '/api/analyze') {
      if (req.method !== 'POST') return sendJson(res, 405, { error: 'Use POST' }, { allow: 'POST' });
      const retryAfter = analyzeRateLimited(req);
      if (retryAfter > 0) {
        return sendJson(res, 429,
          { error: 'Please wait ' + retryAfter + 's before running a new analysis. The last signal is still shown below.' },
          { 'retry-after': String(retryAfter) });
      }
      let body = {};
      try {
        const chunks = [];
        for await (const ch of req) chunks.push(ch);
        if (chunks.length) body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      } catch (e) { body = {}; }
      const snapshot = await runAnalysis(normalizeSettings(body.settings || body));
      return sendJson(res, 200, { snapshot, history: db.signals });
    }
    if (url.pathname === '/api/analyze-coin') {
      const symbol = String(url.searchParams.get('symbol') || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
      if (!symbol) return sendJson(res, 400, { error: 'Give a coin symbol, e.g. ?symbol=BTC' });
      try {
        const result = await analyzeCoinBySymbol(symbol, querySettings);
        return sendJson(res, 200, { result });
      } catch (e) {
        const status = /not found in the top-100|listed nahi/.test(e.message) ? 404 : 502;
        return sendJson(res, status, { error: e.message });
      }
    }
    if (url.pathname === '/api/history') {
      return sendJson(res, 200, { history: db.signals });
    }
    if (url.pathname.startsWith('/api/')) return sendJson(res, 404, { error: 'Unknown API endpoint' });

    let pathname;
    try { pathname = decodeURIComponent(url.pathname); }
    catch (e) { return sendJson(res, 400, { error: 'Bad request' }); }
    // Whitelist only: in the flat GitHub-upload layout the dashboard sits in
    // the repo root next to server.js, so never serve arbitrary root files
    // (server code, package.json, render.yaml, .env must stay private).
    const STATIC_FILES = {
      '/': 'index.html',
      '/index.html': 'index.html',
      '/robots.txt': 'robots.txt',
      '/favicon.svg': 'favicon.svg',
      '/favicon.png': 'favicon.png',
      '/icon.jpg': 'icon.jpg',
      '/manifest.webmanifest': 'manifest.webmanifest',
    };
    const staticName = STATIC_FILES[pathname];
    let filePath = null;
    let stat = null;
    if (staticName) {
      // Prefer public/<file> (original layout), fall back to ./<file> (flat).
      for (const candidate of [path.join(PUBLIC_DIR, staticName), path.join(ROOT, staticName)]) {
        try {
          const st = fs.statSync(candidate);
          if (st.isFile()) { filePath = candidate; stat = st; break; }
        } catch (e) { /* try next candidate */ }
      }
    }
    if (!stat && (pathname === '/icon.jpg' || pathname === '/favicon.png')) {
      // Embedded fallback so the JBK icon works even if the binary files
      // were not uploaded to the repo (GitHub text push cannot carry them).
      const EMBEDDED_ICON_JPG = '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';
      const EMBEDDED_FAVICON_PNG = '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';
      const buf = Buffer.from(pathname === '/icon.jpg' ? EMBEDDED_ICON_JPG : EMBEDDED_FAVICON_PNG, 'base64');
      securityHeaders(res);
      res.writeHead(200, { 'content-type': pathname === '/icon.jpg' ? 'image/jpeg' : 'image/png', 'content-length': buf.length, 'cache-control': 'public, max-age=86400' });
      return res.end(req.method === 'HEAD' ? undefined : buf);
    }
    if (!stat) {
      securityHeaders(res);
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      return res.end('Not found');
    }
    const ext = path.extname(filePath).toLowerCase();
    securityHeaders(res);
    res.writeHead(200, {
      'content-type': MIME[ext] || 'application/octet-stream',
      'content-length': stat.size,
      'cache-control': ext === '.html' ? 'no-cache' : 'public, max-age=86400',
    });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(filePath).pipe(res);
  } catch (e) {
    if (!res.headersSent) sendJson(res, 502, { error: e.message || 'Something went wrong' });
    else res.end();
  }
});

let dailyTimer = null;
if (require.main === module) {
  server.listen(PORT, HOST, () => {
    console.log('AI Trading Bot website listening on http://' + HOST + ':' + PORT + ' (' + NODE_ENV + ')');
    console.log('Health check: /healthz · Signals only — educational, not financial advice.');
    telegramBot.start();
  });
  // Scheduled daily refresh: check hourly, re-run if snapshot is a day old.
  dailyTimer = setInterval(() => {
    const age = db.snapshot ? Date.now() - new Date(db.snapshot.at).getTime() : Infinity;
    if (age > DAILY_MS) runAnalysis().catch((e) => console.error('Daily refresh failed:', e.message));
  }, 60 * 60 * 1000);

  let shuttingDown = false;
  const shutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(signal + ' received, shutting down gracefully…');
    if (dailyTimer) clearInterval(dailyTimer);
    telegramBot.stop();
    saveDb();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 10000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

module.exports = { fmtPrice, analyzeCoinData, analyzeCoinBySymbol, atr, structure, strictTrend, aggregateCandles, smallTfConfirmation, isTradable, telegramBot, normalizeSettings, liquidationPlan, outcomeFromCandles, fetchCandlesBroker, fetchFuturesInfo, fetchMarket, VERSION };
