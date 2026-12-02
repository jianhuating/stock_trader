import {
  DEFAULT_CONFIG,
  computeIndicators,
  parseYahooChart,
  runBacktest,
  runPortfolioRotation,
  runSweep,
  sanitizeTicker,
  sliceBars,
} from './engine.js';

const CACHE_TTL_SECONDS = 3600;

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

function yahooCacheKey(symbol) {
  return new Request(`https://pulse15.internal/yahoo-v8/${encodeURIComponent(symbol)}`);
}

async function fetchStockBars(ticker, ctx, refresh = false) {
  const symbol = sanitizeTicker(ticker);
  const cache = typeof caches !== 'undefined' ? caches.default : null;
  const cacheKey = yahooCacheKey(symbol);

  if (cache && !refresh) {
    const cached = await cache.match(cacheKey);
    if (cached) {
      return cached.json();
    }
  }

  const yahooUrl = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(
    symbol
  )}?range=12y&interval=1d&events=div,splits`;

  const resp = await fetch(yahooUrl, {
    headers: {
      'User-Agent':
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      Accept: 'application/json',
    },
  });

  if (!resp.ok) {
    throw new Error(`Yahoo Finance returned HTTP ${resp.status} for ${symbol}`);
  }

  const payload = await resp.json();
  const bars = parseYahooChart(payload);

  if (cache && ctx) {
    const toCache = new Response(JSON.stringify(bars), {
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': `public, max-age=${CACHE_TTL_SECONDS}`,
      },
    });
    ctx.waitUntil(cache.put(cacheKey, toCache));
  }

  return bars;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const { pathname } = url;

    if (!pathname.startsWith('/api/')) {
      return env.ASSETS.fetch(request);
    }

    console.log(
      JSON.stringify({
        message: 'api_request',
        method: request.method,
        path: pathname,
      })
    );

    try {
      if (pathname === '/api/health' && request.method === 'GET') {
        return jsonResponse({ status: 'ok', runtime: 'cloudflare-workers' });
      }

      if (pathname === '/api/config' && request.method === 'GET') {
        return jsonResponse({
          ...DEFAULT_CONFIG,
          cached_tickers: [],
        });
      }

      if (pathname.startsWith('/api/tickers/') && request.method === 'DELETE') {
        const rawTicker = decodeURIComponent(pathname.slice('/api/tickers/'.length));
        const symbol = sanitizeTicker(rawTicker);
        const cache = typeof caches !== 'undefined' ? caches.default : null;
        const deleted = cache ? await cache.delete(yahooCacheKey(symbol)) : false;
        return jsonResponse({ ticker: symbol, cache_deleted: deleted });
      }

      if (pathname === '/api/prices' && request.method === 'GET') {
        const ticker = sanitizeTicker(url.searchParams.get('ticker') || 'NVDA');
        const startDate = url.searchParams.get('start_date') || null;
        const endDate = url.searchParams.get('end_date') || null;
        const lookbackDays = Math.max(
          2,
          Math.min(250, parseInt(url.searchParams.get('lookback_days') || '20', 10) || 20)
        );
        const refresh = url.searchParams.get('refresh') === 'true';

        const barsFull = await fetchStockBars(ticker, ctx, refresh);
        const indBars = computeIndicators(barsFull, lookbackDays);
        const win = sliceBars(indBars, startDate, endDate);

        const candles = [];
        const volumes = [];
        const sma20 = [];
        const sma200 = [];

        for (const b of win) {
          candles.push({
            time: b.time,
            open: Math.round(b.open * 10000) / 10000,
            high: Math.round(b.high * 10000) / 10000,
            low: Math.round(b.low * 10000) / 10000,
            close: Math.round(b.close * 10000) / 10000,
          });
          volumes.push({
            time: b.time,
            value: b.volume,
            color: b.close >= b.open ? 'rgba(34, 197, 94, 0.35)' : 'rgba(239, 68, 68, 0.35)',
          });
          if (b.sma_20 != null) {
            sma20.push({ time: b.time, value: Math.round(b.sma_20 * 10000) / 10000 });
          }
          if (b.sma_200 != null) {
            sma200.push({ time: b.time, value: Math.round(b.sma_200 * 10000) / 10000 });
          }
        }

        return jsonResponse({
          ticker,
          data_min_date: barsFull[0].time,
          data_max_date: barsFull[barsFull.length - 1].time,
          candles,
          volumes,
          sma_20: sma20,
          sma_200: sma200,
        });
      }

      if (pathname === '/api/run' && request.method === 'POST') {
        const req = await request.json();
        const ticker = sanitizeTicker(req.ticker || 'NVDA');
        const barsFull = await fetchStockBars(ticker, ctx);
        const result = runBacktest({
          barsFull,
          strategy: req.strategy || 'breakout',
          params: req.params || {},
          startDate: req.start_date || null,
          endDate: req.end_date || null,
          execution: req.execution || null,
          ranking: req.ranking || null,
          includeEquityCurve: true,
        });
        return jsonResponse({
          ticker,
          strategy: req.strategy || 'breakout',
          params: req.params || {},
          start_date: req.start_date || null,
          end_date: req.end_date || null,
          ...result,
        });
      }

      if (pathname === '/api/sweep' && request.method === 'POST') {
        const req = await request.json();
        const ticker = sanitizeTicker(req.ticker || 'NVDA');
        const barsFull = await fetchStockBars(ticker, ctx);
        const result = runSweep({
          barsFull,
          strategy: req.strategy || 'breakout',
          validation: req.validation || null,
          execution: req.execution || null,
          ranking: req.ranking || null,
          extraParams: req.extra_params || {},
        });
        return jsonResponse({ ticker, ...result });
      }

      if (pathname === '/api/portfolio' && request.method === 'POST') {
        const req = await request.json();
        const rawTickers = Array.isArray(req.tickers) ? req.tickers : [];
        if (!rawTickers.length) {
          return jsonResponse(
            { detail: 'Provide at least one ticker for portfolio rotation.' },
            400
          );
        }

        const uniqueTickers = [...new Set(rawTickers.map((t) => sanitizeTicker(t)))];
        const idleSym = sanitizeTicker(req.idle_cash_ticker || 'VOO');
        const fetchSet = new Set(uniqueTickers);
        if (req.enable_idle_cash_parking) fetchSet.add(idleSym);

        const entries = await Promise.all(
          [...fetchSet].map(async (sym) => [sym, await fetchStockBars(sym, ctx)])
        );
        const allBars = Object.fromEntries(entries);
        const barsByTicker = Object.fromEntries(uniqueTickers.map((sym) => [sym, allBars[sym]]));

        const result = runPortfolioRotation({
          barsByTicker,
          strategy: req.strategy || 'breakout',
          params: req.params || {},
          startDate: req.start_date || null,
          endDate: req.end_date || null,
          execution: req.execution || null,
          ranking: req.ranking || null,
          maxPositions: req.max_positions || 2,
          enableIdleCashParking: Boolean(req.enable_idle_cash_parking),
          idleCashBars: allBars[idleSym] || null,
          idleCashTicker: idleSym,
        });

        return jsonResponse({
          tickers: uniqueTickers,
          strategy: req.strategy || 'breakout',
          params: req.params || {},
          start_date: req.start_date || null,
          end_date: req.end_date || null,
          ...result,
        });
      }

      return jsonResponse({ detail: 'Not found' }, 404);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const isBadInput = msg.startsWith('Invalid ticker') || msg.startsWith('Unknown strategy');
      console.error(JSON.stringify({ message: 'api_error', path: pathname, error: msg }));
      return jsonResponse({ detail: msg }, isBadInput ? 400 : 502);
    }
  },
};
