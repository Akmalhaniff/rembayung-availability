import express from 'express';
import path from 'path';
import fs from 'fs/promises';
import { fileURLToPath } from 'url';
import { runFetcherJob } from './fetcher.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = process.env.PORT || 3000;
const HOST = '0.0.0.0';

app.use(express.json());

// Telegram configuration with optional persistent file fallback
const telegramConfig = {
  botToken: process.env.TELEGRAM_BOT_TOKEN || '',
  chatId: process.env.TELEGRAM_CHAT_ID || ''
};

const TG_CONFIG_FILE = path.join(__dirname, 'telegram-config.json');
try {
  const raw = await fs.readFile(TG_CONFIG_FILE, 'utf8');
  const parsed = JSON.parse(raw);
  if (parsed.botToken) telegramConfig.botToken = parsed.botToken;
  if (parsed.chatId) telegramConfig.chatId = parsed.chatId;
} catch {
  // no custom file yet
}

// Debug execution logs (last 5 server runs / cron pings, persisted across restarts)
const MAX_DEBUG_LOGS = 5;
const DEBUG_LOGS_FILE = path.join(__dirname, 'debug-logs.json');
let debugLogs = [];
let debugLogSeq = 1;
let lastCronPing = null;

function formatMytTime(date = new Date()) {
  return `${date.toLocaleString('sv-SE', { timeZone: 'Asia/Kuala_Lumpur' })} MYT`;
}

function extractHttpCode(message) {
  if (!message) return null;
  const m = String(message).match(/\bHTTP\s+(\d{3})\b/i);
  return m ? parseInt(m[1], 10) : null;
}

try {
  const rawLogs = await fs.readFile(DEBUG_LOGS_FILE, 'utf8');
  const parsedLogs = JSON.parse(rawLogs);
  if (Array.isArray(parsedLogs)) {
    debugLogs = parsedLogs.slice(0, MAX_DEBUG_LOGS);
    debugLogSeq = debugLogs.reduce((max, item) => Math.max(max, Number(item.id) || 0), 0) + 1;
  }
} catch {
  // no persisted logs yet
}

async function persistDebugLogs() {
  try {
    await fs.writeFile(DEBUG_LOGS_FILE, JSON.stringify(debugLogs.slice(0, MAX_DEBUG_LOGS), null, 2), 'utf8');
  } catch (err) {
    console.warn('[Server] Could not persist debug-logs.json:', err.message);
  }
}

function createDebugLog(initial) {
  const now = new Date();
  const entry = {
    id: debugLogSeq++,
    timestamp: now.toISOString(),
    timestampMYT: formatMytTime(now),
    source: initial.source || 'scheduler',
    status: initial.status || 'running', // 'running' | 'success' | 'error' | 'skipped'
    httpStatus: initial.httpStatus ?? null,
    upstreamHttpStatus: initial.upstreamHttpStatus ?? null,
    method: initial.method || 'INTERNAL',
    path: initial.path || null,
    userAgent: initial.userAgent || null,
    partySize: initial.partySize ?? null,
    days: initial.days ?? null,
    durationMs: initial.durationMs ?? null,
    summary: initial.summary || '',
    error: initial.error || null
  };
  debugLogs.unshift(entry);
  if (debugLogs.length > MAX_DEBUG_LOGS) {
    debugLogs = debugLogs.slice(0, MAX_DEBUG_LOGS);
  }
  persistDebugLogs();
  return entry;
}

function updateDebugLog(entry, patch) {
  if (!entry) return;
  Object.assign(entry, patch);
  persistDebugLogs();
}

// Background job state tracking
const jobState = {
  isRunning: false,
  lastRunTime: null,
  lastRunStatus: 'idle', // 'idle' | 'running' | 'success' | 'error'
  lastRunSummary: null,
  lastError: null,
  nextRunTime: null,
  intervalMinutes: 5,
  triggerCount: 0,
  activePartySize: 3,
  activeDays: 14,
  provider: 'Grab Dine Out'
};

function clampPartySize(val, fallback = jobState.activePartySize) {
  const n = parseInt(val, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(8, Math.max(3, n));
}

function clampDays(val, fallback = jobState.activeDays) {
  const n = parseInt(val, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(21, Math.max(1, n));
}

async function executeFetcher(triggerSource = 'scheduler', options = {}) {
  const partySize = clampPartySize(options.partySize, jobState.activePartySize);
  const days = clampDays(options.days, jobState.activeDays);
  const reqMeta = options.reqMeta || {};

  if (jobState.isRunning) {
    if (triggerSource === 'external-cron-webhook' || triggerSource === 'manual-ui') {
      createDebugLog({
        source: triggerSource,
        status: 'skipped',
        httpStatus: 200,
        method: reqMeta.method || 'INTERNAL',
        path: reqMeta.path || null,
        userAgent: reqMeta.userAgent || null,
        partySize,
        days,
        durationMs: 0,
        summary: 'Skipped: a Grab Dine Out scan was already in progress.'
      });
    }
    return {
      success: false,
      message: 'Job is already in progress',
      jobState
    };
  }

  if (triggerSource === 'manual-ui') {
    jobState.activePartySize = partySize;
    jobState.activeDays = days;
  }

  jobState.isRunning = true;
  jobState.lastRunStatus = 'running';
  jobState.triggerCount++;

  const startedAt = Date.now();
  const logEntry = createDebugLog({
    source: triggerSource,
    status: 'running',
    httpStatus: reqMeta.httpStatus ?? null,
    method: reqMeta.method || 'INTERNAL',
    path: reqMeta.path || null,
    userAgent: reqMeta.userAgent || null,
    partySize,
    days,
    summary: `Scanning Grab Dine Out for party of ${partySize} (${days} days)...`
  });

  console.log(`[Server] Triggering Grab Dine Out fetcher job (source: ${triggerSource}, partySize: ${partySize}, days: ${days})`);

  try {
    const opts = {
      days,
      partySize,
      telegramToken: telegramConfig.botToken,
      telegramChatId: telegramConfig.chatId
    };
    const result = await runFetcherJob(opts);
    const durationMs = Date.now() - startedAt;
    jobState.lastRunTime = new Date().toISOString();

    if (result.serverError) {
      const upstreamCode = extractHttpCode(result.serverErrorMessage);
      jobState.lastRunStatus = 'error';
      jobState.lastRunSummary = result;
      jobState.lastError = result.serverErrorMessage || 'Upstream Grab Dine Out request failed';
      updateDebugLog(logEntry, {
        status: 'error',
        httpStatus: reqMeta.httpStatus ?? (upstreamCode || 502),
        upstreamHttpStatus: upstreamCode,
        durationMs,
        summary: `Upstream Grab Dine Out error across ${result.errorDateCount || result.totalDates}/${result.totalDates} dates.`,
        error: jobState.lastError
      });
      return { success: false, error: jobState.lastError, result, jobState };
    }

    jobState.lastRunStatus = 'success';
    jobState.lastRunSummary = result;
    jobState.lastError = null;
    const partialNote = result.errorDateCount > 0 ? ` (${result.errorDateCount} date error${result.errorDateCount === 1 ? '' : 's'})` : '';
    updateDebugLog(logEntry, {
      status: 'success',
      httpStatus: reqMeta.httpStatus ?? 200,
      upstreamHttpStatus: 200,
      durationMs,
      summary: `Scanned ${result.totalDates} days (pax ${result.partySize}): ${result.dineInOpenCount} dine-in, ${result.takeawayOpenCount} takeaway open${partialNote}.`,
      error: null
    });
    return { success: true, result, jobState };
  } catch (err) {
    const durationMs = Date.now() - startedAt;
    const upstreamCode = extractHttpCode(err.message);
    console.error('[Server] Fetcher job failed:', err);
    jobState.lastRunTime = new Date().toISOString();
    jobState.lastRunStatus = 'error';
    jobState.lastError = err.message;
    updateDebugLog(logEntry, {
      status: 'error',
      httpStatus: reqMeta.httpStatus ?? (upstreamCode || 500),
      upstreamHttpStatus: upstreamCode,
      durationMs,
      summary: `Fetcher execution failed after ${(durationMs / 1000).toFixed(2)}s.`,
      error: err.message || String(err)
    });
    return { success: false, error: err.message, jobState };
  } finally {
    jobState.isRunning = false;
    jobState.nextRunTime = new Date(Date.now() + jobState.intervalMinutes * 60 * 1000).toISOString();
  }
}

// Background scheduler: runs every 5 minutes
const INTERVAL_MS = jobState.intervalMinutes * 60 * 1000;
jobState.nextRunTime = new Date(Date.now() + 2000).toISOString();

setTimeout(async () => {
  await executeFetcher('server-boot', { days: jobState.activeDays, partySize: jobState.activePartySize });
  setInterval(() => {
    executeFetcher('cron-interval', { days: jobState.activeDays, partySize: jobState.activePartySize });
  }, INTERVAL_MS);
}, 2000);

function checkStaleAndRefresh() {
  const isStale = !jobState.lastRunTime || (Date.now() - new Date(jobState.lastRunTime).getTime() > jobState.intervalMinutes * 60 * 1000);
  if (!jobState.isRunning && isStale) {
    executeFetcher('stale-auto-refresh', { days: jobState.activeDays, partySize: jobState.activePartySize }).catch(console.error);
  }
}

// API Routes
app.get('/api/status', (req, res) => {
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  checkStaleAndRefresh();
  res.json({
    ...jobState,
    currentTime: new Date().toISOString(),
    telegramAlertsConfigured: Boolean(telegramConfig.botToken && telegramConfig.chatId),
    telegramChatIdMasked: telegramConfig.chatId ? `${telegramConfig.chatId.slice(0, 4)}...` : null,
    debugLogs: debugLogs.slice(0, MAX_DEBUG_LOGS),
    lastCronPing
  });
});

// Debug Logs endpoint: returns last 5 server execution logs for diagnosing cron / HTTP issues
app.get('/api/debug-logs', (req, res) => {
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.json({
    maxLogs: MAX_DEBUG_LOGS,
    logs: debugLogs.slice(0, MAX_DEBUG_LOGS),
    lastCronPing,
    serverTime: new Date().toISOString(),
    serverTimeMYT: formatMytTime(),
    cronPath: '/api/cron'
  });
});

app.delete('/api/debug-logs', async (req, res) => {
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  debugLogs = [];
  await persistDebugLogs();
  res.json({ success: true, logs: [] });
});

// 24/7 Webhook endpoint: external cron services or uptime pingers can call this anytime (GET, POST, HEAD)
app.all(['/api/cron', '/api/cron/'], (req, res) => {
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  const userAgent = (req.get('user-agent') || 'unknown').slice(0, 120);
  const reqMeta = {
    method: req.method,
    path: req.originalUrl || req.path,
    userAgent,
    httpStatus: 200
  };
  lastCronPing = {
    timestamp: new Date().toISOString(),
    timestampMYT: formatMytTime(),
    method: req.method,
    httpStatus: 200,
    userAgent
  };

  if (req.method === 'HEAD') {
    createDebugLog({
      source: 'external-cron-webhook',
      status: 'success',
      httpStatus: 200,
      method: 'HEAD',
      path: reqMeta.path,
      userAgent,
      durationMs: 0,
      summary: 'HEAD /api/cron health check responded HTTP 200 OK.'
    });
    return res.status(200).end();
  }

  const partySize = clampPartySize(req.query?.partySize ?? req.body?.partySize, jobState.activePartySize);
  const days = clampDays(req.query?.days ?? req.body?.days, jobState.activeDays);

  // Immediately return 200 OK so cron-job.org / uptime pingers never timeout
  res.status(200).json({
    status: 'ok',
    provider: 'Grab Dine Out',
    message: 'Cron ping received, check started in background',
    alreadyRunning: jobState.isRunning,
    partySize,
    days,
    lastRunTime: jobState.lastRunTime,
    timestamp: new Date().toISOString()
  });

  // Run the fetcher in the background (or log skipped if already running)
  executeFetcher('external-cron-webhook', { days, partySize, reqMeta }).catch(err => {
    console.error('[Cron] Async background job error:', err.message);
  });
});

// Manual Run Trigger
app.post('/api/run-job', async (req, res) => {
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  const partySize = clampPartySize(req.body?.partySize ?? req.query?.partySize, jobState.activePartySize);
  const days = clampDays(req.body?.days ?? req.query?.days, jobState.activeDays);
  const reqMeta = {
    method: req.method,
    path: req.originalUrl || req.path,
    userAgent: (req.get('user-agent') || 'browser').slice(0, 120),
    httpStatus: 200
  };

  const result = await executeFetcher('manual-ui', { partySize, days, reqMeta });
  res.json(result);
});

// Test or update Telegram credentials
app.post('/api/telegram-test', async (req, res) => {
  const token = req.body?.botToken || telegramConfig.botToken;
  const chatId = req.body?.chatId || telegramConfig.chatId;

  if (!token || !chatId) {
    return res.status(400).json({ success: false, error: 'Telegram bot token and chat ID are required' });
  }

  try {
    const testMsg = `🔔 Rembayung Availability Alert Connected!\nTime: ${new Date().toLocaleString('sv-SE', { timeZone: 'Asia/Kuala_Lumpur' })} MYT\n24/7 background monitor is running.`;
    const tgRes = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text: testMsg })
    });
    const data = await tgRes.json();
    if (!tgRes.ok || !data.ok) {
      return res.status(400).json({ success: false, error: data.description || 'Telegram API returned error' });
    }

    if (req.body?.save) {
      telegramConfig.botToken = token;
      telegramConfig.chatId = chatId;
      await fs.writeFile(TG_CONFIG_FILE, JSON.stringify({ botToken: token, chatId }, null, 2), 'utf8');
    }

    res.json({ success: true, message: 'Test message sent to Telegram successfully!' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/availability', async (req, res) => {
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  checkStaleAndRefresh();
  try {
    const filePath = path.join(__dirname, 'availability.json');
    const content = await fs.readFile(filePath, 'utf8');
    res.type('application/json').send(content.replace(/^\uFEFF/, ''));
  } catch (err) {
    res.status(500).json({ error: 'Failed to read availability data: ' + err.message });
  }
});

// Cache control for static JSON files
app.use((req, res, next) => {
  if (req.path.endsWith('.json')) {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
  }
  next();
});

// Protect private config files from static serving
app.use((req, res, next) => {
  const p = req.path.toLowerCase();
  if (p === '/telegram-config.json' || p === '/.env' || p.endsWith('/.env')) {
    return res.status(404).end();
  }
  next();
});

// Serve static assets from project root
app.use(express.static(__dirname));

// Log 404s on /api/* paths so typos in cronjob URLs show up immediately in Debug Logs
app.all('/api/*', (req, res) => {
  createDebugLog({
    source: 'api-not-found',
    status: 'error',
    httpStatus: 404,
    method: req.method,
    path: req.originalUrl || req.path,
    userAgent: (req.get('user-agent') || 'unknown').slice(0, 120),
    durationMs: 0,
    summary: `Unknown API route requested: ${req.method} ${req.originalUrl || req.path}`,
    error: `HTTP 404 Not Found — valid cron webhook path is /api/cron`
  });
  res.status(404).json({ error: 'API endpoint not found. Use /api/cron for cronjob pings.' });
});

// Express error handler to record unexpected HTTP errors (e.g., malformed JSON 400 / 500)
app.use((err, req, res, next) => {
  const status = err.status || err.statusCode || 500;
  createDebugLog({
    source: 'http-error',
    status: 'error',
    httpStatus: status,
    method: req.method,
    path: req.originalUrl || req.path,
    userAgent: (req.get('user-agent') || 'unknown').slice(0, 120),
    durationMs: 0,
    summary: `HTTP ${status} error while handling ${req.method} ${req.originalUrl || req.path}`,
    error: err.message || 'Internal Server Error'
  });
  res.status(status).json({ error: err.message || 'Internal Server Error' });
});

// Fallback to index.html
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

app.listen(PORT, HOST, () => {
  console.log(`Rembayung Dine-In Availability server running at http://${HOST}:${PORT}`);
  console.log(`Cron scheduler active: auto-fetching every ${jobState.intervalMinutes} minutes`);
});
