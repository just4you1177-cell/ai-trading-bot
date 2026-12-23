'use strict';
/*
 * Telegram bot for the AI Trading Bot website (zero dependencies, Node 18+).
 * Same SMC engine and strict signal rules as the website — "same to same".
 * Scalping: trend first 4H+1H (only with-trend BUY/SELL, sideways = WAIT),
 * entry on 5m/3m after pullback into OB/FVG + confirmation.
 * Signals only. No auto-trading, no order placement.
 *
 * Security: the bot token is read ONLY from the TELEGRAM_BOT_TOKEN
 * environment variable. It is never logged, never written to disk, and
 * never included in error messages. Set it in your hosting panel
 * (e.g. Render → Environment), never in code or in chat.
 */

const DEFAULT_API_BASE = 'https://api.telegram.org';
const COMMAND_COOLDOWN_MS = 30000;          // per-chat wait between heavy commands
const ALERT_DEDUPE_MS = 6 * 60 * 60 * 1000; // don't re-alert same setup for 6h
const ALERT_ENTRY_TOLERANCE = 0.005;        // entry within 0.5% = same setup

/* ---------------- formatting helpers (pure, unit-testable) --------------- */
function esc(value) {
  return String(value === null || value === undefined ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function parseCommand(text) {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (!trimmed.startsWith('/')) return null;
  const parts = trimmed.split(/\s+/);
  const raw = parts[0].slice(1).toLowerCase();
  const command = raw.split('@')[0]; // strip @BotUsername in groups
  if (!command) return null;
  return { command, args: parts.slice(1) };
}

function fmtTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  return isNaN(d.getTime()) ? String(iso) : d.toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
}

function formatSignal(pick, fmtPrice, opts = {}) {
  const isSignal = pick.status === 'SIGNAL';
  const arrow = pick.direction === 'BUY' ? '🟢' : '🔴';
  const title = opts.alert
    ? '🚨 <b>NEW SIGNAL — ' + esc(pick.symbol) + ' ' + esc(pick.direction) + '</b>'
    : arrow + ' <b>' + esc(pick.symbol) + ' — ' + (isSignal ? esc(pick.direction) : 'WAIT') + '</b>' +
      (isSignal ? '' : ' <i>(setup direction: ' + esc(pick.direction) + ')</i>');
  const trendLabel = pick.trend ||
    ('4H ' + (pick.trend4h || '—') + ', 1H ' + (pick.trend1h || '—'));
  const entryTf = pick.entryTf || '5m/3m';
  const isFutures = pick.marketType !== 'spot';
  const brokerLine = pick.brokerLabel
    ? '🏦 Broker: <b>' + esc(pick.brokerLabel) + ' ' + (isFutures ? 'Futures' : 'Spot') + '</b> · Pair: <b>' + esc(pick.pair || pick.symbol) + '</b>' +
      (isFutures ? ' · Leverage: <b>' + esc(pick.leverage || '—') + 'x</b> ' + esc(pick.marginMode || '') : ' · leverage/liquidation nahi')
    : null;
  const fundingLine = isFutures && isFinite(pick.fundingRate)
    ? '💸 Funding: <b>' + (pick.fundingRate * 100).toFixed(4) + '%</b>' +
      (pick.nextFundingTime ? ' · next funding ' + esc(fmtTime(new Date(pick.nextFundingTime).toISOString())) : '') +
      (isFinite(pick.markPrice) ? ' · Mark $' + fmtPrice(pick.markPrice) : '') +
      (isFinite(pick.indexPrice) ? ' · Index $' + fmtPrice(pick.indexPrice) : '') +
      (isFinite(pick.openInterestValue) ? ' · OI $' + Math.round(pick.openInterestValue).toLocaleString('en-US') : '') +
      (isFinite(pick.maxLeverage) ? ' · Max leverage ' + esc(pick.maxLeverage) + 'x' : '')
    : null;
  const lines = [
    title,
    '⚡ <b>Scalping (3m/5m entry)</b>',
    ...(brokerLine ? [brokerLine] : []),
    ...(fundingLine ? [fundingLine] : []),
    ...(pick.spotShortBlocked ? ['⚠️ <b>Spot par SELL/short nahi hota</b> — ye trade Spot par mat lagao, Futures select karo'] : []),
    ...(pick.plan ? ['1️⃣ Trend: ' + esc(pick.plan.step1Trend), '2️⃣ Setup: ' + esc(pick.plan.step2Setup), '3️⃣ Entry: ' + esc(pick.plan.step3Entry)] : []),
    'Trend: <b>' + esc(trendLabel) + '</b>',
    'Entry TF: <b>' + esc(entryTf) + '</b>',
    'Strength: <b>' + esc(pick.strength) + '/100</b> · R:R <b>1:' + Number(pick.rr || 0).toFixed(2) + '</b>',
    'Price: $' + fmtPrice(pick.price) +
      (isFinite(pick.change24h) ? ' (' + (pick.change24h >= 0 ? '+' : '') + Number(pick.change24h).toFixed(2) + '% 24h)' : ''),
    '',
    '🎯 Entry: <b>$' + fmtPrice(pick.entry) + '</b>',
  ];
  if (pick.entryZone && pick.entryZone.low !== pick.entryZone.high) {
    lines.push('Entry zone: $' + fmtPrice(pick.entryZone.low) + ' – $' + fmtPrice(pick.entryZone.high));
  }
  lines.push(
    '🛑 SL: <b>$' + fmtPrice(pick.sl) + '</b>' + (isFinite(pick.slDistPct) ? ' (' + (pick.slDistPct * 100).toFixed(2) + '% door)' : ''),
    '✅ TP1: <b>$' + fmtPrice(pick.tp1) + '</b>',
    '✅ TP2: <b>$' + fmtPrice(pick.tp2) + '</b>',
    ...(isFutures && isFinite(pick.liquidation) ? ['💥 Est. liquidation: <b>$' + fmtPrice(pick.liquidation) + '</b>' +
      (isFinite(pick.liqDistPct) ? ' (' + (pick.liqDistPct * 100).toFixed(2) + '% door)' : '') +
      ' · Max mehfooz leverage: <b>' + esc(pick.maxSafeLeverage || '—') + 'x</b>'] : []),
    ...(pick.dataNote ? ['<i>' + esc(pick.dataNote) + '</i>'] : []),
    ...(pick.validUntil ? ['⏰ Signal valid: ' + esc(fmtTime(pick.validUntil)) + ' tak — price entry zone se bahar ho to trade mat lo'] : [])
  );
  if (pick.tradePlan) {
    lines.push('🎯 Plan: TP1 par aadhi position band karo, SL breakeven par le aao; TP2 par baqi band. Ek trade par 1% se zyada risk mat lo.');
  }
  if (Array.isArray(pick.orderChecklist) && pick.orderChecklist.length) {
    lines.push('', '<b>📋 Order checklist:</b>');
    for (const step of pick.orderChecklist) lines.push(esc(step));
  }
  if (Array.isArray(pick.reasons) && pick.reasons.length) {
    lines.push('', '<b>SMC confluence:</b>');
    for (const r of pick.reasons) lines.push('• ' + esc(r));
  }
  if (!isSignal && Array.isArray(pick.failedReasons) && pick.failedReasons.length) {
    lines.push('', '<b>Why WAIT (strict rules not passed):</b>');
    for (const r of pick.failedReasons) lines.push('• ' + esc(r));
  }
  lines.push('', '🕒 ' + fmtTime(opts.at || new Date().toISOString()));
  lines.push('<i>Educational only, not financial advice. Signals can be wrong — do your own check before risking money.</i>');
  return lines.join('\n');
}

function formatScan(snapshot, fmtPrice) {
  const m = snapshot.market || {};
  const fg = m.fearGreed ? m.fearGreed.value + (m.fearGreed.label ? ' (' + m.fearGreed.label + ')' : '') : '—';
  const lines = [
    '🌍 <b>Market scan</b> · ⚡ Scalping (3m/5m entry)' + (snapshot.settings ? ' · ' + esc(snapshot.settings.brokerLabel) + ' ' + esc(snapshot.settings.marketLabel || '') : ''),
    'Regime: <b>' + esc(m.regime || '—') + '</b> · Breadth: ' + esc(m.breadth) + '% up · Scanned: ' + esc(m.scannedCount) + ' coins',
    'BTC: $' + fmtPrice(m.btcPrice) +
      (isFinite(m.btcChange24h) ? ' (' + (m.btcChange24h >= 0 ? '+' : '') + Number(m.btcChange24h).toFixed(2) + '% 24h)' : '') +
      (isFinite(m.btcDominance) ? ' · Dominance: ' + Number(m.btcDominance).toFixed(1) + '%' : ''),
    'Fear &amp; Greed: ' + esc(fg),
    '',
    '<b>Top SMC candidates:</b>',
  ];
  const candidates = Array.isArray(snapshot.candidates) ? snapshot.candidates.slice(0, 8) : [];
  if (!candidates.length) lines.push('No candidates analyzed yet. Try /signal.');
  candidates.forEach((c, i) => {
    lines.push((i + 1) + '. <b>' + esc(c.symbol) + '</b> ' + esc(c.status === 'SIGNAL' ? c.direction : 'WAIT') +
      ' · ' + esc(c.strength) + '/100 · $' + fmtPrice(c.price) +
      ' · Trend: ' + esc(c.trend || '—') + ' · Entry TF: ' + esc(c.entryTf || '5m/3m'));
  });
  if (snapshot.pick) {
    lines.push('', 'Bot pick: <b>' + esc(snapshot.pick.symbol) + ' ' +
      esc(snapshot.pick.status === 'SIGNAL' ? snapshot.pick.direction : 'WAIT') + '</b> (' +
      esc(snapshot.pick.strength) + '/100) — send /signal for full levels.');
  }
  lines.push('', '🕒 ' + fmtTime(snapshot.at));
  lines.push('<i>Educational only, not financial advice.</i>');
  return lines.join('\n');
}

function formatHistory(history, fmtPrice) {
  if (!Array.isArray(history) || !history.length) {
    return '📜 <b>Signal history</b>\nNo strict signals recorded yet. They appear here when the bot finds a setup that passes all strict rules.';
  }
  const lines = ['📜 <b>Recent strict signals</b>'];
  for (const s of history.slice(0, 10)) {
    lines.push('• <b>' + esc(s.symbol) + ' ' + esc(s.direction) + '</b> ' + esc(s.strength) + '/100' +
      (s.exchange ? ' · ' + esc(s.exchange) + ' ' + esc(s.marketType || 'spot') + (s.leverage ? ' ' + esc(s.leverage) + 'x' : '') : '') +
      ' · Entry $' + fmtPrice(s.entry) + ' · SL $' + fmtPrice(s.sl) +
      ' · TP1 $' + fmtPrice(s.tp1) + ' · TP2 $' + fmtPrice(s.tp2) +
      ' · <b>' + esc(s.outcome || 'OPEN') + '</b> · ' + fmtTime(s.at));
  }
  lines.push('', '<i>Educational only, not financial advice.</i>');
  return lines.join('\n');
}

const HELP_TEXT = [
  '🤖 <b>AI Trading Bot — commands</b>',
  '',
  '/signal — fresh whole-market scan, strongest SMC signal',
  '/scan — market summary + top candidates',
  '/coin BTC — SMC analysis for one coin (try /coin PEPE)',
  '/history — recent strict signals and outcomes',
  '/status — bot status, last scan, alerts on/off',
  '/help — this list',
  '',
  '⚡ Scalping mode: trend first on 4H+1H — uptrend (HH/HL) mein sirf BUY,',
  'downtrend (LH/LL) mein sirf SELL, sideways/conflict par WAIT (counter-trend kabhi nahi).',
  'Entry 5m/3m par: pullback into order block/FVG + BOS/CHoCH/displacement confirmation,',
  'warna "entry ka intezar". BUY/SELL sirf strength 80+/100, broker par listed, liquidation se mehfooz SL aur tamam strict rules pass honay par.',
  'Broker/market hosting env se: EXCHANGE=binance|mexc, MARKET_TYPE=futures|spot (default futures), LEVERAGE=10, MARGIN_MODE=isolated|cross.',
  'Futures par asal futures candles, funding aur open interest use hota hai; Spot par leverage/liquidation nahi aur SELL/short mumkin nahi.',
  '',
  '<i>Signals only. Educational, not financial advice.</i>',
].join('\n');

/* ---------------- alert dedupe (pure, unit-testable) --------------------- */
function shouldSendAlert(pick, lastAlerts, nowMs, minStrength) {
  if (!pick || pick.status !== 'SIGNAL') return { send: false, reason: 'not a strict SIGNAL' };
  if (pick.strength < minStrength) return { send: false, reason: 'strength below alert minimum' };
  const key = pick.symbol + ':' + pick.direction;
  const last = lastAlerts && lastAlerts[key];
  if (last && isFinite(last.entry) && pick.entry > 0) {
    const entryDiff = Math.abs(last.entry - pick.entry) / pick.entry;
    const ageMs = nowMs - Number(last.at || 0);
    if (entryDiff < ALERT_ENTRY_TOLERANCE && ageMs < ALERT_DEDUPE_MS) {
      return { send: false, reason: 'same setup already alerted within 6 hours' };
    }
  }
  return { send: true, reason: 'new strict signal', key };
}

/* ---------------- bot ----------------------------------------------------- */
/*
 * deps: {
 *   runAnalysis(): Promise<snapshot>,
 *   analyzeCoin(symbol): Promise<result>,
 *   getSnapshot(): snapshot|null,
 *   getHistory(): array,
 *   fmtPrice(number): string,
 *   getState(): { offset, lastAlerts },
 *   saveState(state): void,
 * }
 * env (read once): TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID,
 *   TELEGRAM_ALLOWED_CHAT_IDS, ALERT_INTERVAL_MINUTES, ALERT_MIN_STRENGTH,
 *   TELEGRAM_API_BASE (testing only — leave unset in production)
 */
function createTelegramBot(deps, env = process.env) {
  const token = String(env.TELEGRAM_BOT_TOKEN || '').trim();
  const alertChatId = String(env.TELEGRAM_CHAT_ID || '').trim();
  const allowedChatIds = new Set(
    String(env.TELEGRAM_ALLOWED_CHAT_IDS || '').split(',').map((s) => s.trim()).filter(Boolean)
  );
  const alertIntervalMin = Math.max(5, Number(env.ALERT_INTERVAL_MINUTES || 60) || 60);
  const alertMinStrength = Math.min(100, Math.max(0, Number(env.ALERT_MIN_STRENGTH || 80) || 80));
  const apiBase = String(env.TELEGRAM_API_BASE || DEFAULT_API_BASE).replace(/\/+$/, '');
  const enabled = Boolean(token);
  const alertsEnabled = enabled && Boolean(alertChatId);

  let polling = false;
  let alertTimer = null;
  let lastAlertCheckAt = null;
  const lastCommandByChat = new Map();

  function state() {
    const s = deps.getState() || {};
    if (!s.lastAlerts || typeof s.lastAlerts !== 'object') s.lastAlerts = {};
    if (!isFinite(s.offset)) s.offset = 0;
    return s;
  }

  async function api(method, payload, timeoutMs = 40000) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(apiBase + '/bot' + token + '/' + method, {
        method: 'POST',
        signal: ctrl.signal,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload || {}),
      });
      let data = null;
      try { data = await res.json(); } catch (e) { /* non-JSON reply */ }
      if (!res.ok || !data || data.ok !== true) {
        const desc = data && data.description ? String(data.description) : 'HTTP ' + res.status;
        const err = new Error('Telegram ' + method + ' failed: ' + desc);
        err.status = res.status;
        err.description = desc;
        throw err;
      }
      return data.result;
    } finally { clearTimeout(t); }
  }

  function sendMessage(chatId, text) {
    return api('sendMessage', {
      chat_id: chatId,
      text,
      parse_mode: 'HTML',
      disable_web_page_preview: true,
    }, 20000);
  }

  async function sendOrEdit(chatId, messageId, text) {
    if (messageId) {
      try {
        await api('editMessageText', {
          chat_id: chatId, message_id: messageId, text,
          parse_mode: 'HTML', disable_web_page_preview: true,
        }, 20000);
        return;
      } catch (e) { /* fall through to a fresh message */ }
    }
    await sendMessage(chatId, text);
  }

  function cooldownLeftMs(chatId) {
    const last = lastCommandByChat.get(String(chatId)) || 0;
    return Math.max(0, COMMAND_COOLDOWN_MS - (Date.now() - last));
  }
  function markCommand(chatId) {
    lastCommandByChat.set(String(chatId), Date.now());
    if (lastCommandByChat.size > 5000) lastCommandByChat.clear();
  }

  async function handleMessage(msg) {
    if (!msg || !msg.chat || typeof msg.text !== 'string') return;
    const chatId = msg.chat.id;
    const parsed = parseCommand(msg.text);
    if (!parsed) return;
    const { command, args } = parsed;

    if (command === 'start') {
      await sendMessage(chatId, [
        '👋 <b>Welcome to AI Trading Bot</b>',
        '',
        'Your chat ID is: <code>' + esc(chatId) + '</code>',
        'Copy this ID into the <code>TELEGRAM_CHAT_ID</code> environment variable',
        'on your hosting (Render → Environment) to receive auto signal alerts here.',
        '',
        HELP_TEXT,
      ].join('\n'));
      return;
    }
    if (command === 'help') { await sendMessage(chatId, HELP_TEXT); return; }

    if (allowedChatIds.size && !allowedChatIds.has(String(chatId))) {
      await sendMessage(chatId, '🔒 This bot is private. Your chat ID is <code>' + esc(chatId) +
        '</code> — the owner can allow it with TELEGRAM_ALLOWED_CHAT_IDS.');
      return;
    }

    if (command === 'status') {
      const snapshot = deps.getSnapshot();
      await sendMessage(chatId, [
        '✅ <b>Bot is running</b>',
        'Last market scan: ' + fmtTime(snapshot ? snapshot.at : null),
        'Auto alerts: <b>' + (alertsEnabled ? 'ON' : 'OFF') + '</b>' +
          (alertsEnabled
            ? ' (every ' + alertIntervalMin + ' min, strength ≥ ' + alertMinStrength + '/100)'
            : ' (set TELEGRAM_CHAT_ID on the hosting to turn on)'),
        'Last alert check: ' + fmtTime(lastAlertCheckAt),
        ...(deps.getSettings ? ['Broker: <b>' + esc(deps.getSettings().brokerLabel) + ' ' + esc(deps.getSettings().marketLabel || 'Futures') + '</b>' +
          (deps.getSettings().marketType === 'spot' ? '' : ' · Leverage: <b>' + esc(deps.getSettings().leverage) + 'x</b> ' + esc(deps.getSettings().marginMode)) +
          ' · Strength ≥ ' + esc(deps.getSettings().minStrength)] : []),
        '',
        '<i>Signals only. Educational, not financial advice.</i>',
      ].join('\n'));
      return;
    }
    if (command === 'history') {
      await sendMessage(chatId, formatHistory(deps.getHistory(), deps.fmtPrice));
      return;
    }

    if (command === 'signal' || command === 'scan' || command === 'coin') {
      const waitMs = cooldownLeftMs(chatId);
      if (waitMs > 0) {
        await sendMessage(chatId, '⏳ Please wait ' + Math.ceil(waitMs / 1000) +
          's before the next scan — this protects the market data APIs.');
        return;
      }
      if (command === 'coin' && !args.length) {
        await sendMessage(chatId, 'Usage: <code>/coin BTC</code> — give a coin symbol, e.g. /coin PEPE');
        return;
      }
      markCommand(chatId);
      let scanningId = null;
      try {
        const scanning = await sendMessage(chatId, '🔍 Scanning the whole market + SMC analysis…');
        scanningId = scanning && scanning.message_id;
      } catch (e) { /* result message will be sent fresh */ }
      try {
        if (command === 'coin') {
          const symbol = String(args[0]).toUpperCase().replace(/[^A-Z0-9]/g, '');
          if (!symbol) throw new Error('Give a coin symbol, e.g. /coin BTC');
          const result = await deps.analyzeCoin(symbol);
          await sendOrEdit(chatId, scanningId, formatSignal(result, deps.fmtPrice));
        } else {
          const snapshot = await deps.runAnalysis();
          const text = command === 'scan'
            ? formatScan(snapshot, deps.fmtPrice)
            : formatSignal(snapshot.pick, deps.fmtPrice, { at: snapshot.at });
          await sendOrEdit(chatId, scanningId, text);
        }
      } catch (e) {
        await sendOrEdit(chatId, scanningId,
          '❌ Could not load live market data: ' + esc(e.message) +
          '\nThe bot never invents prices — please try again in a minute.');
      }
      return;
    }

    await sendMessage(chatId, 'Unknown command. Send /help to see what I can do.');
  }

  async function pollLoop() {
    let backoffMs = 2000;
    const s = state();
    if (!s.offset) {
      // First ever start: skip old queued updates so stale commands
      // from before deployment are not answered.
      try {
        const latest = await api('getUpdates', { offset: -1, timeout: 0, allowed_updates: ['message'] }, 20000);
        if (Array.isArray(latest) && latest.length) {
          s.offset = latest[latest.length - 1].update_id + 1;
          deps.saveState(s);
        }
      } catch (e) {
        console.error('Telegram: could not check queued updates (' + e.message + '). Will keep retrying.');
      }
    }
    while (polling) {
      try {
        const updates = await api('getUpdates', {
          offset: state().offset, timeout: 25, allowed_updates: ['message'],
        }, 40000);
        backoffMs = 2000;
        if (Array.isArray(updates)) {
          for (const update of updates) {
            const st = state();
            st.offset = update.update_id + 1;
            deps.saveState(st);
            if (update.message) {
              handleMessage(update.message).catch((e) =>
                console.error('Telegram: command handling failed:', e.message));
            }
          }
        }
      } catch (e) {
        if (!polling) break;
        if (e.status === 409) {
          console.error('Telegram: 409 Conflict — another instance is polling with the same token. ' +
            'Run only ONE copy of this server (check for duplicate Render services / local runs). Retrying…');
        } else if (e.status === 401) {
          console.error('Telegram: 401 Unauthorized — TELEGRAM_BOT_TOKEN looks wrong. ' +
            'Copy the full token from @BotFather into the hosting environment variables. Retrying…');
        } else {
          console.error('Telegram polling error:', e.message, '— retrying in', Math.round(backoffMs / 1000) + 's');
        }
        await new Promise((r) => setTimeout(r, backoffMs));
        backoffMs = Math.min(60000, backoffMs * 2);
      }
    }
  }

  async function runAlertCheck() {
    if (!alertsEnabled) return { sent: false, reason: 'alerts disabled' };
    lastAlertCheckAt = new Date().toISOString();
    const snapshot = await deps.runAnalysis();
    const pick = snapshot.pick;
    const s = state();
    const decision = shouldSendAlert(pick, s.lastAlerts, Date.now(), alertMinStrength);
    if (!decision.send) return { sent: false, reason: decision.reason, pick };
    await sendMessage(alertChatId, formatSignal(pick, deps.fmtPrice, { alert: true, at: snapshot.at }));
    s.lastAlerts[decision.key] = { entry: pick.entry, at: Date.now() };
    deps.saveState(s);
    return { sent: true, reason: decision.reason, pick };
  }

  function start() {
    if (!enabled) {
      console.log('Telegram disabled: TELEGRAM_BOT_TOKEN is not set. Website runs normally; ' +
        'set the token in hosting env vars to enable the Telegram bot.');
      return false;
    }
    polling = true;
    console.log('Telegram bot enabled (long polling). Auto alerts: ' +
      (alertsEnabled
        ? 'ON every ' + alertIntervalMin + ' min, strength ≥ ' + alertMinStrength + '/100'
        : 'OFF (TELEGRAM_CHAT_ID not set)'));
    pollLoop().catch((e) => console.error('Telegram polling stopped:', e.message));
    if (alertsEnabled) {
      alertTimer = setInterval(() => {
        runAlertCheck().catch((e) => console.error('Telegram alert check failed:', e.message));
      }, alertIntervalMin * 60 * 1000);
      if (alertTimer.unref) alertTimer.unref();
    }
    return true;
  }

  function stop() {
    polling = false;
    if (alertTimer) { clearInterval(alertTimer); alertTimer = null; }
  }

  return {
    start, stop, runAlertCheck, handleMessage,
    enabled, alertsEnabled, alertIntervalMin, alertMinStrength,
  };
}

module.exports = {
  createTelegramBot, formatSignal, formatScan, formatHistory,
  parseCommand, shouldSendAlert, esc, HELP_TEXT,
};
