import fs from 'fs/promises';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const CONFIG = {
  days: 14,
  partySize: 3,
  minPartySize: 3,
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

async function resolveChopeRid() {
  if (cachedChopeRid && Date.now() < cachedChopeRidExpiry) {
    return cachedChopeRid;
  }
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

async function classifySlotSections(dateStr, hhmm, partySize) {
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

  await Promise.all(uniqueTimes.map(async hhmm => {
    try {
      const cls = await classifySlotSections(dateStr, hhmm, partySize);
      if (cls.dineIn) dineIn.push(hhmm);
      if (cls.takeaway) takeaway.push(hhmm);
    } catch (err) {
      console.warn(`[Grab/Chope] section check failed for ${dateStr} ${hhmm}: ${err.message}`);
    }
  }));

  dineIn.sort();
  takeaway.sort();

  return {
    dineIn,
    takeaway,
    message: ''
  };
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

export async function runFetcherJob(options = {}) {
  const rawParty = parseInt(options.partySize ?? CONFIG.partySize, 10);
  const partySize = Number.isFinite(rawParty)
    ? Math.min(CONFIG.maxPartySize, Math.max(CONFIG.minPartySize, rawParty))
    : CONFIG.partySize;
  const rawDays = parseInt(options.days ?? CONFIG.days, 10);
  const days = Number.isFinite(rawDays) ? Math.min(21, Math.max(1, rawDays)) : CONFIG.days;

  const telegramToken = options.telegramToken || process.env.TELEGRAM_BOT_TOKEN || '';
  const telegramChatId = options.telegramChatId || process.env.TELEGRAM_CHAT_ID || '';

  const mytNow = getMytNow();
  console.log(`\n--- [Fetcher] Starting Grab Dine Out availability check for party of ${partySize} (${days} days) at ${mytNow.formatted} ---`);

  // Read previous availability to detect newly opened dates
  const prevAvail = {};
  try {
    const prevContent = await fs.readFile(CONFIG.outFile, 'utf8');
    const prevJson = JSON.parse(prevContent.replace(/^\uFEFF/, ''));
    if (Array.isArray(prevJson.dates) && prevJson.partySize === partySize) {
      for (const d of prevJson.dates) {
        prevAvail[d.date] = !!d.available;
      }
    }
  } catch (err) {
    console.log('[Fetcher] No previous availability file or failed to read:', err.message);
  }

  // Read opened.json tracking
  let openedData = { dineIn: {}, takeaway: {} };
  try {
    const opContent = await fs.readFile(CONFIG.openedFile, 'utf8');
    openedData = JSON.parse(opContent.replace(/^\uFEFF/, ''));
    if (!openedData.dineIn) openedData.dineIn = {};
    if (!openedData.takeaway) openedData.takeaway = {};
  } catch {
    // initialize fresh
  }

  const dateList = [];
  for (let i = 0; i < days; i++) {
    const d = new Date(Date.now() + 8 * 3600 * 1000 + i * 86400 * 1000);
    dateList.push({
      dateStr: d.toISOString().slice(0, 10),
      day: DAY_NAMES[d.getUTCDay()]
    });
  }

  // Fetch calendar overview once for notes & booking window metadata
  const calendarMap = await fetchCalendarInfo(
    dateList[0].dateStr,
    dateList[dateList.length - 1].dateStr,
    partySize
  );

  let serverError = false;
  let serverErrorMessage = '';
  let errorCount = 0;

  const resultsMap = new Map();
  const CHUNK_SIZE = 4;
  for (let c = 0; c < dateList.length; c += CHUNK_SIZE) {
    const chunk = dateList.slice(c, c + CHUNK_SIZE);
    await Promise.all(chunk.map(async ({ dateStr, day }) => {
      try {
        const calInfo = calendarMap.get(dateStr);
        const { dineIn, takeaway } = await fetchDateSlots(dateStr, partySize);
        const isAvailable = dineIn.length > 0;
        const isTakeaway = takeaway.length > 0;

        if (isAvailable && !openedData.dineIn[dateStr]) {
          openedData.dineIn[dateStr] = mytNow.iso;
        }
        if (isTakeaway && !openedData.takeaway[dateStr]) {
          openedData.takeaway[dateStr] = mytNow.iso;
        }

        let note = '';
        if (!isAvailable) {
          if (calInfo?.note && /within \d+ days/i.test(calInfo.note)) {
            note = calInfo.note;
          } else if (calInfo?.status === 'full' && calInfo?.note) {
            note = calInfo.note;
          } else {
            note = 'no dine-in yet';
          }
        }

        resultsMap.set(dateStr, {
          date: dateStr,
          day,
          available: isAvailable,
          times: dineIn,
          name: '',
          takeaway: isTakeaway,
          takeawayTimes: takeaway,
          takeawayName: '',
          calendarStatus: calInfo?.status || null,
          note,
          dineInOpenedAt: isAvailable ? openedData.dineIn[dateStr] || null : null,
          takeawayOpenedAt: isTakeaway ? openedData.takeaway[dateStr] || null : null
        });

        const diInfo = isAvailable ? `${dineIn.length} dine-in (${dineIn.join(', ')})` : 'no dine-in';
        const taInfo = isTakeaway ? `${takeaway.length} takeaway (${takeaway.join(', ')})` : 'no takeaway';
        console.log(`  ${dateStr} (${day}): ${diInfo} | ${taInfo}`);
      } catch (err) {
        errorCount++;
        console.warn(`  ${dateStr} (${day}): error (${err.message})`);
        resultsMap.set(dateStr, {
          date: dateStr,
          day,
          available: false,
          times: [],
          name: '',
          takeaway: false,
          takeawayTimes: [],
          takeawayName: '',
          note: 'error',
          dineInOpenedAt: null,
          takeawayOpenedAt: null
        });
      }
    }));
    if (c + CHUNK_SIZE < dateList.length) await sleep(120);
  }

  const results = [];
  for (const { dateStr } of dateList) {
    if (resultsMap.has(dateStr)) {
      results.push(resultsMap.get(dateStr));
    }
  }

  if (results.length > 0 && errorCount === results.length) {
    serverError = true;
    serverErrorMessage = 'Unable to reach Grab Dine Out / Chope availability servers. Will retry automatically.';
  }

  // Furthest bookable date (either has open slots OR calendar reports open within booking window)
  let furthest = null;
  for (const r of results) {
    if ((r.available || r.takeaway || r.calendarStatus === 'open') && (!furthest || r.date > furthest)) {
      furthest = r.date;
    }
  }

  let windowDays = null;
  if (furthest) {
    const todayEpoch = new Date(mytNow.dateStr).getTime();
    const furthestEpoch = new Date(furthest).getTime();
    windowDays = Math.round((furthestEpoch - todayEpoch) / (86400 * 1000));
  }

  // Detect newly opened dine-in dates and alert via Telegram
  const newlyOpened = results.filter(r => r.available && prevAvail[r.date] !== true);
  if (newlyOpened.length > 0) {
    console.log(`*** ${newlyOpened.length} NEWLY-OPEN dine-in date(s) detected on Grab! ***`);
    for (const d of newlyOpened) {
      const msg = [
        `Rembayung DINE-IN OPEN (Grab Dine Out)!`,
        `Date: ${d.date} (${d.day})`,
        `Party: ${partySize} pax`,
        `Times: ${d.times.join(', ')}`,
        `Book via Grab Dine Out: ${CONFIG.grabRestaurantUrl}`
      ].join('\n');
      console.log(msg);
      if (telegramToken && telegramChatId) {
        await sendTelegramAlert(telegramToken, telegramChatId, msg);
      }
    }
  }

  try {
    await fs.writeFile(CONFIG.openedFile, JSON.stringify(openedData, null, 2), 'utf8');
  } catch (err) {
    console.error('[Fetcher] Failed to write opened.json:', err);
  }

  const outputData = {
    lastUpdated: mytNow.formatted,
    provider: 'Grab Dine Out',
    partySize,
    minPartySize: CONFIG.minPartySize,
    maxPartySize: CONFIG.maxPartySize,
    note: 'Live availability via Grab Dine Out (Chope). Dine-in and takeaway are shown separately.',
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
  console.log(`--- [Fetcher] Finished Grab check. Wrote ${results.length} dates to ${CONFIG.outFile} ---\n`);

  const openCount = results.filter(r => r.available).length;
  const takeawayCount = results.filter(r => r.takeaway).length;
  const errorDateCount = results.filter(r => r.note === 'error').length;

  return {
    success: !serverError,
    provider: 'Grab Dine Out',
    lastUpdated: mytNow.formatted,
    partySize,
    totalDates: results.length,
    dineInOpenCount: openCount,
    takeawayOpenCount: takeawayCount,
    errorDateCount,
    serverError,
    serverErrorMessage,
    furthestBookable: furthest,
    newlyOpenedCount: newlyOpened.length
  };
}
