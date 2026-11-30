import express from 'express';
import path from 'path';
import fs from 'fs/promises';
import { fileURLToPath } from 'url';
import { runFetcherJob } from './fetcher.js';
import { githubStoreEnabled, restoreFromGitHub, saveToGitHub } from './github-store.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = process.env.PORT || 3000;
const HOST = '0.0.0.0';
const INTERVAL_MINUTES = 5;

app.use(express.json());

const noCache = res => res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
const mytStamp = (d = new Date()) => `${d.toLocaleString('sv-SE', { timeZone: 'Asia/Kuala_Lumpur' })} MYT`;

// ---------- Telegram config ----------
// Prefer env vars (TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID) on Cloud Run: a token
// saved from the page lives on the container disk and is lost on restart.
const telegramConfig = {
  botToken: process.env.TELEGRAM_BOT_TOKEN || '',
  chatId: process.env.TELEGRAM_CHAT_ID || ''
};
const TG_CONFIG_FILE = path.join(__dirname, 'telegram-config.json');
try {
  const parsed = JSON.parse(await fs.readFile(TG_CONFIG_FILE, 'utf8'));
  if (parsed.botToken) telegramConfig.botToken = parsed.botToken;
  if (parsed.chatId) telegramConfig.chatId = parsed.chatId;
} catch {
  // no saved file
}

// ---------- Job runner ----------
const jobState = {
  isRunning: false,
  lastRunTime: null,
  lastRunStatus: 'idle', // 'idle' | 'running' | 'success' | 'error'
  lastRunSummary: null,
  lastError: null,
  nextRunTime: null,
  intervalMinutes: INTERVAL_MINUTES,
  activeDays: 14,
  provider: 'Grab Dine Out'
};

// Pull the latest data from GitHub before the first scan, so "newly opened"
// detection (and Telegram alerts) survive restarts without duplicates.
const ready = restoreFromGitHub(__dirname).catch(err => console.warn('[GitHub] restore failed:', err.message));

let currentRun = null;

// Runs one scan. If a scan is already running, callers share that run's result
// instead of starting a second one.
function executeFetcher(source) {
  if (currentRun) return currentRun;
  currentRun = (async () => {
    await ready;
    jobState.isRunning = true;
    jobState.lastRunStatus = 'running';
    const started = Date.now();
    console.log(`[Server] Scan started (${source})`);
    try {
      const result = await runFetcherJob({
        days: jobState.activeDays,
        telegramToken: telegramConfig.botToken,
        telegramChatId: telegramConfig.chatId
      });
      jobState.lastRunSummary = { ...result, durationMs: Date.now() - started, source };
      jobState.lastRunStatus = result.serverError ? 'error' : 'success';
      jobState.lastError = result.serverError ? result.serverErrorMessage : null;
      await saveToGitHub(__dirname, `data ${mytStamp()} [skip netlify]`);
      return { success: !result.serverError, result };
    } catch (err) {
      console.error('[Server] Scan failed:', err);
      jobState.lastRunStatus = 'error';
      jobState.lastError = err.message;
      return { success: false, error: err.message };
    } finally {
      jobState.isRunning = false;
      jobState.lastRunTime = new Date().toISOString();
      jobState.nextRunTime = new Date(Date.now() + INTERVAL_MINUTES * 60000).toISOString();
      currentRun = null;
    }
  })();
  return currentRun;
}

// Internal timer. On Cloud Run this only runs while an instance is alive and has
// CPU; the GitHub Actions ping to /api/cron is what keeps checks going 24/7.
setTimeout(() => {
  executeFetcher('server-boot');
  setInterval(() => executeFetcher('interval'), INTERVAL_MINUTES * 60000);
}, 2000);

function refreshIfStale() {
  const stale = !jobState.lastRunTime || Date.now() - new Date(jobState.lastRunTime).getTime() > INTERVAL_MINUTES * 60000;
  if (stale && !currentRun) executeFetcher('stale-refresh');
}

// ---------- API ----------
app.get('/api/status', (req, res) => {
  noCache(res);
  refreshIfStale();
  res.json({
    ...jobState,
    currentTime: new Date().toISOString(),
    telegramAlertsConfigured: Boolean(telegramConfig.botToken && telegramConfig.chatId),
    githubSyncEnabled: githubStoreEnabled
  });
});

// Cron ping (GitHub Actions / cron-job.org). Waits for the scan to finish before
// replying: Cloud Run throttles CPU once a response is sent, so a scan left
// running "in the background" can stall.
app.all(['/api/cron', '/api/cron/'], async (req, res) => {
  noCache(res);
  if (req.method === 'HEAD') return res.status(200).end();
  const run = await executeFetcher('cron');
  res.status(run.success ? 200 : 502).json({
    status: run.success ? 'ok' : 'error',
    provider: 'Grab Dine Out',
    lastRunTime: jobState.lastRunTime,
    summary: run.result || null,
    error: run.error || run.result?.serverErrorMessage || null
  });
});

app.post('/api/run-job', async (req, res) => {
  noCache(res);
  res.json(await executeFetcher('manual'));
});

app.post('/api/telegram-test', async (req, res) => {
  const token = req.body?.botToken || telegramConfig.botToken;
  const chatId = req.body?.chatId || telegramConfig.chatId;
  if (!token || !chatId) {
    return res.status(400).json({ success: false, error: 'Telegram bot token and chat ID are required' });
  }
  try {
    const testMsg = `🔔 Rembayung availability alerts connected!\nTime: ${mytStamp()}`;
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
    res.json({ success: true, message: 'Test message sent to Telegram.' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/availability', async (req, res) => {
  noCache(res);
  refreshIfStale();
  try {
    const content = await fs.readFile(path.join(__dirname, 'availability.json'), 'utf8');
    res.type('application/json').send(content.replace(/^﻿/, ''));
  } catch (err) {
    res.status(500).json({ error: 'Failed to read availability data: ' + err.message });
  }
});

// ---------- Static ----------
app.use((req, res, next) => {
  if (req.path.endsWith('.json')) noCache(res);
  next();
});

// Only these files are public; keeps config / source files from being served.
const PUBLIC_FILES = new Set(['/', '/index.html', '/availability.json', '/opened.json']);
app.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  if (!PUBLIC_FILES.has(req.path) && !req.path.startsWith('/api/')) {
    return res.sendFile(path.join(__dirname, 'index.html'));
  }
  next();
});
app.use(express.static(__dirname, { index: 'index.html', dotfiles: 'deny' }));

app.all('/api/*', (req, res) => {
  res.status(404).json({ error: 'API endpoint not found. Use /api/cron for cron pings.' });
});

app.listen(PORT, HOST, () => {
  console.log(`Rembayung availability server on http://${HOST}:${PORT}`);
  console.log(`GitHub data sync: ${githubStoreEnabled ? 'on' : 'off (set GITHUB_TOKEN to enable)'}`);
});
