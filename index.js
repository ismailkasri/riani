const express = require('express');
const axios = require('axios');
const TelegramBot = require('node-telegram-bot-api');

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------
const BOT_TOKEN = (process.env.BOT_TOKEN || '').trim();
const SOURCE_CHANNEL_ID = (process.env.SOURCE_CHANNEL_ID || '').trim();
const TARGET_CHANNEL_ID = (process.env.TARGET_CHANNEL_ID || '-1005785317036').trim();
const BANNER_URL = (process.env.BANNER_URL || '').trim();
const DEFAULT_CALLER = (process.env.DEFAULT_CALLER || 'kingalfacall').trim().replace(/^@+/, '');
const PORT = Number(process.env.PORT) || 3000;

const CHECK_INTERVAL_MS = 20 * 1000; // 20 seconds
const MAX_TOKEN_AGE_MS = 24 * 60 * 60 * 1000; // 24 hours
const REQUEST_GAP_MS = 250; // Small gap between DexScreener calls
const MAX_CANDIDATES_PER_POST = 5;

if (!BOT_TOKEN) {
  console.error('FATAL: BOT_TOKEN environment variable is required.');
  process.exit(1);
}

if (!SOURCE_CHANNEL_ID) {
  console.error('FATAL: SOURCE_CHANNEL_ID environment variable is required.');
  process.exit(1);
}

if (SOURCE_CHANNEL_ID === TARGET_CHANNEL_ID) {
  console.warn(
    'WARNING: SOURCE_CHANNEL_ID and TARGET_CHANNEL_ID are identical. Alerts will be blocked to keep SOURCE_CHANNEL_ID read-only.'
  );
}

// ---------------------------------------------------------------------------
// Express Health Check Server (Render)
// ---------------------------------------------------------------------------
const app = express();

app.get('/', (req, res) => {
  res.send('OK');
});

const server = app.listen(PORT, () => {
  console.log(`Health server listening on port ${PORT}`);
});

// ---------------------------------------------------------------------------
// Telegram Bot & HTTP Client
// ---------------------------------------------------------------------------
const bot = new TelegramBot(BOT_TOKEN, { polling: true });

bot.on('polling_error', (err) => {
  console.error(`[Telegram polling error] ${err.code || ''}: ${err.message}`);
});

const http = axios.create({
  timeout: 10000,
  headers: {
    Accept: 'application/json',
    'User-Agent': 'telegram-multiplier-bot/1.0.0',
  },
});

// In-memory store: Map<normalizedCa, TokenRecord>
const trackedTokens = new Map();
let isChecking = false;
let rateLimitUntil = 0;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
const EVM_REGEX = /(?:^|[^A-Za-z0-9])(0x[a-fA-F0-9]{40})(?=$|[^A-Za-z0-9])/g;
const SOL_REGEX = /(?:^|[^A-Za-z0-9])([1-9A-HJ-NP-Za-km-z]{32,44})(?=$|[^A-Za-z0-9])/g;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function cleanUsername(value) {
  if (!value || typeof value !== 'string') return '';
  return value.trim().replace(/^@+/, '');
}

function normalizeCa(ca) {
  return ca.startsWith('0x') ? ca.toLowerCase() : ca;
}

/**
 * Extracts forwarded channel username if present.
 * Supports both forward_from_chat and Bot API 7+ forward_origin.
 */
function getForwardedUsername(msg) {
  if (msg.forward_from_chat?.username) {
    return cleanUsername(msg.forward_from_chat.username);
  }
  if (msg.forward_origin?.type === 'channel' && msg.forward_origin.chat?.username) {
    return cleanUsername(msg.forward_origin.chat.username);
  }
  return '';
}

/**
 * Extracts unique EVM and Solana contract address candidates from text.
 * Checks EVM first so hex suffixes are not mistakenly matched as base58.
 */
function extractContractAddresses(text) {
  if (!text || typeof text !== 'string') return [];

  const found = [];
  const seen = new Set();

  EVM_REGEX.lastIndex = 0;
  let match;
  while ((match = EVM_REGEX.exec(text)) !== null) {
    const ca = match[1];
    const key = normalizeCa(ca);
    if (!seen.has(key)) {
      seen.add(key);
      found.push(ca);
    }
  }

  SOL_REGEX.lastIndex = 0;
  while ((match = SOL_REGEX.exec(text)) !== null) {
    const ca = match[1];
    const key = normalizeCa(ca);
    if (!seen.has(key)) {
      seen.add(key);
      found.push(ca);
    }
  }

  return found.slice(0, MAX_CANDIDATES_PER_POST);
}

/**
 * Fetches the highest-liquidity pair from DexScreener for a contract address.
 * Throws a rate-limit error object on HTTP 429 so callers can back off cleanly.
 */
async function fetchBestPair(ca) {
  if (Date.now() < rateLimitUntil) {
    return null;
  }

  try {
    const url = `https://api.dexscreener.com/latest/dex/tokens/${encodeURIComponent(ca)}`;
    const { data } = await http.get(url);

    if (!data || !Array.isArray(data.pairs) || data.pairs.length === 0) {
      return null;
    }

    let bestPair = null;
    let bestLiquidity = -1;

    for (const pair of data.pairs) {
      const price = Number(pair?.priceUsd);
      if (!Number.isFinite(price) || price <= 0) continue;

      const liquidity = Number(pair?.liquidity?.usd);
      const safeLiquidity = Number.isFinite(liquidity) ? liquidity : 0;

      if (safeLiquidity > bestLiquidity) {
        bestLiquidity = safeLiquidity;
        bestPair = pair;
      }
    }

    if (!bestPair) return null;

    const fallbackUrl = `https://dexscreener.com/search?q=${encodeURIComponent(ca)}`;
    const rawUrl =
      typeof bestPair.url === 'string' && bestPair.url.startsWith('http')
        ? bestPair.url
        : fallbackUrl;

    return {
      symbol: bestPair.baseToken?.symbol || 'TOKEN',
      priceUsd: Number(bestPair.priceUsd),
      dexUrl: rawUrl,
      address: bestPair.baseToken?.address || ca,
    };
  } catch (err) {
    const status = err.response?.status;
    if (status === 429) {
      const retryAfterHeader = Number(err.response?.headers?.['retry-after']);
      const backoffMs =
        Number.isFinite(retryAfterHeader) && retryAfterHeader > 0
          ? retryAfterHeader * 1000
          : 15000;
      rateLimitUntil = Date.now() + backoffMs;
      console.warn(
        `[DexScreener] Rate limited (429). Backing off for ${Math.ceil(backoffMs / 1000)}s.`
      );
      const rateErr = new Error('RATE_LIMITED');
      rateErr.isRateLimit = true;
      throw rateErr;
    }

    console.error(`[DexScreener] Failed to fetch ${ca}: ${status || err.code || err.message}`);
    return null;
  }
}

/**
 * Shared ingestion handler for both read-only source channel posts and private DM forwards.
 */
async function handleIncomingCall(msg, caller, sourceLabel) {
  try {
    const content = msg.text || msg.caption || '';
    const candidates = extractContractAddresses(content);
    if (candidates.length === 0) return;

    const now = Date.now();
    const resolvedCaller = cleanUsername(caller) || DEFAULT_CALLER;

    for (const ca of candidates) {
      const key = normalizeCa(ca);

      // Avoid overwriting an active token within its 24h tracking window
      const existing = trackedTokens.get(key);
      if (existing) {
        if (now - existing.timestamp < MAX_TOKEN_AGE_MS) {
          console.log(`[Skip] Already tracking $${existing.ticker} (${existing.ca})`);
          return;
        }
        trackedTokens.delete(key);
      }

      let pair;
      try {
        pair = await fetchBestPair(ca);
      } catch (err) {
        if (err.isRateLimit) return;
        pair = null;
      }

      if (!pair) continue;

      const tokenRecord = {
        ticker: pair.symbol,
        ca: pair.address,
        caller: resolvedCaller,
        dexUrl: pair.dexUrl,
        initialPrice: pair.priceUsd,
        highestMultiplier: 1,
        timestamp: now,
      };

      trackedTokens.set(normalizeCa(tokenRecord.ca), tokenRecord);
      console.log(
        `[Tracking][${sourceLabel}] $${tokenRecord.ticker} (${tokenRecord.ca}) | Initial: $${tokenRecord.initialPrice} | Caller: @${tokenRecord.caller}`
      );

      // Track the first valid contract address found in this message
      return;
    }
  } catch (err) {
    console.error(`[Ingestion error][${sourceLabel}] ${err.message}`);
  }
}

/**
 * Sends a multiplier alert ONLY to TARGET_CHANNEL_ID (never to SOURCE_CHANNEL_ID).
 * Attempts sendPhoto with BANNER_URL and falls back to sendMessage on failure.
 */
async function sendMultiplierAlert(token, multiplier) {
  if (TARGET_CHANNEL_ID === SOURCE_CHANNEL_ID) {
    console.error('[Guard] Blocked alert because TARGET_CHANNEL_ID equals SOURCE_CHANNEL_ID.');
    return false;
  }

  const safeTicker = escapeHtml(token.ticker);
  const safeCaller = escapeHtml(token.caller || DEFAULT_CALLER);
  const caption = `🚀 <b>$${safeTicker}</b> call of @${safeCaller} just passed <b>${multiplier}x</b>!`;

  const buttons = [
    [
      { text: '🔬 View Details', url: token.dexUrl },
      { text: '🎯 Maestro', url: `https://t.me/maestro?start=${encodeURIComponent(token.ca)}` },
    ],
  ];

  const baseOptions = {
    parse_mode: 'HTML',
    reply_markup: { inline_keyboard: buttons },
  };

  if (BANNER_URL) {
    try {
      await bot.sendPhoto(TARGET_CHANNEL_ID, BANNER_URL, {
        caption,
        ...baseOptions,
      });
      return true;
    } catch (photoErr) {
      console.error(
        `[Telegram] sendPhoto failed for $${token.ticker} (${photoErr.message}). Falling back to sendMessage.`
      );
    }
  }

  try {
    await bot.sendMessage(TARGET_CHANNEL_ID, caption, {
      ...baseOptions,
      disable_web_page_preview: true,
    });
    return true;
  } catch (msgErr) {
    const status = msgErr.response?.statusCode;
    const retryAfter = msgErr.response?.body?.parameters?.retry_after;
    if (status === 429 && retryAfter) {
      console.warn(`[Telegram] Rate limited (429). Retry after ${retryAfter}s.`);
      await sleep(retryAfter * 1000);
    } else {
      console.error(`[Telegram] sendMessage failed for $${token.ticker}: ${msgErr.message}`);
    }
    return false;
  }
}

// ---------------------------------------------------------------------------
// Listeners
// ---------------------------------------------------------------------------

// 1. Read-only listener for SOURCE_CHANNEL_ID (never posts anything back)
bot.on('channel_post', async (msg) => {
  if (!msg?.chat || msg.chat.id.toString() !== SOURCE_CHANNEL_ID) {
    return;
  }

  const caller =
    getForwardedUsername(msg) || cleanUsername(msg.chat.username) || DEFAULT_CALLER;

  await handleIncomingCall(msg, caller, 'SOURCE_CHANNEL');
});

// 2. Private DM listener so you can forward calls from external channels
bot.on('message', async (msg) => {
  if (!msg?.chat || msg.chat.type !== 'private') {
    return;
  }

  const caller = getForwardedUsername(msg) || DEFAULT_CALLER;

  await handleIncomingCall(msg, caller, 'PRIVATE_DM');
});

// ---------------------------------------------------------------------------
// 20-Second Multiplier Monitoring Loop
// ---------------------------------------------------------------------------
const monitorInterval = setInterval(async () => {
  if (isChecking) return;
  if (Date.now() < rateLimitUntil) return;
  if (trackedTokens.size === 0) return;

  isChecking = true;

  try {
    const now = Date.now();

    for (const [key, token] of trackedTokens.entries()) {
      // Remove tokens older than 24 hours
      if (now - token.timestamp >= MAX_TOKEN_AGE_MS) {
        trackedTokens.delete(key);
        console.log(`[Expired] Removed $${token.ticker} (${token.ca}) after 24h`);
        continue;
      }

      let pair;
      try {
        pair = await fetchBestPair(token.ca);
      } catch (err) {
        if (err.isRateLimit) {
          break; // Wait out the rate-limit backoff before retrying
        }
        pair = null;
      }

      if (pair) {
        token.ticker = pair.symbol || token.ticker;
        token.dexUrl = pair.dexUrl || token.dexUrl;

        const multiplier = Math.floor(pair.priceUsd / token.initialPrice);

        if (
          Number.isFinite(multiplier) &&
          multiplier >= 2 &&
          multiplier > token.highestMultiplier
        ) {
          console.log(
            `[Alert] $${token.ticker} hit ${multiplier}x (initial: $${token.initialPrice}, current: $${pair.priceUsd})`
          );
          const sent = await sendMultiplierAlert(token, multiplier);
          if (sent) {
            token.highestMultiplier = multiplier;
          }
        }
      }

      await sleep(REQUEST_GAP_MS);
    }
  } catch (err) {
    console.error(`[Monitor loop error] ${err.message}`);
  } finally {
    isChecking = false;
  }
}, CHECK_INTERVAL_MS);

// ---------------------------------------------------------------------------
// Graceful Shutdown
// ---------------------------------------------------------------------------
function shutdown(signal) {
  console.log(`Received ${signal}. Shutting down cleanly...`);
  clearInterval(monitorInterval);
  bot.stopPolling().catch(() => {});
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

console.log(
  `Bot started | Source (read-only): ${SOURCE_CHANNEL_ID} | Target: ${TARGET_CHANNEL_ID} | Default Caller: @${DEFAULT_CALLER} | Banner: ${BANNER_URL ? 'configured' : 'none'}`
);
