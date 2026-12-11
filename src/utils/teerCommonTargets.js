/**
 * Shared dynamic Common Numbers (Direct, House, Ending) calculation engine.
 * Used identically by the Node auto-poller, Cloudflare SSR rollover, and UI cards.
 */

function parseTwoDigit(val) {
  if (val === undefined || val === null) return null;
  const str = String(val).trim();
  if (!/^\d{1,2}$/.test(str)) return null;
  const n = parseInt(str, 10);
  return n >= 0 && n <= 99 ? n : null;
}

function hashSeed(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/**
 * Calculates 3 Houses, 3 Endings, and 6 Direct 2-digit numbers from previous FR & SR.
 * Mirrors traditional Teer sum-difference and house/ending root arithmetic.
 */
export function calculateDailyCommonNumbers(prevFR, prevSR, dateStr = '', gameKey = '') {
  const fr = parseTwoDigit(prevFR);
  const sr = parseTwoDigit(prevSR);
  const seed = hashSeed(`${dateStr}:${gameKey}`);

  let h1, h2, e1, e2, baseFr, baseSr;
  if (fr !== null && sr !== null) {
    baseFr = fr;
    baseSr = sr;
  } else if (fr !== null) {
    baseFr = fr;
    baseSr = (fr + (seed % 73) + 11) % 100;
  } else if (sr !== null) {
    baseFr = (sr + (seed % 67) + 13) % 100;
    baseSr = sr;
  } else {
    baseFr = (seed % 89) + 10;
    baseSr = ((seed >>> 8) % 89) + 10;
  }

  h1 = Math.floor(baseFr / 10);
  h2 = Math.floor(baseSr / 10);
  e1 = baseFr % 10;
  e2 = baseSr % 10;

  // Traditional root derivation: sum + cut (+5 mod 10) + date shift fallback
  const sumH = (h1 + h2) % 10;
  const cutH = (sumH + 5) % 10;
  const sumE = (e1 + e2) % 10;
  const cutE = (sumE + 5) % 10;
  const shiftH = (seed % 9) + 1;
  const shiftE = ((seed >>> 4) % 9) + 1;

  const houseSet = [];
  for (const d of [sumH, h1, cutH, h2, (sumH + shiftH) % 10, (h1 + 3) % 10, (h2 + 7) % 10]) {
    if (!houseSet.includes(d)) houseSet.push(d);
    if (houseSet.length >= 3) break;
  }

  const endingSet = [];
  for (const d of [sumE, e2, cutE, e1, (sumE + shiftE) % 10, (e1 + 4) % 10, (e2 + 6) % 10]) {
    if (!endingSet.includes(d)) endingSet.push(d);
    if (endingSet.length >= 3) break;
  }

  const directSet = [];
  const addDirect = (num) => {
    const formatted = String(((num % 100) + 100) % 100).padStart(2, '0');
    if (!directSet.includes(formatted) && directSet.length < 6) {
      directSet.push(formatted);
    }
  };

  // Sum, difference, and reverse combinations + House-Ending grid cross-pairs
  const sumNum = (baseFr + baseSr) % 100;
  const diffNum = Math.abs(baseFr - baseSr);
  addDirect(sumNum);
  addDirect(diffNum);
  addDirect(houseSet[0] * 10 + endingSet[0]);
  addDirect(houseSet[1] * 10 + endingSet[1]);
  addDirect(houseSet[2] * 10 + endingSet[2]);
  addDirect(houseSet[0] * 10 + endingSet[1]);

  for (const h of houseSet) {
    for (const e of endingSet) {
      addDirect(h * 10 + e);
      if (directSet.length >= 6) break;
    }
    if (directSet.length >= 6) break;
  }

  return {
    direct: directSet,
    house: houseSet,
    ending: endingSet
  };
}

/**
 * Finds the most recent valid (non-xx) previous FR/SR pair for a game from previousRecord + archive list.
 */
export function resolvePreviousPair(gameKey, previousRecord, archiveList = []) {
  const tryRecord = (rec) => {
    if (!rec) return null;
    const fr = parseTwoDigit(rec[`${gameKey}_fr`]);
    const sr = parseTwoDigit(rec[`${gameKey}_sr`]);
    if (fr !== null || sr !== null) {
      return {
        fr: fr !== null ? String(fr).padStart(2, '0') : 'xx',
        sr: sr !== null ? String(sr).padStart(2, '0') : 'xx'
      };
    }
    return null;
  };

  const direct = tryRecord(previousRecord);
  if (direct) return direct;

  if (Array.isArray(archiveList)) {
    for (const row of archiveList) {
      const found = tryRecord(row);
      if (found) return found;
    }
  }
  return { fr: 'xx', sr: 'xx' };
}

/**
 * Updates `common_numbers` on every game object in place using the latest confirmed results.
 */
export function applyDynamicCommonNumbers(games, previousRecord, archiveList = [], dateStr = '') {
  if (!games || typeof games !== 'object') return;
  for (const key of ['shillong', 'khanapara', 'juwai', 'juwai_morning', 'night']) {
    if (!games[key]) continue;
    const prev = resolvePreviousPair(key, previousRecord, archiveList);
    games[key].common_numbers = calculateDailyCommonNumbers(prev.fr, prev.sr, dateStr, key);
  }
}
