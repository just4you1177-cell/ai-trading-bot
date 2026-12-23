# AI Trading Bot — Website + Telegram (flat GitHub upload pack)

Signals-only SMC crypto bot. It scans the whole market first (top 100 coins),
picks the strongest coin, runs Smart Money Concepts analysis (BOS/CHoCH,
liquidity sweeps, order blocks, FVGs, premium/discount), and gives a
BUY / SELL / WAIT signal with Entry, SL, TP1, TP2, R:R and strength /100.
Strict rules: strength 80+ default, reward at least 1:1.5, broker-listed coin,
SL safely before estimated liquidation, never counter-trend — otherwise WAIT.

This pack is **flat on purpose**: every file sits in the repo root, no
subfolders, so it can be uploaded to GitHub from a phone with multi-select.
The server auto-creates its `data/` folder at runtime; nothing to set up.

## Files

Must upload: `server.js`, `telegram.js`, `index.html`, `package.json`,
`render.yaml`, `icon.jpg`, `favicon.png`
Optional: `README.md`, `robots.txt`, `favicon.svg`, `manifest.webmanifest`,
`.gitignore` (Android file pickers may hide dotfiles — the deploy works
without it)

## Deploy on Render (phone-friendly)

1. GitHub: create a new repository, then **Add file → Upload files** and
   select all the files above. Commit.
2. Render: **New → Web Service**, connect the GitHub repo.
   Runtime: Node. Build command: leave as in `render.yaml`
   (no build step). Start command: `node server.js`.
   Health check path: `/healthz`.
3. Render → your service → **Environment**: add
   - `TELEGRAM_BOT_TOKEN` — your @BotFather token
   - `TELEGRAM_CHAT_ID` — send `/start` to your bot, it replies with your
     chat ID; for a channel, add the bot as admin and use the channel ID
   Save — Render redeploys automatically.
4. Open your `https://…onrender.com` link for the website, and send
   `/signal` to your Telegram bot to test.

> ⚠️ **Token secret hai:** `TELEGRAM_BOT_TOKEN` sirf Render ki Environment
> settings mein dalo. Token kabhi GitHub par upload mat karo, aur kisi ko
> chat mein mat bhejo.

Optional env vars: `TELEGRAM_ALLOWED_CHAT_IDS` (private mode, comma
separated), `ALERT_INTERVAL_MINUTES` (default 60), `ALERT_MIN_STRENGTH` (default 80), `EXCHANGE`
(`binance`|`mexc`), `MARKET_TYPE` (`futures`|`spot`, default `futures`), `LEVERAGE`, `MARGIN_MODE`, `SETUP_TF`, `MIN_STRENGTH`.

## Telegram commands

- `/signal` — fresh market scan, bot khud coin select karke signal bhejta hai
- `/coin BTC` — kisi khaas coin ka analysis (optional)
- `/scan` — market ka haal
- `/history` — purane signals
- `/status` — bot ki halat
- `/help` — madad

Auto alerts: har ghante scan; alert sirf jab strict SIGNAL pass ho
(strength 80+). WAIT par alert nahi aata.

## Run locally

Node 18+ chahiye, kuch install nahi karna:

```bash
node server.js
# http://localhost:3000
```

## Notes

- Render free tier ~15 minute idle ke baad so jata hai, is liye pehla
  reply/alert late ho sakta hai. Pakke 24/7 alerts ke liye paid instance
  ya VPS behtar hai.
- Signal history `data/db.json` mein rehti hai; free/ephemeral hosting par
  redeploy se reset ho sakti hai.
- Ek hi token par sirf EK server chalao, warna Telegram 409 conflict dega.

**Disclaimer:** Educational only, not financial advice. Signals only —
this bot cannot place trades and never asks for exchange API keys.
Signals can be wrong; never risk money you cannot afford to lose.

## Website dashboard (v1.4.1 — modern UI + JBK icon)

The dashboard (`index.html`) is a modern dark trading-terminal UI with the
JBK Signal Bot icon (`icon.jpg`, 512×512) as the header logo, favicon,
apple-touch-icon and share image, plus `favicon.png` (192×192) for browser
tabs and the web-app manifest. No CDN/external fonts. Options
include: market regime/breadth/Fear & Greed gauges, top gainers/losers,
signal strength ring, Copy signal + Share to Telegram buttons, coin
search, minimum-strength slider, candidate sorting, watchlist (⭐, saved
in the browser), auto-refresh every 5 minutes toggle, signal sound
toggle, position-size calculator with quick risk buttons, and signal
history filters (BUY/SELL/TP/SL/Open). Bot logic and strict rules are
unchanged; signals only.


## v1.5.0 — Broker, leverage, liquidation, SL-hit reduction

Ported from the Muse-internal bot. Dashboard settings (saved in browser):
broker **Binance / MEXC**, leverage chips 2x/3x/5x/10x/20x + custom,
Isolated/Cross, setup chart 15m/30m SMC, entry 3m/5m, minimum strength
(default 80). Structure: **Trend 4H+1H → Setup 15m/30m SMC → Entry 3m/5m**
strong order block / micro order-flow proxy, shown as a 3-step plan.

Candles/prices come from the selected broker's public **Spot USDT** API
(Binance `data-api.binance.vision`, MEXC `api.mexc.com`) because Futures
APIs are geo-blocked from many servers (Binance 451, MEXC 403 in tests).
This is labelled in the UI/ticket/Telegram message. Estimated liquidation,
max safe leverage, signal valid-until and entry-missed protection are
shown; if SL is not safely before estimated liquidation the verdict is
WAIT. Actual liquidation, max leverage and funding must be confirmed in
the broker app — the bot never invents them.

SL-hit reduction: strength 80 default, ATR-buffer SL (R:R never forces a
tiny SL), BTC momentum/breadth gate, no chasing exhausted moves,
cooldown after 2 SL hits in a day, stale-entry protection, and outcome
tracking by candle high/low in chronological order (same-candle TP+SL is
recorded conservatively as SL, marked ambiguous).

## v1.6.0 — Spot/Futures selection + REAL Futures data

After broker selection there is now a **Market: Futures / Spot** toggle
(default **Futures**, saved in browser; server/Telegram default via
`MARKET_TYPE=futures|spot`). Changing broker or market reruns the scan on
that exact market's data. There is **no silent Spot<->Futures fallback**:
if the selected market's data is unavailable the bot returns an honest
error/WAIT instead of quietly using the other market.

Futures uses real perpetual-futures data: Binance
`www.binance.com/fapi/v1` + `/futures/data/openInterestHist`
(`fapi.binance.com` is geo-blocked with 451 and is never used) and MEXC
`contract.mexc.co/api/v1/contract` (`contract.mexc.com` returns 403).
MEXC Futures has no Min3 interval, so 3m is aggregated from real 1m
futures candles. Ticket/Telegram show funding rate + next funding time,
mark/index price, open interest, max leverage where publicly obtainable
(MEXC contract detail; Binance public API does not expose it — confirm in
app), estimated liquidation and the hard SL-before-liquidation gate.
Funding heavily against the signal direction (>= 0.05%) blocks the
signal (WAIT); >= 0.03% against shows a warning. Leverage above the
coin's public max leverage also blocks.

Spot hides leverage/margin/liquidation. A SELL setup on Spot is labelled
"Spot par SELL/short nahi hota" and cannot become a signal.

Extras: Roman Urdu order checklist on ticket + Telegram, TP1 partial
(50%) + breakeven plan, risk $/quantity calculator (Spot-aware), and
history performance split by broker/market. Signals only.
