import fs from 'fs/promises';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const CONFIG = {
  days: 14,
  partySize: 4,
  minPartySize: 4,
  maxPartySize: 8,
  outFile: path.join(__dirname, 'availability.json'),
  openedFile: path.join(__dirname, 'opened.json'),
  grabRestaurantUrl: 'https://dineout.grab.com/my/en/restaurants/rembayung-kampung-baru--1-C8JDAVKJG2AXVA',
  grabMerchantId: '1-C8JDAVKJG2AXVA',
  grabDeepLink: 'grab://open?screen=MERCHANT_DETAILS&merchant_id=1-C8JDAVKJG2AXVA',
  chopeRidFallback: 'rembayung0926my',
  chopeCountryCode: 'KL',
  chopeSource: 'dineout.grab.com',
  chopeApiBase: 'https://api.chope.co',
  chopeOpenApiBase: 'https://openapi.chope.co',
  chopeWidgetKey: 'sDGt2nqC.G+dG#XVzMv1',
  userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
};

const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

let cachedChopeRid = null;
let cachedChopeRidExpiry = 0;

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function getMytNow() {
  const now = new Date();
  const mytStr = now.toLocaleString('sv-SE', { timeZone: 'Asia/Kuala_Lumpur' }); // "YYYY-MM-DD HH:mm:ss"
  return {
    iso: mytStr,
    formatted: `${mytStr} MYT`,
    dateStr: mytStr.slice(0, 10)
  };
}

function formatChopeDate(isoDate) {
  const [y, m, d] = isoDate.split('-').map(Number);
  return `${d} ${MONTHS_SHORT[m - 1]} ${y}`;
}

function formatMytHHMM(unixSeconds) {
  return new Date(unixSeconds * 1000).toLocaleString('en-GB', {
    timeZone: 'Asia/Kuala_Lumpur',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  });
}

function signChopeParams(params) {
  const clean = {};
  for (const [k, v] of Object.entries(params)) {
    if (v !== null && v !== undefined && k !== 'sign') {
      clean[k] = v;
    }
  }
  clean.t = Math.floor(Date.now() / 1000);
  const keys = Object.keys(clean).sort();
  const qs = keys.map(k => `${k}=${encodeURIComponent(clean[k])}`).join('&');
  clean.sign = crypto.createHash('md5').update(qs + CONFIG.chopeWidgetKey).digest('hex');
  return clean;
}

let pendingChopeRid = null;

// Shares one in-flight lookup between concurrent callers.
function resolveChopeRid() {
  if (cachedChopeRid && Date.now() < cachedChopeRidExpiry) {
    return Promise.resolve(cachedChopeRid);
  }
  pendingChopeRid ||= lookupChopeRid().finally(() => { pendingChopeRid = null; });
  return pendingChopeRid;
}

async function lookupChopeRid() {
  try {
    const res = await fetch(CONFIG.grabRestaurantUrl, {
      headers: {
        'User-Agent': CONFIG.userAgent,
        'Accept': 'text/html,application/xhtml+xml'
      },
      signal: AbortSignal.timeout(12000)
    });
    if (res.ok) {
      const html = await res.text();
      const match = html.match(/chope_merchant_id\\?"\s*:\s*\\?"([a-zA-Z0-9_-]+)\\?"/);
      if (match && match[1]) {
        cachedChopeRid = match[1];
        cachedChopeRidExpiry = Date.now() + 6 * 60 * 60 * 1000;
        console.log(`[Grab] Verified live Chope merchant ID: ${cachedChopeRid}`);
        return cachedChopeRid;
      }
    }
  } catch (err) {
    console.warn(`[Grab] Could not refresh Chope ID from Grab page: ${err.message}`);
  }
  cachedChopeRid = CONFIG.chopeRidFallback;
  cachedChopeRidExpiry = Date.now() + 60 * 60 * 1000;
  return cachedChopeRid;
}

async function callChopeApi(endpoint, params, baseUrl = CONFIG.chopeApiBase) {
  const rid = await resolveChopeRid();
  const signed = signChopeParams({
    from: 'widget_vue',
    lang: 'en_US',
    rid,
    country_code: CONFIG.chopeCountryCode,
    source: CONFIG.chopeSource,
    ...params
  });

  const url = `${baseUrl}${endpoint}?${new URLSearchParams(signed).toString()}`;
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(url, {
        headers: {
          'User-Agent': CONFIG.userAgent,
          'Accept': 'application/json, text/plain, */*',
          'Origin': 'https://booking.chope.co',
          'Referer': 'https://booking.chope.co/'
        },
        signal: AbortSignal.timeout(15000)
      });
      if (res.status === 429) {
        await sleep(1000 * (attempt + 1));
        continue;
      }
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      return await res.json();
    } catch (err) {
      lastErr = err;
      if (attempt < 2) await sleep(600 * (attempt + 1));
    }
  }
  throw lastErr || new Error(`Failed calling ${endpoint}`);
}

async function fetchCalendarInfo(startDate, endDate, partySize) {
  const rid = await resolveChopeRid();
  try {
    const res = await callChopeApi('/bookings/calendar_info', {
      restaurantUID: rid,
      adults: partySize,
      children: 0,
      s_date: startDate,
      e_date: endDate,
      smart: 1
    });
    const byDate = new Map();
    const result = res?.DATA?.result || {};
    for (const [ts, info] of Object.entries(result)) {
      const n = Number(ts);
      if (!Number.isFinite(n) || n <= 0) continue;
      const dStr = new Date(n * 1000).toLocaleString('sv-SE', { timeZone: 'Asia/Kuala_Lumpur' }).slice(0, 10);
      byDate.set(dStr, info);
    }
    return byDate;
  } catch (err) {
    console.warn(`[Grab/Chope] calendar_info failed: ${err.message}`);
    return new Map();
  }
}

// Which section (Dine In / Take Away) a time slot belongs to rarely changes, so
// remember it for a while instead of asking Chope again on every 5-minute run.
const SECTION_CACHE_TTL_MS = 60 * 60 * 1000;
const sectionCache = new Map(); // `${date} ${hhmm} ${party}` -> { value, expires }

async function classifySlotSections(dateStr, hhmm, partySize) {
  const key = `${dateStr} ${hhmm} ${partySize}`;
  const hit = sectionCache.get(key);
  if (hit && hit.expires > Date.now()) return hit.value;
  const value = await classifySlotSectionsUncached(dateStr, hhmm, partySize);
  sectionCache.set(key, { value, expires: Date.now() + SECTION_CACHE_TTL_MS });
  if (sectionCache.size > 5000) {
    for (const [k, v] of sectionCache) if (v.expires <= Date.now()) sectionCache.delete(k);
  }
  return value;
}

async function classifySlotSectionsUncached(dateStr, hhmm, partySize) {
  const res = await callChopeApi('/availability/getsection', {
    adults: partySize,
    children: 0,
    rez_time: `${dateStr} ${hhmm}`,
    mobile: '',
    cc_code: ''
  }, CONFIG.chopeOpenApiBase);

  const sections = res?.DATA?.result;
  if (Array.isArray(sections) && sections.length > 0) {
    let dineIn = false;
    let takeaway = false;
    for (const sec of sections) {
      if (Number(sec.status) !== 1) continue;
      const name = String(sec.section_name || '');
      if (/take\s*away|bungkus|pickup/i.test(name)) {
        takeaway = true;
      } else {
        dineIn = true;
      }
    }
    return { dineIn, takeaway };
  }

  // Fallback to check_conditions if getsection returns empty
  const rid = await resolveChopeRid();
  const [hStr, mStr] = hhmm.split(':');
  const h = Number(hStr);
  const h12 = h % 12 || 12;
  const ap = h >= 12 ? 'pm' : 'am';
  const cc = await callChopeApi('/bookings/check_conditions', {
    restaurantUID: rid,
    DateTime: `${formatChopeDate(dateStr)} ${h12}:${mStr} ${ap}`,
    adults: partySize,
    children: 0,
    wait_list: 0,
    whether_need_recommend: 0
  });
  const availTable = cc?.DATA?.time_availability?.DATA?.available_table;
  const secName = String(availTable?.section_name || '');
  if (!availTable) {
    return { dineIn: false, takeaway: false };
  }
  if (/take\s*away|bungkus|pickup/i.test(secName)) {
    return { dineIn: false, takeaway: true };
  }
  return { dineIn: true, takeaway: false };
}

async function fetchDateSlots(dateStr, partySize) {
  const rid = await resolveChopeRid();
  const da = await callChopeApi('/bookings/date_availability', {
    restaurantUID: rid,
    DateTime: formatChopeDate(dateStr),
    adults: partySize,
    children: 0,
    smart: 1
  });

  const rawSlots = Array.isArray(da?.DATA?.date_availability) ? da.DATA.date_availability : [];
  const bookableSlots = rawSlots.filter(s => s && s.time && !s.waitlist);

  if (bookableSlots.length === 0) {
    return {
      dineIn: [],
      takeaway: [],
      message: da?.DATA?.availability_message || ''
    };
  }

  const uniqueTimes = [...new Set(bookableSlots.map(s => formatMytHHMM(s.time)))].sort();
  const dineIn = [];
  const takeaway = [];

  for (const hhmm of uniqueTimes) {
    try {
      const cls = await classifySlotSections(dateStr, hhmm, partySize);
      if (cls.dineIn) dineIn.push(hhmm);
      if (cls.takeaway) takeaway.push(hhmm);
    } catch (err) {
      console.warn(`[Grab/Chope] section check failed for ${dateStr} ${hhmm} (${partySize} pax): ${err.message}`);
    }
  }

  return { dineIn: dineIn.sort(), takeaway: takeaway.sort(), message: '' };
}

async function sendTelegramAlert(token, chatId, message) {
  if (!token || !chatId) return;
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text: message })
    });
    if (!res.ok) {
      console.warn(`[telegram] Send error HTTP ${res.status}: ${await res.text()}`);
    } else {
      console.log('[telegram] Alert sent successfully');
    }
  } catch (err) {
    console.error(`[telegram] Failed to send alert: ${err.message}`);
  }
}

// Runs `fn` over `items` with at most `limit` in flight.
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

const union = lists => [...new Set(lists.flat())].sort();

// Dine-in date+party pairs that were open in a previous availability.json
// (understands both the per-party format and the old single-party one).
function previousDineInKeys(prevJson) {
  const keys = new Set();
  for (const d of prevJson?.dates || []) {
    if (d.parties) {
      for (const [p, v] of Object.entries(d.parties)) if (v?.dineIn?.length) keys.add(`${d.date}|${p}`);
    } else if (d.available && prevJson.partySize) {
      keys.add(`${d.date}|${prevJson.partySize}`);
    }
  }
  return keys;
}

export async function runFetcherJob(options = {}) {
  const partySizes = [];
  for (let p = CONFIG.minPartySize; p <= CONFIG.maxPartySize; p++) partySizes.push(p);
  const rawDays = parseInt(options.days ?? CONFIG.days, 10);
  const days = Number.isFinite(rawDays) ? Math.min(21, Math.max(1, rawDays)) : CONFIG.days;

  const telegramToken = options.telegramToken || process.env.TELEGRAM_BOT_TOKEN || '';
  const telegramChatId = options.telegramChatId || process.env.TELEGRAM_CHAT_ID || '';

  const mytNow = getMytNow();
  console.log(`\n--- [Fetcher] Grab Dine Out check for ${partySizes[0]}-${partySizes[partySizes.length - 1]} pax (${days} days) at ${mytNow.formatted} ---`);

  // Previous run, to detect newly opened dine-in slots
  let prevJson = null;
  try {
    prevJson = JSON.parse((await fs.readFile(CONFIG.outFile, 'utf8')).replace(/^﻿/, ''));
  } catch (err) {
    console.log('[Fetcher] No previous availability file:', err.message);
  }
  const prevKeys = previousDineInKeys(prevJson);

  let openedData = { dineIn: {}, takeaway: {} };
  try {
    openedData = JSON.parse((await fs.readFile(CONFIG.openedFile, 'utf8')).replace(/^﻿/, ''));
    if (!openedData.dineIn) openedData.dineIn = {};
    if (!openedData.takeaway) openedData.takeaway = {};
  } catch {
    // initialize fresh
  }

  const dateList = [];
  for (let i = 0; i < days; i++) {
    const d = new Date(Date.now() + 8 * 3600 * 1000 + i * 86400 * 1000);
    dateList.push({ dateStr: d.toISOString().slice(0, 10), day: DAY_NAMES[d.getUTCDay()] });
  }

  // One calendar call per party size tells us which dates are worth checking.
  const calendars = new Map();
  await mapLimit(partySizes, 3, async p => {
    calendars.set(p, await fetchCalendarInfo(dateList[0].dateStr, dateList[dateList.length - 1].dateStr, p));
  });

  // Slots for every (date, party size) the calendar doesn't already rule out.
  const tasks = [];
  for (const { dateStr } of dateList) {
    for (const p of partySizes) tasks.push({ dateStr, p });
  }
  const cells = new Map(); // `${date}|${p}` -> { dineIn, takeaway, note, error }
  await mapLimit(tasks, 4, async ({ dateStr, p }) => {
    const cal = calendars.get(p)?.get(dateStr);
    if (cal && cal.status !== 'open') {
      cells.set(`${dateStr}|${p}`, { dineIn: [], takeaway: [], note: cal.note || cal.status, error: false });
      return;
    }
    try {
      const r = await fetchDateSlots(dateStr, p);
      cells.set(`${dateStr}|${p}`, { dineIn: r.dineIn, takeaway: r.takeaway, note: r.message ? 'fully booked' : '', error: false });
    } catch (err) {
      console.warn(`  ${dateStr} (${p} pax): error (${err.message})`);
      cells.set(`${dateStr}|${p}`, { dineIn: [], takeaway: [], note: 'error', error: true });
    }
  });

  const results = [];
  let errorDates = 0;
  for (const { dateStr, day } of dateList) {
    const parties = {};
    let allError = true;
    for (const p of partySizes) {
      const c = cells.get(`${dateStr}|${p}`);
      if (!c.error) allError = false;
      parties[p] = { dineIn: c.dineIn, takeaway: c.takeaway, note: c.note };
    }
    if (allError) errorDates++;

    const dineInParties = partySizes.filter(p => parties[p].dineIn.length > 0);
    const takeawayParties = partySizes.filter(p => parties[p].takeaway.length > 0);
    const times = union(dineInParties.map(p => parties[p].dineIn));
    const takeawayTimes = union(takeawayParties.map(p => parties[p].takeaway));
    const isAvailable = times.length > 0;
    const isTakeaway = takeawayTimes.length > 0;

    if (isAvailable && !openedData.dineIn[dateStr]) openedData.dineIn[dateStr] = mytNow.iso;
    if (isTakeaway && !openedData.takeaway[dateStr]) openedData.takeaway[dateStr] = mytNow.iso;

    // A note for closed days: prefer the restaurant's own calendar wording.
    let note = '';
    if (allError) note = 'error';
    else if (!isAvailable) {
      const notes = partySizes.map(p => parties[p].note).filter(n => n && n !== 'error');
      note = notes.find(n => n !== 'fully booked' && n !== 'open') || notes[0] || 'no dine-in yet';
    }
    const calStatuses = partySizes.map(p => calendars.get(p)?.get(dateStr)?.status).filter(Boolean);

    results.push({
      date: dateStr,
      day,
      available: isAvailable,
      times,
      dineInParties,
      takeaway: isTakeaway,
      takeawayTimes,
      takeawayParties,
      parties,
      calendarStatus: calStatuses.includes('open') ? 'open' : (calStatuses[0] || null),
      note,
      dineInOpenedAt: isAvailable ? openedData.dineIn[dateStr] || null : null,
      takeawayOpenedAt: isTakeaway ? openedData.takeaway[dateStr] || null : null
    });

    const fmt = (ps, key) => ps.map(p => `${p}pax[${parties[p][key].join(',')}]`).join(' ');
    console.log(`  ${dateStr} (${day}): dine-in ${dineInParties.length ? fmt(dineInParties, 'dineIn') : '-'} | takeaway ${takeawayParties.length ? fmt(takeawayParties, 'takeaway') : '-'}${note ? ` (${note})` : ''}`);
  }

  const serverError = results.length > 0 && errorDates === results.length;
  const serverErrorMessage = serverError ? 'Unable to reach Grab Dine Out / Chope availability servers. Will retry automatically.' : '';

  let furthest = null;
  for (const r of results) {
    if ((r.available || r.takeaway) && (!furthest || r.date > furthest)) furthest = r.date;
  }
  const windowDays = furthest
    ? Math.round((new Date(furthest).getTime() - new Date(mytNow.dateStr).getTime()) / 86400000)
    : null;

  // Telegram: one message per date that has a dine-in party size that wasn't open last run.
  // Skipped when there is no previous data (first run) so it doesn't alert on everything.
  let newlyOpenedCount = 0;
  if (!serverError && prevJson) {
    for (const r of results) {
      const fresh = r.dineInParties.filter(p => !prevKeys.has(`${r.date}|${p}`));
      if (fresh.length === 0) continue;
      newlyOpenedCount++;
      const msg = [
        'Rembayung DINE-IN OPEN (Grab Dine Out)!',
        `Date: ${r.date} (${r.day})`,
        ...fresh.map(p => `${p} pax: ${r.parties[p].dineIn.join(', ')}`),
        'Book: Grab app > Dine Out > Book a Table > Rembayung - Kampung Baru',
        CONFIG.grabRestaurantUrl
      ].join('\n');
      console.log(msg);
      await sendTelegramAlert(telegramToken, telegramChatId, msg);
    }
  }

  // Don't overwrite good data with an all-error run; just flag the error.
  if (serverError && prevJson) {
    prevJson.serverError = true;
    prevJson.serverErrorMessage = serverErrorMessage;
    prevJson.serverErrorAt = mytNow.formatted;
    await fs.writeFile(CONFIG.outFile, JSON.stringify(prevJson, null, 2), 'utf8');
  } else {
    await fs.writeFile(CONFIG.openedFile, JSON.stringify(openedData, null, 2), 'utf8');
    const outputData = {
      lastUpdated: mytNow.formatted,
      provider: 'Grab Dine Out',
      partySizes,
      minPartySize: CONFIG.minPartySize,
      maxPartySize: CONFIG.maxPartySize,
      note: 'Live availability via Grab Dine Out (Chope) for every party size. Dine-in and takeaway are shown separately.',
      bookingPage: CONFIG.grabRestaurantUrl,
      appDeepLink: CONFIG.grabDeepLink,
      furthestBookable: furthest,
      bookingWindowDays: windowDays,
      queueActive: false,
      queueWaitMins: 0,
      queueMessage: '',
      queueDetectedAt: null,
      serverError,
      serverErrorMessage,
      serverErrorAt: serverError ? mytNow.formatted : null,
      dates: results
    };
    await fs.writeFile(CONFIG.outFile, JSON.stringify(outputData, null, 2), 'utf8');
  }
  console.log(`--- [Fetcher] Done. ${results.length} dates x ${partySizes.length} party sizes -> ${CONFIG.outFile} ---\n`);

  return {
    success: !serverError,
    provider: 'Grab Dine Out',
    lastUpdated: mytNow.formatted,
    partySizes,
    totalDates: results.length,
    dineInOpenCount: results.filter(r => r.available).length,
    takeawayOpenCount: results.filter(r => r.takeaway).length,
    errorDateCount: errorDates,
    serverError,
    serverErrorMessage,
    furthestBookable: furthest,
    newlyOpenedCount
  };
}

// Allow `node fetcher.js` (used by the GitHub Actions fallback).
if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  runFetcherJob().then(r => {
    console.log(JSON.stringify(r));
    if (r.serverError) process.exitCode = 1;
  }).catch(err => {
    console.error(err);
    process.exitCode = 1;
  });
}
