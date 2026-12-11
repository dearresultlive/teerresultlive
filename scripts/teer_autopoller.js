/**
 * Teer Live Result Auto-Poller
 * Fetches real-time First Round (FR) and Second Round (SR) results
 * for Shillong, Khanapara, Juwai, and Night Teer.
 * 
 * Supports:
 * 1. Direct CDN API: cdn.shillongteerground.com
 * 2. Real-time Multi-game Aggregator: teerresult.com
 * 3. Accurate Indian Standard Time (IST) Date Rollover
 * 4. Flat Schema Archival for previous_teer_archive.json
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dns from 'node:dns';
import { broadcastTeerResult } from './telegram_bot.js';
import { broadcastFacebookTeerResult } from './facebook_publisher.js';
import { resolveRoundConsensus, evaluateMultiSourceConsensus } from '../src/utils/teerConsensusEngine.js';
import { applyDynamicCommonNumbers } from '../src/utils/teerCommonTargets.js';

// Force IPv4 first to avoid IPv6 connect timeouts on Node 18+
dns.setDefaultResultOrder('ipv4first');

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const LIVE_DATA_PATH = path.resolve(__dirname, '../src/data/teer_live_results.json');
const ARCHIVE_PATH = path.resolve(__dirname, '../src/data/previous_teer_archive.json');

// Get current date string formatted as YYYY-MM-DD in Indian Standard Time (IST)
export function getTodayIST() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
}

// Get current hour in IST (0 to 23) safely avoiding 24-hour midnight formatting anomalies
export function getISTHour(d = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Kolkata',
    hour: 'numeric',
    hourCycle: 'h23'
  }).formatToParts(d);
  const hourPart = parts.find((p) => p.type === 'hour');
  return parseInt(hourPart ? hourPart.value : '0', 10);
}

// Get current minutes since midnight in Indian Standard Time (IST)
export function getISTCurrentMinutes(d = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Kolkata',
    hour: 'numeric',
    minute: 'numeric',
    hourCycle: 'h23'
  }).formatToParts(d);
  const hour = parseInt(parts.find((p) => p.type === 'hour')?.value || '0', 10);
  const minute = parseInt(parts.find((p) => p.type === 'minute')?.value || '0', 10);
  return hour * 60 + minute;
}

// Strict time window validator to protect against stale upstream cache declaring rounds early
export function isRoundWindowOpen(gameKey, round, now = new Date()) {
  const cur = getISTCurrentMinutes(now);
  // Earliest allowable draw times in IST (matches official grounds with 5-min buffer)
  const EARLIEST_MINUTES = {
    juwai_morning: { fr: 10 * 60 + 20, sr: 11 * 60 + 20 }, // 10:20 AM / 11:20 AM
    juwai: { fr: 13 * 60 + 35, sr: 14 * 60 + 20 },         // 1:35 PM / 2:20 PM (Draw at 1:45 PM / 2:30 PM)
    shillong: { fr: 15 * 60 + 40, sr: 16 * 60 + 40 },      // 3:40 PM / 4:40 PM (Polo Ground draw at 3:48 PM / 4:48 PM)
    khanapara: { fr: 15 * 60 + 55, sr: 16 * 60 + 25 },     // 3:55 PM / 4:25 PM (Early fast-draw buffer; draw officially 4:00 PM / 4:30 PM)
    night: { fr: 22 * 60 + 50, sr: 23 * 60 + 50 }          // 10:50 PM / 11:50 PM (Shillong Night Archery draw officially 11:10 PM / 12:10 AM)
  };
  const limits = EARLIEST_MINUTES[gameKey];
  if (!limits) return true;
  // Between midnight (00:00) and 2:00 AM IST, night draw from the previous evening may still be concluding
  if (cur < 2 * 60 && gameKey === 'night') {
    return true;
  }
  return cur >= limits[round];
}


// Strictly validate and clean 2-digit numbers (00-99 only)
export function cleanNumber(val) {
  if (val === undefined || val === null) return 'xx';
  const str = String(val).replace(/<[^>]+>/g, '').trim().toLowerCase();
  if (!str || str === '—' || str === '-' || str === '--' || str === '---' || str === 'xx' || str === '??' || str === 'null' || str === 'undefined' || str === 'nan') return 'xx';
  const match = str.match(/^(\d{1,2})$/);
  return match ? match[1].padStart(2, '0') : 'xx';
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 8000) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      ...options,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml,application/json;q=0.9,*/*;q=0.8',
        ...(options.headers || {})
      }
    });
    clearTimeout(timeout);
    return res;
  } catch (err) {
    clearTimeout(timeout);
    throw err;
  }
}

const GAS_SCRAPER_URL = 'https://script.google.com/macros/s/AKfycbwmWnd4UFGtupP0c_pi1wAUZ1VRifXuor3hG6WUFym2MZ2aaoPBbk4mrm47eAglgKA/exec';

// Source 0: Google Apps Script Scraper (Google Datacenter IP, 0% Cloudflare blocking)
async function fetchFromGoogleAppsScript() {
  try {
    const res = await fetchWithTimeout(GAS_SCRAPER_URL, {
      headers: { 'Accept': 'application/json' }
    }, 6000);
    if (res.ok) {
      const data = await res.json();
      if (data && data.games) return data;
    }
  } catch (err) {
    console.warn(`[GAS Poller] Google Apps Script fetch skipped: ${err.message}`);
  }
  return null;
}

// Source 1: Direct CDN API for Shillong Teer
async function fetchShillongCDN() {
  try {
    const res = await fetchWithTimeout('https://cdn.shillongteerground.com/teer/api/results/latest/index.json', {
      headers: {
        'Referer': 'https://shillongteerground.com/',
        'Origin': 'https://shillongteerground.com'
      }
    }, 6000);

    if (res.ok) {
      const data = await res.json();
      return {
        date: data.date,
        fr: cleanNumber(data.first_round),
        sr: cleanNumber(data.second_round)
      };
    }
  } catch (err) {
    console.warn(`[CDN Poller] Shillong CDN fetch skipped: ${err.message}`);
  }
  return null;
}

// Source 2: Multi-Game Aggregator for Shillong, Khanapara, Juwai, and Night Teer
async function fetchAggregatorData() {
  try {
    const res = await fetchWithTimeout('https://teerresult.com', {}, 8000);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const text = await res.text();

    const games = ['shillong', 'khanapara', 'juwai', 'night'];
    const extracted = {};

    // 1. Extract from Next.js server payload (most accurate)
    for (const g of games) {
      const reg = new RegExp('\\\\"id\\\\":\\\\"(' + g + ')\\\\"[\\s\\S]*?\\\\"current_date\\\\":\\\\"([^\\\\]+)\\\\"[\\s\\S]*?\\\\"is_off_day\\\\":(true|false)[\\s\\S]*?\\\\"today\\\\":(null|\\{[^\\}]+\\})[\\s\\S]*?\\\\"previous\\\\":(\\{[^\\}]+\\})');
      const m = text.match(reg);
      if (m) {
        const currentDate = m[2];
        const isOffDay = m[3] === 'true';
        const todayStr = m[4].replace(/\\"/g, '"');
        const prevStr = m[5].replace(/\\"/g, '"');
        const today = todayStr === 'null' ? null : JSON.parse(todayStr);
        const previous = JSON.parse(prevStr);

        extracted[g] = {
          currentDate,
          isOffDay,
          today: today ? {
            fr: cleanNumber(today.first_round),
            sr: cleanNumber(today.second_round)
          } : null,
          previous: previous ? {
            date: previous.date,
            fr: cleanNumber(previous.first_round),
            sr: cleanNumber(previous.second_round)
          } : null
        };
      }
    }

    return extracted;
  } catch (err) {
    console.warn(`[Aggregator Poller] TeerResult fetch skipped: ${err.message}`);
    return null;
  }
}


// Source 3: Dedicated Shillong Night Teer Direct Feed (nightteer.com)
async function fetchNightTeerDirect() {
  try {
    const res = await fetchWithTimeout('https://nightteer.com', {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
      }
    }, 6000);
    if (!res.ok) return null;
    const text = await res.text();
    const dateMatch = text.match(/<h2>\s*(\d{1,2})\/(\d{1,2})\/(\d{4})\s*<\/h2>/i);
    let date = '';
    if (dateMatch) {
      date = dateMatch[3] + '-' + dateMatch[2].padStart(2, '0') + '-' + dateMatch[1].padStart(2, '0');
    }
    const rowMatch = text.match(/<tr[^>]*background-color:\s*cream[^>]*>[\s\S]*?<td[^>]*>([\s\S]*?)<\/td>[\s\S]*?<td[^>]*>([\s\S]*?)<\/td>/i);
    if (date && rowMatch) {
      const fr = cleanNumber(rowMatch[1].replace(/<[^>]+>/g, '').trim());
      const sr = cleanNumber(rowMatch[2].replace(/<[^>]+>/g, '').trim());
      if (fr !== 'xx' || sr !== 'xx') {
        return { date, fr, sr };
      }
    }
  } catch (err) {
    console.warn('[Night Poller] Direct night teer fetch skipped:', err.message);
  }
  return null;
}

// Source 3B: Dedicated Juwai Morning Teer Direct Feed (juwaimorningteer.com)
async function fetchJuwaiMorningDirect() {
  try {
    const res = await fetchWithTimeout('https://juwaimorningteer.com', {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
      }
    }, 9000);
    if (!res.ok) return null;
    const text = await res.text();
    // Match date strictly from the actual result card header (avoid matching <title> which always shows today's date even before box updates)
    const cardMatch = text.match(/(\d{4}-\d{2}-\d{2})\s*<\/b>\s*<\/center>[\s\S]{0,350}?Juwai\s+Morning\s+Teer[\s\S]{0,500}?<div class=["']result_box["'][^>]*background:#fff[\s\S]*?<b[^>]*>([\s\S]*?)<\/b>[\s\S]*?<b[^>]*>([\s\S]*?)<\/b>/i);
    if (cardMatch) {
      const date = cardMatch[1];
      const fr = cleanNumber(cardMatch[2].replace(/<[^>]+>/g, '').trim());
      const sr = cleanNumber(cardMatch[3].replace(/<[^>]+>/g, '').trim());
      if (fr !== 'xx' || sr !== 'xx') {
        return { date, fr, sr };
      }
    }
  } catch (err) {
    console.warn('[Juwai Morning Poller] Direct juwai morning fetch skipped:', err.message);
  }
  return null;
}

// Source 3C: Dedicated Juwai Morning Result JSON API (juwaimorningresult.com/index.json)
async function fetchJuwaiMorningResultJson() {
  try {
    const res = await fetchWithTimeout('https://juwaimorningresult.com/index.json?t=' + Date.now(), {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
        'Accept': 'application/json'
      }
    }, 9000);
    if (!res.ok) return null;
    const json = await res.json();
    if (json && json.date) {
      const parts = json.date.split('/');
      const date = parts.length === 3 ? `${parts[2]}-${parts[1].padStart(2, '0')}-${parts[0].padStart(2, '0')}` : '';
      return {
        date,
        fr: cleanNumber(json.fr),
        sr: cleanNumber(json.sr)
      };
    }
  } catch (err) {
    console.warn('[Juwai Morning JSON Poller] fetch failed:', err.message);
  }
  return null;
}

// Source 3D: Dedicated ShillongTeerGrounds.in Feeder (Juwai Morning & Juwai Day)
async function fetchShillongTeerGrounds() {
  try {
    const res = await fetchWithTimeout('https://shillongteergrounds.in/juwai-teer-result-today/', {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
      }
    }, 6000);
    if (!res.ok) return null;
    const html = await res.text();
    const tables = html.match(/<table[\s\S]*?<\/table>/gi) || [];

    const parseTable = (tableHtml) => {
      const rows = tableHtml.match(/<tr[\s\S]*?<\/tr>/gi) || [];
      if (rows.length < 3) return null;
      const dateMatch = rows[0].match(/(\d{1,2})[\.\/-](\d{1,2})[\.\/-](\d{2,4})/);
      let date = null;
      if (dateMatch) {
        const day = dateMatch[1].padStart(2, '0');
        const month = dateMatch[2].padStart(2, '0');
        const year = dateMatch[3].length === 2 ? `20${dateMatch[3]}` : dateMatch[3];
        date = `${year}-${month}-${day}`;
      }
      const cells = rows[2].match(/<td[\s\S]*?<\/td>/gi) || [];
      if (cells.length < 2) return null;
      return {
        date,
        fr: cleanNumber(cells[0]),
        sr: cleanNumber(cells[1])
      };
    };

    const day = tables[0] ? parseTable(tables[0]) : null;
    const morning = tables[1] ? parseTable(tables[1]) : null;

    return { day, morning };
  } catch (err) {
    console.warn('[STG Poller] fetch failed:', err.message);
  }
  return null;
}

// Source 3E: Dedicated GoodReturns.in Feeder (Juwai Morning & Juwai Day)
async function fetchGoodReturns() {
  try {
    const res = await fetchWithTimeout('https://www.goodreturns.in/juwai-teer-results.html', {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
      }
    }, 6000);
    if (!res.ok) return null;
    const text = await res.text();

    const parseEntry = (regex) => {
      const match = text.match(regex);
      if (!match) return null;
      const dateStr = match[1];
      const dateObj = new Date(dateStr);
      let date = '';
      if (!isNaN(dateObj.getTime())) {
        date = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(dateObj);
      }
      return {
        date,
        fr: cleanNumber(match[2]),
        sr: cleanNumber(match[3])
      };
    };

    const morning = parseEntry(/Juwai\s+Morning\s+Teer\s*\(([^)]+)\):\s*FR\s*(\d{1,2}|xx),\s*SR\s*(\d{1,2}|xx)/i);
    const day = parseEntry(/Juwai\s+Teer\s*\(([^)]+)\):\s*FR\s*(\d{1,2}|xx),\s*SR\s*(\d{1,2}|xx)/i);

    return { morning, day };
  } catch (err) {
    console.warn('[GoodReturns Poller] fetch failed:', err.message);
  }
  return null;
}


// Source 4: Multi-Game Fallback Feed from teerresulttoday.org
async function fetchFromTeerResultToday(targetDate) {
  try {
    const res = await fetchWithTimeout('https://teerresulttoday.org', {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
      }
    }, 6000);
    if (!res.ok) return null;
    const html = await res.text();

    const tDate = targetDate || getTodayIST();
    const [y, m, d] = tDate.split('-');
    const monthsFull = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
    const expectedDate = `${parseInt(d, 10)} ${monthsFull[parseInt(m, 10) - 1]} ${y}`;

    const result = {
      shillong: { fr: 'xx', sr: 'xx' },
      juwai: { fr: 'xx', sr: 'xx' },
      khanapara: { fr: 'xx', sr: 'xx' }
    };

    const cards = [...html.matchAll(/<span class="trs-result-date">([^<]+)<\/span>[\s\S]*?<table[^>]*class="[^"]*trs-table[^"]*"[^>]*>([\s\S]*?)<\/table>/gi)];
    for (const card of cards) {
      const cardDate = card[1].trim();
      if (cardDate !== expectedDate) continue; // Skip stale yesterday boards!

      const tableContent = card[2];
      let gameKey = null;
      if (/Shillong/i.test(tableContent)) gameKey = 'shillong';
      else if (/Juwai/i.test(tableContent)) gameKey = 'juwai';
      else if (/Khanapara/i.test(tableContent)) gameKey = 'khanapara';

      if (!gameKey) continue;

      const rows = [...tableContent.matchAll(/<tr>\s*<td[^>]*>([\s\S]*?)<\/td>\s*<td[^>]*>([\s\S]*?)<\/td>\s*<\/tr>/gi)];
      if (rows.length >= 2) {
        result[gameKey].fr = cleanNumber(rows[1][1].replace(/<[^>]+>/g, '').trim());
        result[gameKey].sr = cleanNumber(rows[1][2].replace(/<[^>]+>/g, '').trim());
      }
    }
    return result;
  } catch (err) {
    return null;
  }
}


// Source 5: Dedicated Official Khanapara Feed (khanaparateer.org)
async function fetchKhanaparaOrg() {
  try {
    const res = await fetchWithTimeout('https://khanaparateer.org', {
      headers: { 'User-Agent': 'Mozilla/5.0' }
    }, 5000);
    if (!res.ok) return null;
    const html = await res.text();
    const today = getTodayIST();
    const [year, month, day] = today.split('-');
    const dayInt = parseInt(day, 10);
    const monthNames = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
    const curMonth = monthNames[parseInt(month, 10) - 1];
    const hasToday = html.includes(`${curMonth} ${dayInt}, ${year}`) || html.includes(`${dayInt} ${curMonth} ${year}`);
    if (!hasToday) return null;

    const circleMatches = [...html.matchAll(/class=["']?today-blue-circle["']?[^>]*>([\s\S]*?)<\/div>/gi)];
    if (circleMatches.length >= 1) {
      const fr = cleanNumber(circleMatches[0][1].replace(/<[^>]+>/g, '').trim());
      const sr = circleMatches.length >= 2 ? cleanNumber(circleMatches[1][1].replace(/<[^>]+>/g, '').trim()) : 'xx';
      if (fr !== 'xx' || sr !== 'xx') {
        return { fr, sr };
      }
    }
  } catch (e) {}
  return null;
}


// Source 6: Direct Real-Time Multi-Game JSON API (instantteerresults.in/results.json)
async function fetchFromInstantTeerResults() {
  try {
    const res = await fetchWithTimeout('https://www.instantteerresults.in/results.json?_t=' + Date.now(), {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
        'Accept': 'application/json'
      }
    }, 5000);
    if (!res.ok) return null;
    const data = await res.json();
    if (!data || !data.date) return null;

    const parseGame = (g) => ({
      fr: cleanNumber(g?.fr),
      sr: cleanNumber(g?.sr)
    });

    return {
      date: data.date,
      shillong: parseGame(data.shillong),
      khanapara: parseGame(data.khanapara),
      juwai: parseGame(data.juwai),
      night: parseGame(data.night)
    };
  } catch (e) {}
  return null;
}


// Source 7: TeerResults.net Table Parser (Shillong)
async function fetchTeerResultsNet(targetDate) {
  try {
    const res = await fetchWithTimeout('https://teerresults.net', {
      headers: { 'User-Agent': 'Mozilla/5.0' }
    }, 5000);
    if (!res.ok) return null;
    const html = await res.text();

    const tDate = targetDate || getTodayIST();
    const [year, month, day] = tDate.split('-');
    const monthsShort = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const expectedShortDate = `${parseInt(day, 10)} ${monthsShort[parseInt(month, 10) - 1]} ${year}`.toLowerCase();

    const m = html.match(/Shillong Teer Result Today[\s\S]*?Date:\s*([0-9]{1,2}\s+[A-Za-z]{3}\s+[0-9]{4})[\s\S]*?<tr>\s*<td[^>]*>([\s\S]*?)<\/td>\s*<td[^>]*>([\s\S]*?)<\/td>/i);
    if (m) {
      const rawDate = m[1].trim();
      if (rawDate.toLowerCase().replace(/\s+/g, ' ') !== expectedShortDate) {
        return null;
      }
      const fr = cleanNumber(m[2].replace(/<[^>]+>/g, '').trim());
      const sr = cleanNumber(m[3].replace(/<[^>]+>/g, '').trim());
      if (fr !== 'xx' || sr !== 'xx') {
        return {
          shillong: {
            date: rawDate,
            fr,
            sr
          }
        };
      }
    }
  } catch (e) {}
  return null;
}

// Source 8: TeerGround.com Live Feeder (Shillong, Khanapara, Juwai)
async function fetchTeerGroundCom() {
  try {
    const res = await fetchWithTimeout('https://teerground.com', {
      headers: { 'User-Agent': 'Mozilla/5.0' }
    }, 5000);
    if (!res.ok) return null;
    const html = await res.text();
    const blocks = [...html.matchAll(/(Shillong|Khanapara|Juwai)<!-- -->\s*Teer Result[\s\S]*?<table[^>]*>([\s\S]*?)<\/table>/gi)];
    const result = {};
    for (const b of blocks) {
      const game = b[1].toLowerCase();
      const table = b[2];
      const dateMatch = table.match(/(\d{4}-\d{2}-\d{2})/);
      const rowMatch = table.match(/<tbody>\s*<tr>\s*<td[^>]*>([\s\S]*?)<\/td>\s*<td[^>]*>([\s\S]*?)<\/td>/i);
      if (rowMatch) {
        const fr = cleanNumber(rowMatch[1].replace(/<[^>]+>/g, '').trim());
        const sr = cleanNumber(rowMatch[2].replace(/<[^>]+>/g, '').trim());
        if (fr !== 'xx' || sr !== 'xx') {
          result[game] = {
            date: dateMatch ? dateMatch[1] : '',
            fr,
            sr
          };
        }
      }
    }
    return Object.keys(result).length > 0 ? result : null;
  } catch (e) {}
  return null;
}

// Source 9: TeerTarget.com Live Hits (Shillong)
async function fetchTeerTargetCom(targetDate) {
  try {
    const res = await fetchWithTimeout('https://teertarget.com', {
      headers: { 'User-Agent': 'Mozilla/5.0' }
    }, 5000);
    if (!res.ok) return null;
    const html = await res.text();
    const todayParts = targetDate
      ? targetDate.split('-').reverse().join('-')
      : new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata' }).format(new Date()).replace(/\//g, '-');

    if (!html.includes(todayParts)) return null;

    const rowMatch = html.match(new RegExp(todayParts + '\\s*<\\/td>\\s*<td[^>]*>\\s*([\\s\\S]*?)\\s*<\\/td>\\s*<td[^>]*>\\s*([\\s\\S]*?)\\s*<\\/td>', 'i'));
    if (rowMatch) {
      const fr = cleanNumber(rowMatch[1].replace(/<[^>]+>/g, '').trim());
      const sr = cleanNumber(rowMatch[2].replace(/<[^>]+>/g, '').trim());
      if (fr !== 'xx' || sr !== 'xx') {
        return {
          shillong: {
            date: targetDate || todayParts,
            fr,
            sr
          }
        };
      }
    }
  } catch (e) {}
  return null;
}


// Source 10: Dedicated Ultra-Fast Feed from teerresults.com (Juwai, Shillong, Khanapara, Night)
async function fetchFromTeerResultsDotCom(targetDate) {
  try {
    const res = await fetchWithTimeout('https://www.teerresults.com/', {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
      }
    }, 5000);
    if (!res.ok) return null;
    const html = await res.text();

    const expectedDate = targetDate
      ? targetDate.split('-').reverse().join('-')
      : new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata' }).format(new Date()).replace(/\//g, '-');
    const expectedDateDot = expectedDate.replace(/-/g, '.');
    const expectedDateSlash = expectedDate.replace(/-/g, '/');

    if (!html.includes(expectedDate) && !html.includes(expectedDateDot) && !html.includes(expectedDateSlash)) return null;

    const result = {};
    const tableRegex = /<table[^>]*>[\s\S]*?<\/table>/gi;
    const tables = [...html.matchAll(tableRegex)];

    for (const t of tables) {
      const tableHtml = t[0];
      let gameKey = null;
      if (/Juwai\s*Teer/i.test(tableHtml)) gameKey = 'juwai';
      else if (/Shillong\s*Teer/i.test(tableHtml)) gameKey = 'shillong';
      else if (/Khanapara\s*Teer/i.test(tableHtml)) gameKey = 'khanapara';
      // Note: Do NOT match teerresults.com 'Night Teer Result' because it is an 8:15 PM Bodoland game, not Shillong Night!

      if (!gameKey) continue;

      // Reject tables that explicitly display a non-today date inside the table itself
      const tableDateMatch = tableHtml.match(/(\d{1,2})[-./](\d{1,2})[-./](\d{4})/);
      if (tableDateMatch) {
        const normalizedTableDate = `${tableDateMatch[1].padStart(2, '0')}-${tableDateMatch[2].padStart(2, '0')}-${tableDateMatch[3]}`;
        if (normalizedTableDate !== expectedDate) continue;
      }

      const rows = [...tableHtml.matchAll(/<tr>[\s\S]*?<\/tr>/gi)];
      if (rows.length >= 3) {
        const resultRow = rows[2][0];
        const cells = [...resultRow.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)];
        if (cells.length >= 2) {
          const fr = cleanNumber(cells[0][1].replace(/<!--[\s\S]*?-->/g, '').replace(/<[^>]+>/g, '').trim());
          const sr = cleanNumber(cells[1][1].replace(/<!--[\s\S]*?-->/g, '').replace(/<[^>]+>/g, '').trim());
          if (fr !== 'xx' || sr !== 'xx') {
            result[gameKey] = {
              date: targetDate || expectedDate.split('-').reverse().join('-'),
              fr,
              sr
            };
          }
        }
      }
    }

    return Object.keys(result).length > 0 ? result : null;
  } catch (err) {
    return null;
  }
}

export async function runPoller() {
  const istNow = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });
  console.log(`[${istNow} IST] Starting Teer auto-poller...`);

  if (!fs.existsSync(LIVE_DATA_PATH)) {
    console.error(`Missing live data file at ${LIVE_DATA_PATH}`);
    return;
  }

  const liveData = JSON.parse(fs.readFileSync(LIVE_DATA_PATH, 'utf-8'));
  let archive = [];
  if (fs.existsSync(ARCHIVE_PATH)) {
    try {
      archive = JSON.parse(fs.readFileSync(ARCHIVE_PATH, 'utf-8'));
    } catch (e) {
      archive = [];
    }
  }

  const todayIST = getTodayIST();
  let updated = false;

  // 1. Fetch remote data sources (GAS -> Shillong CDN -> Aggregator)
  const [
    gasData,
    shillongCDN,
    aggregatorData,
    nightDirect,
    teerTodayData,
    khanaparaOrgData,
    instantData,
    netData,
    groundData,
    targetData,
    teerResultsComData,
    juwaiMorningDirect,
    juwaiMorningJson,
    stgData,
    goodReturnsData
  ] = await Promise.all([
    fetchFromGoogleAppsScript(),
    fetchShillongCDN(),
    fetchAggregatorData(),
    fetchNightTeerDirect(),
    fetchFromTeerResultToday(liveData.date),
    fetchKhanaparaOrg(),
    fetchFromInstantTeerResults(),
    fetchTeerResultsNet(liveData.date),
    fetchTeerGroundCom(),
    fetchTeerTargetCom(liveData.date),
    fetchFromTeerResultsDotCom(liveData.date),
    fetchJuwaiMorningDirect(),
    fetchJuwaiMorningResultJson(),
    fetchShillongTeerGrounds(),
    fetchGoodReturns()
  ]);

  // 2. Day rollover check: Archive yesterday and reset for today
  // Day rollover occurs after 2:00 AM IST on shooting days (Monday to Saturday)
  // This preserves Night Teer and yesterday's results through late-night hours (11 PM - 1:59 AM)
  const currentISTHour = getISTHour();
  const istDateObj = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Kolkata' }));
  const isSunday = istDateObj.getDay() === 0;

  // Rollover occurs after 2:00 AM IST on shooting days (Monday to Saturday)
  // On Sunday, archery grounds are closed under KHASA rules.
  // We keep Saturday's verified results active all day Sunday so visitors can see the latest numbers!
  const isRolloverTime = currentISTHour >= 2 && !isSunday;

  if (liveData.date !== todayIST && isRolloverTime) {
    console.log(`[Day Rollover] Current data date (${liveData.date}) is not today (${todayIST}). Archiving...`);

    // Check if yesterday's confirmed previous data is available from aggregator
    let prevDate = liveData.date;
    let prevShillongFR = liveData.games.shillong?.fr || 'xx';
    let prevShillongSR = liveData.games.shillong?.sr || 'xx';
    let prevKhanaparaFR = liveData.games.khanapara?.fr || 'xx';
    let prevKhanaparaSR = liveData.games.khanapara?.sr || 'xx';
    let prevJuwaiFR = liveData.games.juwai?.fr || 'xx';
    let prevJuwaiSR = liveData.games.juwai?.sr || 'xx';
    let prevJuwaiMorningFR = liveData.games.juwai_morning?.fr || 'xx';
    let prevJuwaiMorningSR = liveData.games.juwai_morning?.sr || 'xx';
    let prevNightFR = liveData.games.night?.fr || 'xx';
    let prevNightSR = liveData.games.night?.sr || 'xx';

    if (aggregatorData) {
      if (aggregatorData.shillong?.previous) {
        prevDate = aggregatorData.shillong.previous.date || prevDate;
        if (prevShillongFR === 'xx' && aggregatorData.shillong.previous.fr !== 'xx') prevShillongFR = aggregatorData.shillong.previous.fr;
        if (prevShillongSR === 'xx' && aggregatorData.shillong.previous.sr !== 'xx') prevShillongSR = aggregatorData.shillong.previous.sr;
      }
      if (aggregatorData.khanapara?.previous) {
        if (prevKhanaparaFR === 'xx' && aggregatorData.khanapara.previous.fr !== 'xx') prevKhanaparaFR = aggregatorData.khanapara.previous.fr;
        if (prevKhanaparaSR === 'xx' && aggregatorData.khanapara.previous.sr !== 'xx') prevKhanaparaSR = aggregatorData.khanapara.previous.sr;
      }
      if (aggregatorData.juwai?.previous) {
        if (prevJuwaiFR === 'xx' && aggregatorData.juwai.previous.fr !== 'xx') prevJuwaiFR = aggregatorData.juwai.previous.fr;
        if (prevJuwaiSR === 'xx' && aggregatorData.juwai.previous.sr !== 'xx') prevJuwaiSR = aggregatorData.juwai.previous.sr;
      }
      if (aggregatorData.night?.previous) {
        if (prevNightFR === 'xx' && aggregatorData.night.previous.fr !== 'xx') prevNightFR = aggregatorData.night.previous.fr;
        if (prevNightSR === 'xx' && aggregatorData.night.previous.sr !== 'xx') prevNightSR = aggregatorData.night.previous.sr;
      }
    }

    // Direct Tier 1 Ground Authority override for rollover archival:
    // Prioritize official night ground feed (nightteer.com) for Shillong Night archive
    if (nightDirect && (nightDirect.date === prevDate || nightDirect.date === liveData.date)) {
      if (nightDirect.fr && nightDirect.fr !== 'xx') prevNightFR = nightDirect.fr;
      if (nightDirect.sr && nightDirect.sr !== 'xx') prevNightSR = nightDirect.sr;
    }

    // Prioritize official juwai morning ground feed for morning archive
    if (juwaiMorningJson && (juwaiMorningJson.date === prevDate || juwaiMorningJson.date === liveData.date)) {
      if (juwaiMorningJson.fr && juwaiMorningJson.fr !== 'xx') prevJuwaiMorningFR = juwaiMorningJson.fr;
      if (juwaiMorningJson.sr && juwaiMorningJson.sr !== 'xx') prevJuwaiMorningSR = juwaiMorningJson.sr;
    }

    // Upsert into archive using FLAT schema
    const existingIndex = archive.findIndex((item) => item.date === prevDate);
    const archiveRow = {
      date: prevDate,
      shillong_fr: prevShillongFR,
      shillong_sr: prevShillongSR,
      khanapara_fr: prevKhanaparaFR,
      khanapara_sr: prevKhanaparaSR,
      juwai_fr: prevJuwaiFR,
      juwai_sr: prevJuwaiSR,
      juwai_morning_fr: prevJuwaiMorningFR,
      juwai_morning_sr: prevJuwaiMorningSR,
      night_fr: prevNightFR,
      night_sr: prevNightSR
    };

    if (existingIndex >= 0) {
      archive[existingIndex] = archiveRow;
    } else {
      archive.unshift(archiveRow);
    }

    // Keep top 30 historical records
    fs.writeFileSync(ARCHIVE_PATH, JSON.stringify(archive.slice(0, 30), null, 2));
    console.log(`[Archive] Saved verified hit numbers for ${prevDate}`);

    // Reset live data for new day
    liveData.date = todayIST;
    const gameKeys = ['shillong', 'khanapara', 'juwai', 'juwai_morning', 'night'];

    for (const key of gameKeys) {
      if (liveData.games[key]) {
        if (isSunday) {
          liveData.games[key].status = 'SUNDAY OFF';
        } else {
          liveData.games[key].fr = 'xx';
          liveData.games[key].sr = 'xx';
          liveData.games[key].status = 'UPCOMING';
          delete liveData.games[key].fr_verification;
          delete liveData.games[key].sr_verification;
          delete liveData.games[key].fr_sources;
          delete liveData.games[key].sr_sources;
        }
      }
    }
    if (!isSunday) {
      applyDynamicCommonNumbers(liveData.games, archiveRow, archive, todayIST);
      liveData.common_numbers_date = todayIST;
    }
    updated = true;
  }

  // Ensure daily common numbers are refreshed cleanly for the active date
  if (liveData.common_numbers_date !== liveData.date) {
    const yesterdayForTargets = archive.find(item => item.date < liveData.date) || archive[0];
    applyDynamicCommonNumbers(liveData.games, yesterdayForTargets, archive, liveData.date);
    liveData.common_numbers_date = liveData.date;
    updated = true;
  }

  // 3. Update declared numbers for Today using 10-Source Byzantine Fault Tolerant Consensus Engine
  const gameKeys = ['shillong', 'khanapara', 'juwai', 'juwai_morning', 'night'];

  // Collect reports across all 10 sources
  const allReports = {
    shillong: [],
    khanapara: [],
    juwai: [],
    juwai_morning: [],
    night: []
  };

  const isToday = liveData.date === todayIST;
  const yesterdayRecord = archive.find(item => item.date < liveData.date) || archive[0];

  const addReport = (game, source, tier, fr, sr) => {
    if (!allReports[game]) return;
    const cleanFR = (isToday && !isRoundWindowOpen(game, 'fr')) ? 'xx' : cleanNumber(fr);
    const cleanSR = (isToday && !isRoundWindowOpen(game, 'sr')) ? 'xx' : cleanNumber(sr);
    // Stale uncleared yesterday table guard (guards full yesterday pair across all tiers)
    if (yesterdayRecord) {
      const yFR = cleanNumber(yesterdayRecord[`${game}_fr`]);
      const ySR = cleanNumber(yesterdayRecord[`${game}_sr`]);
      const rawFR = cleanNumber(fr);
      const rawSR = cleanNumber(sr);
      if (yFR !== 'xx' && ySR !== 'xx' && rawFR === yFR && rawSR === ySR) {
        return;
      }
    }
    if (cleanFR !== 'xx' || cleanSR !== 'xx') {
      allReports[game].push({ source, tier, fr: cleanFR, sr: cleanSR });
    }
  };

  // 1. InstantTeer API (Tier 1 verified machine feed for day games)
  if (instantData && instantData.date === liveData.date) {
    if (instantData.shillong) addReport('shillong', 'instantteer_api', 1, instantData.shillong.fr, instantData.shillong.sr);
    if (instantData.khanapara) addReport('khanapara', 'instantteer_api', 1, instantData.khanapara.fr, instantData.khanapara.sr);
    if (instantData.juwai) addReport('juwai', 'instantteer_api', 1, instantData.juwai.fr, instantData.juwai.sr);
    // Note: instantData.night deliberately excluded to prevent 8:30 PM Bodoland/Assam night cross-bleed into Shillong Night (11:10 PM)
  }

  // 2. Polo Ground CDN (Tier 1 direct machine feed)
  if (shillongCDN && shillongCDN.date === liveData.date) {
    addReport('shillong', 'polo_ground_cdn', 1, shillongCDN.fr, shillongCDN.sr);
  }

  // 3. TeerResultToday (Tier 2)
  if (teerTodayData) {
    if (teerTodayData.shillong) addReport('shillong', 'teerresulttoday', 2, teerTodayData.shillong.fr, teerTodayData.shillong.sr);
    if (teerTodayData.khanapara) addReport('khanapara', 'teerresulttoday', 2, teerTodayData.khanapara.fr, teerTodayData.khanapara.sr);
    if (teerTodayData.juwai) addReport('juwai', 'teerresulttoday', 2, teerTodayData.juwai.fr, teerTodayData.juwai.sr);
  }

  // 4. TeerResult Aggregator (Tier 2)
  if (aggregatorData) {
    for (const g of gameKeys) {
      const agg = aggregatorData[g];
      if (agg?.currentDate === liveData.date && agg.today) {
        addReport(g, 'teerresult_agg', 2, agg.today.fr, agg.today.sr);
      } else if (agg?.previous?.date === liveData.date) {
        addReport(g, 'teerresult_agg', 2, agg.previous.fr, agg.previous.sr);
      }
    }
  }

  // 5. KhanaparaTeer.org Official Direct Feed (Tier 1 Fast-Track)
  if (khanaparaOrgData) {
    addReport('khanapara', 'khanaparateer_org', 1, khanaparaOrgData.fr, khanaparaOrgData.sr);
  }

  // 6. NightTeer.com Official Direct Feed (Tier 1 Fast-Track)
  if (nightDirect && nightDirect.date === liveData.date) {
    addReport('night', 'nightteer_direct', 1, nightDirect.fr, nightDirect.sr);
  }

  // 7. TeerResults.net (Tier 2)
  if (netData && netData.shillong) {
    addReport('shillong', 'teerresults_net', 2, netData.shillong.fr, netData.shillong.sr);
  }

  // 8. TeerGround.com (Tier 2)
  if (groundData) {
    if (groundData.shillong && groundData.shillong.date === liveData.date) addReport('shillong', 'teerground_com', 2, groundData.shillong.fr, groundData.shillong.sr);
    if (groundData.khanapara && groundData.khanapara.date === liveData.date) addReport('khanapara', 'teerground_com', 2, groundData.khanapara.fr, groundData.khanapara.sr);
    if (groundData.juwai && groundData.juwai.date === liveData.date) addReport('juwai', 'teerground_com', 2, groundData.juwai.fr, groundData.juwai.sr);
  }

  // 9. TeerTarget.com (Tier 2)
  if (targetData && targetData.shillong) {
    addReport('shillong', 'teertarget_com', 2, targetData.shillong.fr, targetData.shillong.sr);
  }

  // 10. Google Apps Script Proxy (Tier 2)
  if (gasData && gasData.date === liveData.date && gasData.games) {
    for (const g of gameKeys) {
      if (gasData.games[g]) {
        addReport(g, 'gas_datacenter', 2, gasData.games[g].fr, gasData.games[g].sr);
      }
    }
  }

  // 11. TeerResults.com Ultra-Fast Trusted VIP Feed (Juwai, Shillong, Khanapara) - Tier 1 Fast-Track
  if (teerResultsComData) {
    if (teerResultsComData.juwai) addReport('juwai', 'teerresults_com', 1, teerResultsComData.juwai.fr, teerResultsComData.juwai.sr);
    if (teerResultsComData.shillong) addReport('shillong', 'teerresults_com', 1, teerResultsComData.shillong.fr, teerResultsComData.shillong.sr);
    if (teerResultsComData.khanapara) addReport('khanapara', 'teerresults_com', 1, teerResultsComData.khanapara.fr, teerResultsComData.khanapara.sr);
  }

  // 12. JuwaiMorningTeer.com Direct Feed (Tier 1 Ground Authority)
  if (juwaiMorningDirect && juwaiMorningDirect.date === liveData.date) {
    addReport('juwai_morning', 'juwaimorning_direct', 1, juwaiMorningDirect.fr, juwaiMorningDirect.sr);
  }

  // 13. JuwaiMorningResult.com Official API (Tier 1 Ground Authority)
  if (juwaiMorningJson && juwaiMorningJson.date === liveData.date) {
    addReport('juwai_morning', 'juwaimorning_api', 1, juwaiMorningJson.fr, juwaiMorningJson.sr);
  }

  // 14. ShillongTeerGrounds.in Feeder (Tier 2 Scraper)
  if (stgData) {
    if (stgData.morning && stgData.morning.date === liveData.date) {
      addReport('juwai_morning', 'shillongteergrounds', 2, stgData.morning.fr, stgData.morning.sr);
    }
    if (stgData.day && stgData.day.date === liveData.date) {
      addReport('juwai', 'shillongteergrounds', 2, stgData.day.fr, stgData.day.sr);
    }
  }

  // 15. GoodReturns.in Feeder (Tier 2 Scraper)
  if (goodReturnsData) {
    if (goodReturnsData.morning && goodReturnsData.morning.date === liveData.date) {
      addReport('juwai_morning', 'goodreturns', 2, goodReturnsData.morning.fr, goodReturnsData.morning.sr);
    }
    if (goodReturnsData.day && goodReturnsData.day.date === liveData.date) {
      addReport('juwai', 'goodreturns', 2, goodReturnsData.day.fr, goodReturnsData.day.sr);
    }
  }

  const shillongFR = liveData.games?.shillong?.fr;
  const shillongSR = liveData.games?.shillong?.sr;

  for (const key of gameKeys) {
    const game = liveData.games[key];
    if (!game) continue;
    if (game.locked || game.manual_override) {
      console.log(`[Poller] ${key} is locked by Admin manual override. Skipping.`);
      continue;
    }

    const suspiciousEchosFR = (key === 'khanapara' && shillongFR && shillongFR !== 'xx') ? [shillongFR] : [];
    const suspiciousEchosSR = (key === 'khanapara' && shillongSR && shillongSR !== 'xx') ? [shillongSR] : [];

    const cFR = resolveRoundConsensus(key, 'fr', game.fr, allReports[key], suspiciousEchosFR);
    const cSR = resolveRoundConsensus(key, 'sr', game.sr, allReports[key], suspiciousEchosSR);

    let targetFR = cFR.declaredNumber;
    let targetSR = cSR.declaredNumber;

    if (cFR.status !== 'PENDING' || cSR.status !== 'PENDING') {
      console.log(`[Consensus ${key.toUpperCase()}] FR=${targetFR} (status: ${cFR.status}, votes: ${cFR.voteCount}, sources: [${cFR.sources.join(', ')}]) | SR=${targetSR} (status: ${cSR.status}, votes: ${cSR.voteCount}, sources: [${cSR.sources.join(', ')}])`);
    }

    // Physical safeguard: Only prevent premature updates for today's upcoming rounds
    if (liveData.date === todayIST) {
      if (game.fr === 'xx' && !isRoundWindowOpen(key, 'fr')) targetFR = 'xx';
      if (game.sr === 'xx' && !isRoundWindowOpen(key, 'sr')) targetSR = 'xx';
    }

    let status = 'UPCOMING';
    if (targetFR !== 'xx' && targetSR !== 'xx') {
      status = 'DECLARED';
    } else if (targetFR !== 'xx') {
      status = 'FR DECLARED';
    } else if (isSunday || (aggregatorData && aggregatorData[key]?.isOffDay)) {
      status = 'SUNDAY OFF';
    }

    if (game.fr !== targetFR || game.sr !== targetSR || game.status !== status) {
      console.log(`[Update] ${key.toUpperCase()}: FR=${targetFR}, SR=${targetSR}, Status=${status}`);
      const oldFR = game.fr;
      const oldSR = game.sr;

      game.fr = targetFR;
      game.sr = targetSR;
      game.status = status;
      game.fr_verification = cFR.verification_level;
      game.sr_verification = cSR.verification_level;
      game.fr_sources = cFR.sources;
      game.sr_sources = cSR.sources;
      updated = true;

      // Broadcast to Telegram channel if a new confirmed number was declared or revised
      const frJustDeclared = oldFR === 'xx' && targetFR !== 'xx';
      const srJustDeclared = oldSR === 'xx' && targetSR !== 'xx';
      const frRevised = oldFR !== 'xx' && targetFR !== 'xx' && oldFR !== targetFR;
      const srRevised = oldSR !== 'xx' && targetSR !== 'xx' && oldSR !== targetSR;

      if (frRevised || srRevised) {
        try {
          await broadcastTeerResult({
            gameKey: key,
            gameName: game.name,
            date: liveData.date || todayIST,
            fr: targetFR,
            sr: targetSR,
            frTime: game.fr_time,
            srTime: game.sr_time,
            roundType: 'UPDATE'
          });
        } catch (e) {
          console.warn(`[Telegram] Broadcast failed for ${key}: ${e.message}`);
        }
      } else if (srJustDeclared) {
        try {
          await broadcastTeerResult({
            gameKey: key,
            gameName: game.name,
            date: liveData.date || todayIST,
            fr: targetFR,
            sr: targetSR,
            frTime: game.fr_time,
            srTime: game.sr_time,
            roundType: targetFR !== 'xx' ? 'FULL' : 'SR_ONLY'
          });
        } catch (e) {
          console.warn(`[Telegram] Broadcast failed for ${key}: ${e.message}`);
        }
        try {
          await broadcastFacebookTeerResult({
            gameKey: key,
            gameName: game.name,
            date: liveData.date || todayIST,
            fr: targetFR,
            sr: targetSR,
            frTime: game.fr_time,
            srTime: game.sr_time,
            roundType: targetFR !== 'xx' ? 'FULL' : 'SR_ONLY'
          });
        } catch (e) {
          console.warn(`[Facebook] Broadcast failed for ${key}: ${e.message}`);
        }
      } else if (frJustDeclared) {
        try {
          await broadcastTeerResult({
            gameKey: key,
            gameName: game.name,
            date: liveData.date || todayIST,
            fr: targetFR,
            sr: targetSR,
            frTime: game.fr_time,
            srTime: game.sr_time,
            roundType: 'FR_ONLY'
          });
        } catch (e) {
          console.warn(`[Telegram] Broadcast failed for ${key}: ${e.message}`);
        }
        try {
          await broadcastFacebookTeerResult({
            gameKey: key,
            gameName: game.name,
            date: liveData.date || todayIST,
            fr: targetFR,
            sr: targetSR,
            frTime: game.fr_time,
            srTime: game.sr_time,
            roundType: 'FR_ONLY'
          });
        } catch (e) {
          console.warn(`[Facebook] Broadcast failed for ${key}: ${e.message}`);
        }
      }
    } else {
      let changed = false;
      if (cFR.sources.length > 0 && game.fr_verification !== cFR.verification_level) {
        game.fr_verification = cFR.verification_level;
        game.fr_sources = cFR.sources;
        changed = true;
      }
      if (cSR.sources.length > 0 && game.sr_verification !== cSR.verification_level) {
        game.sr_verification = cSR.verification_level;
        game.sr_sources = cSR.sources;
        changed = true;
      }
      if (changed) updated = true;
    }
  }

  // 4. Save live data if updated
  if (updated) {
    liveData.updated_at = new Date().toISOString();
    fs.writeFileSync(LIVE_DATA_PATH, JSON.stringify(liveData, null, 2));
    console.log(`[Success] Live data updated at ${LIVE_DATA_PATH}`);
  } else {
    console.log(`[Poller] Current live numbers are up-to-date.`);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  runPoller().catch(console.error);
}
