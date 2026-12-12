// Tokenized-stock research provider, sold per query over x402.
//
// Two tiers:
//   basic   ($0.25) reference price + market-hours status + citations
//   premium ($2.00) basic + tokenization notes + unverified-items list
//
// Honesty rules baked into the payload: every figure carries its source,
// and anything the provider could not verify (on-chain token price,
// liquidity, issuer redemption terms) is listed under `notVerified`
// instead of being guessed. Research only — this provider never trades.

import { createServer } from 'node:http';
import { usdc } from './mandate.js';
import {
  paymentRequirements,
  decodePaymentHeader,
  verifyPayment,
  settlePayment,
} from './x402.js';

export const TIERS = {
  basic: { priceMicro: usdc(0.25), label: 'reference price + market status' },
  premium: { priceMicro: usdc(2.0), label: 'deep brief: tokenization notes + unverified items' },
};

/** NYSE regular session 09:30–16:00 America/New_York, Mon–Fri.
 *  Holiday calendar is not modelled; the payload says so. */
export function marketStatus(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(now);
  const get = (t) => parts.find((p) => p.type === t)?.value;
  const weekday = get('weekday');
  const minutes = Number(get('hour')) * 60 + Number(get('minute'));
  const isWeekday = !['Sat', 'Sun'].includes(weekday);
  const open = isWeekday && minutes >= 570 && minutes < 960;
  return {
    exchange: 'NYSE',
    session: '09:30-16:00 America/New_York, Mon-Fri',
    status: open ? 'open' : 'closed',
    asOf: now.toISOString(),
    caveat: 'exchange holiday calendar not modelled',
  };
}

/** Reference price from Yahoo Finance's chart API (Stooq as fallback).
 *  Returns null on any failure so the caller can label the figure
 *  unverified instead of guessing. */
export async function fetchReferencePrice(symbol) {
  const yahooUrl =
    `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol.toUpperCase())}` +
    `?range=1d&interval=1d`;
  try {
    const res = await fetch(yahooUrl, {
      headers: { 'user-agent': 'Mozilla/5.0 (Mandate Desk research provider)' },
      signal: AbortSignal.timeout(6000),
    });
    if (res.ok) {
      const meta = (await res.json())?.chart?.result?.[0]?.meta;
      if (meta?.regularMarketPrice) {
        const at = new Date(meta.regularMarketTime * 1000);
        return {
          symbol: meta.symbol,
          date: at.toISOString().slice(0, 10),
          time: at.toISOString().slice(11, 19),
          close: meta.regularMarketPrice,
          currency: meta.currency,
          exchange: meta.fullExchangeName,
          source: yahooUrl,
        };
      }
    }
  } catch {
    /* fall through to Stooq */
  }
  const url = `https://stooq.com/q/l/?s=${encodeURIComponent(symbol.toLowerCase())}.us&f=sd2t2ohlcv&h&e=csv`;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(4000) });
    if (!res.ok) return null;
    const lines = (await res.text()).trim().split('\n');
    if (lines.length < 2) return null;
    const [sym, date, time, open, high, low, close, volume] = lines[1].split(',');
    if (!close || close === 'N/D') return null;
    return {
      symbol: sym,
      date,
      time,
      open: Number(open),
      high: Number(high),
      low: Number(low),
      close: Number(close),
      volume: Number(volume),
      source: url,
    };
  } catch {
    return null;
  }
}

export async function buildResearch(symbol, tier) {
  const quote = await fetchReferencePrice(symbol);
  const payload = {
    symbol: symbol.toUpperCase(),
    tier,
    generatedAt: new Date().toISOString(),
    referencePrice: quote
      ? { ...quote, currency: 'USD', note: 'underlying equity reference price, not the token price' }
      : null,
    market: marketStatus(),
    citations: quote ? [quote.source] : [],
    notVerified: [
      'on-chain tokenized-stock price and liquidity (no venue queried)',
      'issuer redemption terms and holder rights',
      ...(quote ? [] : ['reference price (quote source unreachable)']),
    ],
  };
  if (tier === 'premium') {
    payload.tokenizationNotes = [
      'Tokenized stocks trade 24/7 on-chain while the underlying equity market keeps exchange hours; off-hours token prices can drift from the last equity close.',
      'A mandate-capped research budget matters most off-hours, when stale reference prices make paid data less valuable.',
      'This brief is research only. It contains no trade instruction and the agent holds no trading permission.',
    ];
  }
  return payload;
}

/**
 * Start the provider HTTP server.
 * opts: { payTo, settleMode: 'local' | 'onchain', port }
 * Returns { server, url, seenNonces, settlements }.
 */
export function startProvider({ payTo, settleMode = 'local', port = 0 } = {}) {
  if (!payTo) throw new Error('provider requires a payTo address');
  const seenNonces = new Set();
  const settlements = [];

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const match = url.pathname.match(/^\/research\/([A-Za-z.]{1,10})$/);
    const send = (status, body, headers = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(JSON.stringify(body, null, 2));
    };
    if (!match || req.method !== 'GET') {
      return send(404, { error: 'not found', routes: ['GET /research/:symbol?tier=basic|premium'] });
    }
    const symbol = match[1].toUpperCase();
    const tier = url.searchParams.get('tier') || 'basic';
    if (!TIERS[tier]) return send(400, { error: `unknown tier "${tier}"`, tiers: Object.keys(TIERS) });

    const requirements = paymentRequirements({
      amountMicro: TIERS[tier].priceMicro,
      payTo,
      resourceUrl: url.pathname + url.search,
      description: `Tokenized-stock research: ${symbol} (${tier}) — ${TIERS[tier].label}`,
    });
    const requirement = requirements.accepts[0];

    const paymentHeader = req.headers['x-payment'];
    if (!paymentHeader) return send(402, requirements);

    let payload;
    try {
      payload = decodePaymentHeader(paymentHeader);
    } catch {
      return send(400, { error: 'malformed X-PAYMENT header' });
    }
    const verdict = await verifyPayment(payload, requirement, seenNonces);
    if (!verdict.ok) return send(402, { ...requirements, error: `payment rejected: ${verdict.reason}` });

    seenNonces.add(verdict.nonce);
    let settlement;
    try {
      settlement = await settlePayment(payload, requirement, { mode: settleMode });
    } catch (err) {
      seenNonces.delete(verdict.nonce);
      return send(502, { error: `settlement failed: ${err.message}` });
    }
    settlements.push({ symbol, tier, ...settlement });
    const research = await buildResearch(symbol, tier);
    return send(
      200,
      { research, settlement },
      {
        'x-payment-response': Buffer.from(
          JSON.stringify({ success: true, ...settlement }),
          'utf8',
        ).toString('base64'),
      },
    );
  });

  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => {
      const address = server.address();
      resolve({ server, url: `http://127.0.0.1:${address.port}`, seenNonces, settlements });
    });
  });
}
