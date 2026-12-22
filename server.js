'use strict';
/*
 * AI Trading Bot — standalone website + Telegram bot server
 * (no dependencies, Node 18+). One process, one deployment.
 * Signals only. No auto-trading, no order placement, no exchange API keys.
 * Telegram token (optional) comes only from TELEGRAM_BOT_TOKEN env var.
 * Scalping mode: trend first on 4H+1H (HH/HL = uptrend, only BUY;
 * LH/LL = downtrend, only SELL; sideways/conflict = WAIT, never
 * counter-trend), entry on 5m (primary) / 3m (confirmation) after a
 * pullback into an order block / FVG zone. Kraken has no 3m interval,
 * so real 1m candles are aggregated into 3m; Binance fallback has 3m.
 * Market data: CoinGecko + Kraken public APIs, alternative.me Fear & Greed.
 * If CoinGecko/Kraken are unavailable, falls back to Binance public data.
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

async function fetchMarket(force = false) {
  if (!force && marketCache.coins.length && Date.now() - marketCache.at < 5 * 60 * 1000) return marketCache;
  let market;
  try { market = await fetchMarketCoinGecko(); }
  catch (e1) {
    try { market = await fetchMarketBinance(); }
    catch (e2) { throw new Error('Live market data unavailable (' + e1.message + '; fallback: ' + e2.message + '). Check the server internet connection and try again.'); }
  }
  market.fearGreed = await fetchFearGreed();
  market.at = Date.now();
  marketCache = market;
  return market;
}

/* ---------------- candles ------------------------------------------------- */
const KRAKEN_SYMBOL = { BTC: 'XBT', DOGE: 'XDG' };
let krakenPairs = null;
async function getKrakenPairs() {
  if (krakenPairs) return krakenPairs;
  const j = await fetchJson('https://api.kraken.com/0/public/AssetPairs');
  if (j.error && j.error.length) throw new Error('Kraken: ' + j.error.join(', '));
  krakenPairs = new Map();
  for (const key of Object.keys(j.result || {})) {
    const p = j.result[key];
    if (p && p.altname) krakenPairs.set(p.altname.toUpperCase(), key);
  }
  return krakenPairs;
}
async function fetchCandlesKraken(symbol, intervalMin) {
  const pairs = await getKrakenPairs();
  const base = KRAKEN_SYMBOL[symbol] || symbol;
  const pair = pairs.get(base + 'USD') || pairs.get(base + 'USDT');
  if (!pair) throw new Error('No Kraken USD pair for ' + symbol);
  const j = await fetchJson('https://api.kraken.com/0/public/OHLC?pair=' + encodeURIComponent(pair) + '&interval=' + intervalMin);
  if (j.error && j.error.length) throw new Error('Kraken: ' + j.error.join(', '));
  const rows = j.result && j.result[Object.keys(j.result).find((k) => k !== 'last')];
  if (!Array.isArray(rows) || rows.length < 30) throw new Error('Not enough Kraken candles for ' + symbol);
  return rows.map((r) => ({ t: r[0] * 1000, o: +r[1], h: +r[2], l: +r[3], c: +r[4], v: +r[6] }));
}
async function fetchCandlesBinance(symbol, intervalMin) {
  const interval = { 1: '1m', 3: '3m', 5: '5m', 15: '15m', 60: '1h', 240: '4h' }[intervalMin] || '15m';
  const rows = await fetchJson('https://data-api.binance.vision/api/v3/klines?symbol=' + symbol + 'USDT&interval=' + interval + '&limit=200');
  if (!Array.isArray(rows) || rows.length < 30) throw new Error('Not enough Binance candles for ' + symbol);
  return rows.map((r) => ({ t: r[0], o: +r[1], h: +r[2], l: +r[3], c: +r[4], v: +r[5] }));
}
function aggregateCandles(candles, minutes) {
  // Aggregate real smaller candles into a bigger timeframe (1m -> 3m).
  // Kraken has no 3m interval (interval=3 is invalid; 1 and 5 work), so
  // 3m candles are built from real 1m candles — never fabricated.
  // Incomplete buckets (e.g. the currently forming 3m candle) are dropped.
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
  return [...buckets.values()]
    .filter((b) => b.n >= minutes)
    .sort((a, b) => a.t - b.t)
    .map(({ n, ...rest }) => rest);
}
async function fetchCandles(coin, intervalMin) {
  // Price-match guard: candle close must roughly match the market price,
  // otherwise the symbol is probably a different coin (ticker collision).
  const guard = (candles) => {
    const last = candles[candles.length - 1].c;
    if (coin.price > 0 && Math.abs(last - coin.price) / coin.price > 0.05) {
      throw new Error('Price mismatch for ' + coin.symbol + ' (market $' + fmtPrice(coin.price) + ' vs candles $' + fmtPrice(last) + ') — skipped to avoid wrong-coin analysis');
    }
    return candles;
  };
  if (intervalMin === 3) {
    // No Kraken 3m: aggregate real Kraken 1m candles into 3m.
    // Binance fallback can fetch native 3m directly.
    try {
      const m3 = aggregateCandles(await fetchCandlesKraken(coin.symbol, 1), 3);
      if (m3.length < 30) throw new Error('Not enough aggregated 3m candles for ' + coin.symbol);
      return guard(m3);
    } catch (e1) {
      try { return guard(await fetchCandlesBinance(coin.symbol, 3)); }
      catch (e2) { throw new Error(e2.message || e1.message); }
    }
  }
  try { return guard(await fetchCandlesKraken(coin.symbol, intervalMin)); }
  catch (e1) {
    try { return guard(await fetchCandlesBinance(coin.symbol, intervalMin)); }
    catch (e2) { throw new Error(e2.message || e1.message); }
  }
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

function analyzeCoinData(coin, tf, opts = {}) {
  // Scalping: trend first (4H+1H), entry on 5m/3m after pullback into an
  // OB/FVG zone + BOS/CHoCH/displacement confirmation. Never counter-trend.
  // tf: { h4, h1, m15, m5, m3, entryTf } — m15/m5/m3 may be null when that
  // timeframe's data is unavailable (then: honest WAIT, actual TF labelled).
  const price = coin.price;
  const trend4h = strictTrend(tf.h4);
  const trend1h = strictTrend(tf.h1);
  const s4 = structure(tf.h4), s1 = structure(tf.h1);
  const s15 = Array.isArray(tf.m15) && tf.m15.length >= 10 ? structure(tf.m15) : null;
  const trend15m = s15 ? s15.trend : 'unavailable';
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
  if (s15 && s15.trend === dirTrend) { strength += 10; reasons.push('15m structure agrees (' + s15.trend + (s15.event ? ', ' + s15.event : '') + ')'); }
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
  if (direction === 'BUY') {
    sl = zone ? Math.min(zone.low - 0.25 * atr5, entry - 0.5 * atr5) : entry - 0.5 * atr1;
    const risk = entry - sl;
    const targets = poolHighs.filter((p) => p >= entry + 1.5 * risk).sort((a, b) => a - b);
    tp1 = targets.length && targets[0] <= entry + 6 * risk ? targets[0] : entry + 1.8 * risk;
    const further = targets.filter((p) => p > tp1 + 0.5 * risk && p <= entry + 8 * risk);
    tp2 = further.length ? further[0] : Math.max(entry + 3 * risk, tp1 + 0.5 * risk);
  } else {
    sl = zone ? Math.max(zone.high + 0.25 * atr5, entry + 0.5 * atr5) : entry + 0.5 * atr1;
    const risk = sl - entry;
    const targets = poolLows.filter((p) => p <= entry - 1.5 * risk).sort((a, b) => b - a);
    tp1 = targets.length && targets[0] >= entry - 6 * risk ? targets[0] : entry - 1.8 * risk;
    const further = targets.filter((p) => p < tp1 - 0.5 * risk && p >= entry - 8 * risk);
    tp2 = further.length ? further[0] : Math.min(entry - 3 * risk, tp1 - 0.5 * risk);
  }
  const riskDist = Math.abs(entry - sl);
  const rr = riskDist > 0 ? Math.abs(tp1 - entry) / riskDist : 0;
  const entryDistAtr = atr1 > 0 ? Math.abs(price - entry) / atr1 : 99;

  const checks = [
    { label: 'Trend first: 4H+1H agree (HH/HL ya LH/LL)', pass: Boolean(allowedDirection), detail: trend },
    { label: 'Counter-trend blocked', pass: !counterTrend, detail: allowedDirection ? 'sirf ' + allowedDirection : 'sideways/conflict — WAIT' },
    { label: 'Strength ≥ 72/100', pass: strength >= 72, detail: strength + '/100' },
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
    atr: atr1, positionPct, trend4h, trend1h, trend15m,
    trend, trendDirection, allowedDirection,
    mode: 'Scalping (3m/5m entry)', scalping: true,
    entryTf, entryTfLabel: 'Entry TF: ' + entryTf,
    confirmation, pullback,
    structureEvents: {
      h4: s4.event, h1: s1.event, m15: s15 ? s15.event : null,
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

async function analyzeOne(coin) {
  const [h4, h1] = await Promise.all([fetchCandles(coin, 240), fetchCandles(coin, 60)]);
  // Small timeframes: if 5m/3m data is unavailable the coin honestly
  // becomes WAIT (entry ka intezar) with the actual Entry TF labelled —
  // candles are never fabricated to fill the gap.
  const [m15r, m5r, m3r] = await Promise.allSettled([
    fetchCandles(coin, 15), fetchCandles(coin, 5), fetchCandles(coin, 3),
  ]);
  const m15 = m15r.status === 'fulfilled' ? m15r.value : null;
  const m5 = m5r.status === 'fulfilled' ? m5r.value : null;
  const m3 = m3r.status === 'fulfilled' ? m3r.value : null;
  const entryTf = m5 && m3 ? '5m/3m' : m5 ? '5m' : m3 ? '3m' : 'unavailable';
  const result = analyzeCoinData(coin, { h4, h1, m15, m5, m3, entryTf });
  if (!m5 || !m3) {
    result.smallTfError = [
      !m5 ? '5m: ' + (m5r.reason && m5r.reason.message) : null,
      !m3 ? '3m: ' + (m3r.reason && m3r.reason.message) : null,
    ].filter(Boolean).join('; ');
  }
  result.candles = h1.slice(-120);
  return result;
}

function updateOutcomes(coins) {
  const bySymbol = new Map(coins.map((c) => [c.symbol, c.price]));
  let changed = false;
  for (const s of db.signals) {
    if (s.outcome && s.outcome !== 'OPEN') continue;
    const price = bySymbol.get(s.symbol);
    if (!isFinite(price)) continue;
    let outcome = 'OPEN';
    if (s.direction === 'BUY') {
      if (price <= s.sl) outcome = 'SL HIT';
      else if (price >= s.tp2) outcome = 'TP2 HIT';
      else if (price >= s.tp1) outcome = 'TP1 HIT';
    } else {
      if (price >= s.sl) outcome = 'SL HIT';
      else if (price <= s.tp2) outcome = 'TP2 HIT';
      else if (price <= s.tp1) outcome = 'TP1 HIT';
    }
    if (outcome !== s.outcome) { s.outcome = outcome; s.outcomeAt = new Date().toISOString(); changed = true; }
  }
  if (changed) saveDb();
}

async function runAnalysis() {
  if (runningAnalysis) return runningAnalysis;
  runningAnalysis = (async () => {
    const market = await fetchMarket(true);
    const tradable = market.coins.filter((c) => isTradable(c.symbol));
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
    for (let i = 0; i < candidates.length; i += 3) {
      const batch = candidates.slice(i, i + 3);
      const settled = await Promise.allSettled(batch.map((c) => analyzeOne(c)));
      settled.forEach((r, idx) => {
        if (r.status === 'fulfilled') analyzed.push(r.value);
        else errors.push({ symbol: batch[idx].symbol, error: r.reason.message });
      });
      if (i + 3 < candidates.length) await sleep(400);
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

    const snapshot = {
      at: new Date().toISOString(),
      source: market.source,
      market: {
        regime, breadth, scannedCount: market.coins.length, tradableCount: tradable.length,
        btcPrice: btc ? btc.price : null, btcChange24h: btc ? btc.change24h : null,
        btcDominance: market.btcDominance,
        fearGreed: market.fearGreed,
        topMover: ranked[0] ? { symbol: ranked[0].symbol, change24h: ranked[0].change24h } : null,
      },
      pick,
      candidates: analyzed.map(({ candles, ...rest }) => rest),
      scanList,
      errors,
    };

    updateOutcomes(market.coins);
    if (pick.status === 'SIGNAL') {
      const dupe = db.signals.some((s) =>
        s.symbol === pick.symbol && s.direction === pick.direction &&
        Math.abs(s.entry - pick.entry) / pick.entry < 0.001 &&
        Date.now() - new Date(s.at).getTime() < DAILY_MS);
      if (!dupe) {
        db.signals.unshift({
          at: snapshot.at, symbol: pick.symbol, direction: pick.direction,
          entry: pick.entry, sl: pick.sl, tp1: pick.tp1, tp2: pick.tp2,
          strength: pick.strength, rr: pick.rr, outcome: 'OPEN',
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

async function analyzeCoinBySymbol(symbol) {
  const clean = String(symbol || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!clean) throw new Error('Give a coin symbol, e.g. BTC');
  const market = await fetchMarket(false);
  const coin = market.coins.find((c) => c.symbol === clean);
  if (!coin) throw new Error(clean + ' was not found in the top-100 market scan.');
  return analyzeOne(coin);
}

/* ---------------- Telegram bot (same engine, same strict rules) ---------- */
const telegramBot = createTelegramBot({
  runAnalysis,
  analyzeCoin: analyzeCoinBySymbol,
  getSnapshot: () => db.snapshot,
  getHistory: () => db.signals,
  fmtPrice,
  getState: () => db.telegram,
  saveState: (state) => { db.telegram = state; saveDb(); },
});

/* ---------------- HTTP server --------------------------------------------- */
const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8', '.webmanifest': 'application/manifest+json; charset=utf-8', '.txt': 'text/plain; charset=utf-8', '.xml': 'application/xml; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };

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
        ok: true, status: 'ok', service: 'ai-trading-bot-website',
        uptimeSeconds: Math.round(process.uptime()),
        snapshotAt: db.snapshot ? db.snapshot.at : null,
        telegram: { enabled: telegramBot.enabled, alerts: telegramBot.alertsEnabled },
      });
    }
    if (url.pathname === '/api/dashboard') {
      const stale = !db.snapshot || Date.now() - new Date(db.snapshot.at).getTime() > STALE_MS;
      if (stale) {
        try { await runAnalysis(); }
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
      const snapshot = await runAnalysis();
      return sendJson(res, 200, { snapshot, history: db.signals });
    }
    if (url.pathname === '/api/analyze-coin') {
      const symbol = String(url.searchParams.get('symbol') || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
      if (!symbol) return sendJson(res, 400, { error: 'Give a coin symbol, e.g. ?symbol=BTC' });
      try {
        const result = await analyzeCoinBySymbol(symbol);
        return sendJson(res, 200, { result });
      } catch (e) {
        const status = /not found in the top-100/.test(e.message) ? 404 : 502;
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

module.exports = { fmtPrice, analyzeCoinData, analyzeCoinBySymbol, atr, structure, strictTrend, aggregateCandles, smallTfConfirmation, isTradable, telegramBot };
