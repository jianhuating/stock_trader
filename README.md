# Pulse15 — Stock Strategy Explorer (`stock_trader`)

Backtest and explore swing trading strategies on any Yahoo Finance stock or ETF ticker, targeting **+15% gain in minimal trading days** with an interactive dark dashboard.

**Live Interactive Demo:** https://stock-trader.jhting.workers.dev

## Features
- **Any Ticker on Demand**: Load US stocks, ETFs, or international tickers (e.g., `NVDA`, `AAPL`, `VOO`, `QQQ`, `TSLA`, `0700.HK`). Downloads ~12 years of split/dividend-adjusted daily OHLCV via `yfinance` and caches locally to `data_cache/`.
- **Two Entry Signal Families**:
  - **Breakout**: Close at a new N-day high with volume `> k × 20-day avg volume`.
  - **Mean Reversion**: `RSI(14) < X` or dip below 20-day SMA `>= Y%` (with optional `Close > SMA200` uptrend filter).
- **Configurable Exit & Execution Rules**: Default `+15%` take-profit, `−10%` stop-loss, `30`-trading-day limit, `0.1%` per-side costs, intraday H/L conservative SL-first tie-breaking (or close-only mode), and buy-and-hold benchmarking.
- **Toggleable Strategy Enhancements**:
  - **Trailing Stop** (activate at `+10%`, trail `6%` below peak, removes fixed TP cap)
  - **ATR Vol-Scaled Exits** (`2.5× ATR(14)` TP / `1.5× ATR(14)` SL)
  - **Stagnation Exit** (only force-exit flat/losing trades at max hold days; keep winners running)
  - **Bounce Confirmation** (Mean Reversion: require green bar or rising RSI)
  - **Watchlist Rotation + Idle-Cash ETF Parking** (rotate across all loaded tickers with optional idle-cash parking in e.g. `VOO`)
- **Flexible Validation Splits**: Switch between **Fixed**, **Train / Val / Test**, and **Walk-Forward Rolling** splits in `config.yaml` or directly in the dashboard.

## Toolchain & Architecture

| Layer | Technologies & Tools | Role |
|---|---|---|
| **Frontend Dashboard** | Vite 6, Vanilla JS (ES Modules), HTML5/CSS3, TradingView `lightweight-charts` v4 | Dark interactive UI, candlestick & equity-curve charts, buy/sell markers, parameter sweep heatmap, and accessible sortable trade log |
| **Local Python Backend** | Python 3.11+ (`venv`), FastAPI, Uvicorn, Pydantic v2, `pandas`, `numpy`, `pyarrow`, `PyYAML`, `yfinance` | Local API server, Parquet OHLCV caching (`data_cache/`), indicators, backtest engine, splitters, sweep, and portfolio rotation |
| **Cloudflare Edge Runtime** | Cloudflare Workers + Static Assets (`env.ASSETS`), Wrangler v4 (`wrangler.jsonc`), zero-dependency JS (`worker/`) | Serverless edge deployment serving both `frontend/dist` and `/api/*`, Yahoo Finance v8 Chart API with `caches.default` (1h TTL), and Workers Logs + Traces |
| **Testing** | `pytest`, `httpx`, Node.js built-in test runner (`node --test`) | Unit tests for exits, tie-breaking, splitters, enhancements, and Worker JS parity |
| **Source Control** | Git, GitHub | Private repository (`main`) with `.gitignore` excluding local caches, virtualenvs, and build artifacts |

## Quick Start

### 1. Backend Setup (Python 3.11+)
```bash
python3 -m venv .venv
.venv/bin/pip install -e ".[dev]"
```

### 2. Frontend Build (Node.js)
```bash
npm --prefix frontend install
npm --prefix frontend run build
```

### 3. Run the App
FastAPI serves both `/api/*` and the built dashboard on a single port:
```bash
.venv/bin/uvicorn backend.api:app --host 127.0.0.1 --port 8000
```
Open **`http://127.0.0.1:8000/`** in your browser.

*(For frontend hot-reload during development, also run `npm --prefix frontend run dev` on port `5173`.)*

## Deploy on Cloudflare Workers (All-in-One Free Tier)

This repo includes a zero-dependency Cloudflare Worker (`worker/index.js` + `worker/engine.js`) and `wrangler.jsonc` that serves both the Vite dashboard (`frontend/dist`) and all `/api/*` endpoints at the edge (with Yahoo Finance responses cached in Cloudflare's edge cache).

### Option 1: Auto-deploy from GitHub (Cloudflare Dashboard)
1. Go to **Cloudflare Dashboard → Workers & Pages → Create → Import a repository** and select `stock_trader`.
2. Set:
   - **Build command:** `npm run build`
   - **Deploy command:** `npx wrangler deploy`
3. Click **Save and Deploy** — every push to `main` automatically rebuilds and redeploys.

### Option 2: Deploy from your terminal
```bash
npm install
npm run build
npx wrangler login
npm run deploy
```

## Tests
```bash
.venv/bin/pytest -v       # Python backend tests
npm run test:worker       # Cloudflare Worker JS engine tests
```
