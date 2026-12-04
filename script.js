/* =============================================================================
   Odour Device Production Tracker — application logic
   Predictive Edge Pvt. Ltd.

   Architecture
   ------------
   All data access lives in two functions, loadProductionData() and
   saveProduction(). They are the ONLY code that talks to a backend, so the
   source can change without touching the UI.

     • Demo mode  (default): data is read/written in the browser, with sample
                              history seeded on first run.
     • Live mode:            paste your Apps Script Web App URL into CONFIG below
                              — that single change switches the whole app to your
                              Google Sheet. See SETUP.md and Code.gs.

   Both functions are async, so every call site already `await`s them; nothing
   else changes when you go live.
   ========================================================================== */

'use strict';

/* ----------------------------------------------------------------------------
   CONFIG
---------------------------------------------------------------------------- */
const CONFIG = {
  // ▶ TO GO LIVE: paste your deployed Apps Script Web App URL between the quotes.
  //   That is the only change needed. Leave it blank to stay in local demo mode.
  APPS_SCRIPT_URL: 'https://script.google.com/macros/s/AKfycbx5tnjq-aHfULd8J-MP4ZERMuLhoRyT0TJ0HmrsrWry4oQaGorsXUhY5tI-G20tF_SU/exec',

  // Records start date (YYYY-MM-DD). The BASELINES below ARE the totals as of
  // this morning; only rows dated on/after this count. Anything earlier in the
  // Sheet (e.g. older auto-logs) is ignored so a re-baseline always holds.
  // (Must match RECORDS_START in Code.gs.)
  RECORDS_START: '2026-12-04',

  // Per-(customer, type) starting totals as of RECORDS_START
  // (must match BASELINES in Code.gs). Standing stock figures to build on.
  BASELINES: {
    'BPCL-GSM':  { totalDevicesReady: 11,  totalDevicesPacked: 0,  totalCasesInStock: 0 },
    'BPCL-WIFI': { totalDevicesReady: 107, totalDevicesPacked: 32, totalCasesInStock: 0 },
    'IOCL-GSM':  { totalDevicesReady: 0,   totalDevicesPacked: 5,  totalCasesInStock: 0 },
    'IOCL-WIFI': { totalDevicesReady: 0,   totalDevicesPacked: 0,  totalCasesInStock: 0 }
  },

  STORAGE_KEY: 'pe_odour_production_v1', // local persistence key (demo mode only)
};

/** True once an Apps Script URL is configured (i.e. live mode). */
function backendEnabled() {
  return CONFIG.APPS_SCRIPT_URL.trim().length > 0;
}

/* ----------------------------------------------------------------------------
   STATE
---------------------------------------------------------------------------- */
// Each entry: { id, date, devicesReady, totalDevicesReady, devicesPacked, totalDevicesPacked, devicesDispatched, casesPrinted, totalCasesInStock, deviceType, customer, createdAt }
let productionData = [];

/* Cached DOM references (populated in init) */
const els = {};

/* Which customer + device type the dashboard is currently showing. */
let currentCustomer = 'BPCL';
let currentType = 'GSM';

/* Inline icons for the toast (swapped by type) */
const ICON_CHECK =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12l5 5L20 7"/></svg>';
const ICON_ALERT =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 8v5"/><path d="M12 16.5h.01"/><path d="M10.3 3.9 2.4 18a2 2 0 0 0 1.7 3h15.8a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z"/></svg>';

/* ============================================================================
   SMALL UTILITIES
============================================================================ */

/** Today's date as 'YYYY-MM-DD' in LOCAL time (no timezone drift). */
function todayISO() {
  return toISO(new Date());
}

/** Convert a Date to 'YYYY-MM-DD' in local time. */
function toISO(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/** Format an ISO date ('YYYY-MM-DD') for display as 'DD-MM-YYYY'. */
function formatDate(iso) {
  if (!iso || iso.indexOf('-') === -1) return iso || '';
  const [y, m, d] = iso.split('-');
  return `${d}-${m}-${y}`;
}

/** Parse a value to an integer; returns NaN when blank / invalid. */
function toInt(value) {
  if (value === null || value === undefined || String(value).trim() === '') return NaN;
  const n = Number(value);
  return Number.isInteger(n) ? n : NaN;
}

/** Sort helper — newest entry first (by createdAt). */
function byNewest(a, b) {
  return new Date(b.createdAt) - new Date(a.createdAt);
}

/** Normalize a device type to 'GSM' or 'WIFI' (blank/unknown -> GSM). */
function normType(t) {
  return (String(t || '').toUpperCase() === 'WIFI') ? 'WIFI' : 'GSM';
}

/** Normalize a customer to 'BPCL' or 'IOCL' (blank/unknown -> BPCL). */
function normCustomer(c) {
  return (String(c || '').toUpperCase() === 'IOCL') ? 'IOCL' : 'BPCL';
}

/** The stored type / customer of an entry (legacy rows: GSM / BPCL). */
function rowType(e) { return normType(e.deviceType); }
function rowCustomer(e) { return normCustomer(e.customer); }

/* The four production lines, in the order shown in the entry table. */
const COMBOS = [
  { customer: 'BPCL', type: 'WIFI', key: 'BPCL-WIFI' },
  { customer: 'BPCL', type: 'GSM',  key: 'BPCL-GSM'  },
  { customer: 'IOCL', type: 'WIFI', key: 'IOCL-WIFI' },
  { customer: 'IOCL', type: 'GSM',  key: 'IOCL-GSM'  },
];
/** 'BPCL · Wi-Fi' style label for a combo. */
function comboLabel(customer, type) {
  return normCustomer(customer) + ' · ' + (normType(type) === 'WIFI' ? 'Wi-Fi' : 'GSM');
}
/** The key ('BPCL-WIFI' etc.) for the currently selected scope. */
function selectedKey() { return normCustomer(currentCustomer) + '-' + normType(currentType); }

/** Rows for a given customer+type, limited to the current records era
 *  (on/after CONFIG.RECORDS_START). Older rows are ignored so the baseline
 *  always represents the true floor as of that date. */
function rowsForCombo(customer, type) {
  const start = CONFIG.RECORDS_START || '';
  const C = normCustomer(customer);
  const T = normType(type);
  return productionData.filter((e) =>
    rowType(e) === T && rowCustomer(e) === C && String(e.date) >= start);
}

/** Entries for the currently selected customer AND device type. */
function typedRows() {
  return rowsForCombo(currentCustomer, currentType);
}

/** Baseline running totals for a customer+type with no rows yet. */
function baselineFor(customer, type) {
  const b = CONFIG.BASELINES[normCustomer(customer) + '-' + normType(type)]
    || { totalDevicesReady: 0, totalDevicesPacked: 0, totalCasesInStock: 0 };
  return {
    totalDevicesReady: b.totalDevicesReady,
    totalDevicesPacked: b.totalDevicesPacked,
    totalCasesInStock: b.totalCasesInStock,
  };
}

/** Coerce a row coming back from the Sheet into the shape/types the UI expects. */
function normalizeEntry(row) {
  const dateRaw = row.date != null ? String(row.date) : '';
  // casesPrinted is the new column name; fall back to the old "casesInStock".
  const casesPrinted = Number(row.casesPrinted != null ? row.casesPrinted : row.casesInStock) || 0;
  return {
    id: row.id || `row-${dateRaw}-${normCustomer(row.customer)}-${normType(row.deviceType)}`,
    // A date cell may arrive as a full ISO datetime — keep just the day.
    date: dateRaw.length >= 10 ? dateRaw.slice(0, 10) : dateRaw,
    devicesReady: Number(row.devicesReady) || 0,
    totalDevicesReady: Number(row.totalDevicesReady) || 0,
    devicesPacked: Number(row.devicesPacked) || 0,
    totalDevicesPacked: Number(row.totalDevicesPacked) || 0,
    casesPrinted: casesPrinted,
    totalCasesInStock: Number(row.totalCasesInStock) || 0,
    devicesDispatched: Number(row.devicesDispatched) || 0,
    deviceType: normType(row.deviceType),
    customer: normCustomer(row.customer),
    createdAt: row.createdAt ? String(row.createdAt) : new Date().toISOString(),
  };
}

/**
 * Returns true when a date string ('YYYY-MM-DD') falls on a Sunday.
 * 'T00:00:00' forces local time, avoiding a midnight-UTC shift on some phones.
 */
function isOffDay(dateStr) {
  const d = new Date(dateStr + 'T00:00:00');
  return d.getDay() === 0; // every Sunday
}

/**
 * Running totals (ready / packed / stock) as of targetDate for a given
 * customer+type — the latest row on or before that date, or the baseline.
 */
function stateAsOfDateFor(customer, type, targetDate) {
  const prior = rowsForCombo(customer, type)
    .filter((e) => e.date <= targetDate) // on or before the target date
    .sort((a, b) =>
      b.date.localeCompare(a.date)
      || (new Date(b.createdAt) - new Date(a.createdAt))
    );
  if (prior.length) {
    const p = prior[0];
    return {
      totalDevicesReady: p.totalDevicesReady,
      totalDevicesPacked: p.totalDevicesPacked,
      totalCasesInStock: p.totalCasesInStock,
    };
  }
  return baselineFor(customer, type);
}

/** Running totals as of targetDate for the currently selected scope. */
function getStateAsOfDate(targetDate) {
  return stateAsOfDateFor(currentCustomer, currentType, targetDate);
}

/* ============================================================================
   DATA LAYER  — the only functions that talk to a backend.

   WHY fetchWithRetry?
   Google Apps Script Web Apps run on Google's servers and go "cold" after
   sitting idle (no requests for ~10–15 minutes). The first call after an idle
   period can take 5–10 s while Google spins the server back up — longer than
   the browser's default and enough to cause a spurious error even with a
   perfectly good internet connection.

   fetchWithRetry silently retries up to `retries` times with a pause between
   each attempt. Most cold-start failures resolve on the second try, so the
   user never sees the error at all.
============================================================================ */

/**
 * Fetch with automatic retries and a per-attempt timeout.
 *
 * @param {string} url      URL to request
 * @param {object} options  Standard fetch() options
 * @param {number} retries  Maximum number of attempts (default 3)
 * @param {number} delay    Milliseconds to wait between attempts (default 1800)
 * @param {number} timeout  Milliseconds before a single attempt is aborted (default 14000)
 */
async function fetchWithRetry(url, options = {}, retries = 3, delay = 1800, timeout = 14000) {
  let lastErr;
  for (let attempt = 1; attempt <= retries; attempt++) {
    // AbortController lets us cancel a hanging request after `timeout` ms.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    try {
      const res = await fetch(url, { ...options, signal: controller.signal });
      clearTimeout(timer);
      return res;           // success — hand back the Response immediately
    } catch (err) {
      clearTimeout(timer);
      lastErr = err;
      if (attempt < retries) {
        // Wait before the next attempt. The pause also gives a cold-starting
        // Apps Script server a moment to finish warming up.
        await new Promise((r) => setTimeout(r, delay));
      }
    }
  }
  throw lastErr;            // every attempt failed — caller decides what to do
}

/**
 * Ask the Apps Script how many finished devices are in the QC Drive folders for
 * a date (DD-MM-YYYY) — i.e. the files under SOHAM + SARVESH + PETER + CHAITAN + VISHNU
 * for that day. Returns { date, count, breakdown }.
 */
async function fetchReadyCount(dateDDMMYYYY, customer, type) {
  const url = CONFIG.APPS_SCRIPT_URL
    + '?action=readyCount&date=' + encodeURIComponent(dateDDMMYYYY)
    + '&customer=' + encodeURIComponent(customer || 'BPCL')
    + '&type=' + encodeURIComponent(type || 'GSM')
    + '&t=' + Date.now();
  // Eight of these fire together right after load; give a warming instance room.
  const res = await fetchWithRetry(url, { method: 'GET' }, 3, 2000, 22000);
  if (!res.ok) throw new Error('Ready-count failed with status ' + res.status);
  return res.json();
}

/**
 * Ask the Apps Script how many devices were dispatched on a date (ISO
 * YYYY-MM-DD) — rows in SHIPPING DATA whose PACKED DATE is that day.
 * Returns { date, count }.
 */
async function fetchDispatchedCount(isoDate, customer, type) {
  const url = CONFIG.APPS_SCRIPT_URL
    + '?action=dispatchedCount&date=' + encodeURIComponent(isoDate)
    + '&customer=' + encodeURIComponent(customer || 'BPCL')
    + '&type=' + encodeURIComponent(type || 'GSM')
    + '&t=' + Date.now();
  const res = await fetchWithRetry(url, { method: 'GET' }, 3, 2000, 22000);
  if (!res.ok) throw new Error('Dispatched-count failed with status ' + res.status);
  return res.json();
}

/**
 * Load all production entries.
 * LIVE: GET the Apps Script Web App and return the parsed rows.
 * DEMO: read from localStorage (seed sample data on first run).
 */
async function loadProductionData() {
  if (backendEnabled()) {
    // Cache-buster keeps the browser from serving a stale copy.
    const url = CONFIG.APPS_SCRIPT_URL + '?t=' + Date.now();
    // This is the FIRST request of the session, so it eats the Apps Script
    // cold-start cost (the script opens three spreadsheets + Drive). Give it
    // plenty of room: up to 4 tries at 35s each, with longer pauses between.
    const res = await fetchWithRetry(url, { method: 'GET' }, 4, 2500, 35000);
    if (!res.ok) throw new Error('Load failed with status ' + res.status);

    let rows;
    try {
      rows = await res.json();
    } catch (_) {
      // Usually means the deployment access isn't set to "Anyone" and Google
      // returned a sign-in page instead of JSON.
      throw new Error('Unexpected response — check the Web App access is set to "Anyone".');
    }

    productionData = Array.isArray(rows) ? rows.map(normalizeEntry) : [];
    return productionData;
  }

  // ---- DEMO (local) ----
  const stored = readLocal();
  productionData = stored.length ? stored : seedData();
  if (!stored.length) writeLocal(productionData); // persist the seed once
  return productionData;
}

/**
 * After a save times out, reload the Sheet and verify the entry is there.
 * Returns true if found, false if not.
 * (Timeouts often hide successful saves — this confirms reality.)
 */
async function verifySaveSucceeded(entry) {
  try {
    // Give the server a moment to settle after the timeout.
    await new Promise((r) => setTimeout(r, 2000));
    // Reload from the Sheet.
    await loadProductionData();
    // Check if this entry (by date, type, customer, devicesReady) now exists.
    return productionData.some(
      (e) =>
        e.date === entry.date &&
        e.devicesReady === entry.devicesReady &&
        e.deviceType === entry.deviceType &&
        e.customer === entry.customer
    );
  } catch (_) {
    // If we can't even load to verify, assume worst-case: the save failed.
    return false;
  }
}

/**
 * Persist a single new production entry.
 * LIVE: POST it to Apps Script (which appends a Sheet row).
 * DEMO: append to the local array + localStorage.
 */
async function saveProduction(entry) {
  if (backendEnabled()) {
    const res = await fetchWithRetry(CONFIG.APPS_SCRIPT_URL, {
      method: 'POST',
      // text/plain keeps this a "simple" request, so the browser skips the CORS
      // pre-flight that Apps Script can't answer. The body is still JSON.
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify(entry),
    }, 2, 1800, 20000); // max 2 attempts, 1.8s delay, 20s per-attempt timeout (saves can be slow)
    if (!res.ok) throw new Error('Save failed with status ' + res.status);

    productionData.push(entry); // optimistic: the row is now in the Sheet
    return entry;
  }

  // ---- DEMO (local) ----
  productionData.push(entry);
  writeLocal(productionData);
  return entry;
}

/* --- local persistence helpers (demo only; safe if storage is unavailable) --- */
function readLocal() {
  try {
    const raw = localStorage.getItem(CONFIG.STORAGE_KEY);
    return raw ? JSON.parse(raw) : [];
  } catch (_) {
    return []; // private mode / storage disabled -> fall back to in-memory
  }
}
function writeLocal(data) {
  try {
    localStorage.setItem(CONFIG.STORAGE_KEY, JSON.stringify(data));
  } catch (_) {
    /* ignore: in-memory state still works for this session */
  }
}

/* ============================================================================
   BUSINESS LOGIC
============================================================================ */

/** The chronologically latest entry (by date, then createdAt), or null. */
function latestEntry() {
  const rows = typedRows();
  if (!rows.length) return null;
  return rows.slice().sort((a, b) =>
    b.date.localeCompare(a.date)
    || (new Date(b.createdAt) - new Date(a.createdAt))
  )[0];
}

/** Latest running total of assembled-but-not-dispatched devices. */
function getLatestTotalDevicesReady() {
  const e = latestEntry();
  return e ? e.totalDevicesReady : baselineFor(currentCustomer, currentType).totalDevicesReady;
}

/** Latest running total of packed-but-not-dispatched devices. */
function getLatestTotalDevicesPacked() {
  const e = latestEntry();
  return e ? e.totalDevicesPacked : baselineFor(currentCustomer, currentType).totalDevicesPacked;
}

/** Latest running total of printed cases in stock. */
function getLatestTotalCasesInStock() {
  const e = latestEntry();
  return e ? e.totalCasesInStock : baselineFor(currentCustomer, currentType).totalCasesInStock;
}

/* ============================================================================
   RENDERING
============================================================================ */

/** Set all five card values at once (used for loading / error placeholders). */
function setCards(text) {
  els.cardTotalDevicesReady.textContent = text;
  els.cardTotalDevicesPacked.textContent = text;
  els.cardTotalDevicesInHand.textContent = text;
  els.cardTotalCasesStock.textContent = text;
}

/** Update the summary cards from current state. */
function updateDashboard() {
  els.cardTotalDevicesReady.textContent = getLatestTotalDevicesReady();
  els.cardTotalDevicesPacked.textContent = getLatestTotalDevicesPacked();
  // In hand = ready (loose) + packed, both still on the premises
  els.cardTotalDevicesInHand.textContent =
    getLatestTotalDevicesReady() + getLatestTotalDevicesPacked();
  els.cardTotalCasesStock.textContent = getLatestTotalCasesInStock();
}

/** Toggle the history region between table / loading / error. */
function showTableStatus(state) {
  els.historyTable.hidden = state === 'loading' || state === 'error';
  els.historyLoading.hidden = state !== 'loading';
  els.historyError.hidden = state !== 'error';
  if (state !== 'none') els.historyEmpty.hidden = true;
}

/**
 * Render the history table, optionally filtered by a search term.
 * Matches against the displayed date (DD-MM-YYYY).
 */
function renderHistoryTable(filterText = '') {
  const query = filterText.trim().toLowerCase();
  const rows = typedRows()
    .slice()
    .sort(byNewest)
    .filter((e) => {
      if (!query) return true;
      const dateStr = formatDate(e.date).toLowerCase();
      return dateStr.includes(query);
    });

  // Build all rows in one pass, then swap in — avoids layout thrash.
  // Sundays get a gray highlight.
  els.historyBody.innerHTML = rows
    .map((e) => {
      const off = isOffDay(e.date);
      return `
      <tr${off ? ' class="row-offday"' : ''}>
        <td class="cell-muted">${formatDate(e.date)}${off ? ' <span class="offday-badge">Off</span>' : ''}</td>
        <td class="ta-right cell-num">${e.devicesReady}</td>
        <td class="ta-right cell-num cell-strong">${e.totalDevicesReady}</td>
        <td class="ta-right cell-num">${e.devicesPacked}</td>
        <td class="ta-right cell-num cell-strong">${e.totalDevicesPacked}</td>
        <td class="ta-right cell-num">${e.devicesDispatched}</td>
        <td class="ta-right cell-num">${e.casesPrinted}</td>
        <td class="ta-right cell-num cell-strong">${e.totalCasesInStock}</td>
      </tr>`;
    })
    .join('');

  // Empty state — different message for "no data yet" vs "no search matches".
  const empty = rows.length === 0;
  els.historyEmpty.hidden = !empty;
  if (empty) {
    const noData = typedRows().length === 0;
    els.emptyTitle.textContent = noData ? 'No entries in your Sheet yet' : 'No matching entries';
    els.emptyText.textContent = noData
      ? 'Use the form on the left to log today\'s production — it will save directly to your Google Sheet.'
      : 'Try a different date.';
  }

  els.resultCount.textContent = query
    ? `${rows.length} match${rows.length === 1 ? '' : 'es'}`
    : `${typedRows().length} total`;
}

/** Live-update the running-totals preview in the form as the engineer types. */
/** Read a numeric cell value as a non-negative integer (blank/NaN -> 0). */
function cellInt(input) {
  if (!input) return 0;
  const n = toInt(input.value);
  return Number.isNaN(n) ? 0 : Math.max(0, n);
}

function updateSerialPreview() {
  // Live preview of the running totals this entry will produce for the
  // currently selected line (the one the toggles point at).
  const selectedDate = (els.dateInput && els.dateInput.value) ? els.dateInput.value : todayISO();
  const base = getStateAsOfDate(selectedDate);
  const key = selectedKey();

  const devices = cellInt(els.ready[key]);
  const packed = cellInt(els.packed[key]);
  const dispatched = cellInt(els.disp[key]);
  const printed = cellInt(els.casesInput);

  // ready:  + assembled − packed ; packed: + packed − dispatched ; stock: + printed
  const newTotalReady = base.totalDevicesReady + devices - packed;
  const newTotalPacked = base.totalDevicesPacked + packed - dispatched;
  const newTotalStock = base.totalCasesInStock + printed;
  if (els.previewTotalReady) els.previewTotalReady.textContent = newTotalReady;
  if (els.previewTotalPacked) els.previewTotalPacked.textContent = newTotalPacked;
  if (els.previewTotalStock) els.previewTotalStock.textContent = newTotalStock;
  if (els.previewScopeNote) els.previewScopeNote.textContent = comboLabel(currentCustomer, currentType);
}

/* ============================================================================
   AUTO COUNTS FOR ALL FOUR LINES
   "Ready" (from the QC Drive) and "Dispatched" (from SHIPPING DATA) are not
   typed — the Apps Script counts them per customer+type for the selected date.
   We fetch all four lines at once and fill the table's read-only cells. If a
   line's count can't be fetched, that cell becomes editable so a save is never
   blocked.
============================================================================ */

// Guards against out-of-order responses when the date changes quickly.
let countsToken = 0;

// Per-line "who counted it" breakdown from the QC Drive, keyed by combo.
// e.g. { 'BPCL-WIFI': { SOHAM: 0, SARVESH: 0, PETER: 6, CHAITAN: 0, VISHNU: 0 } }
let readyBreakdowns = {};
const QC_PEOPLE_DISPLAY = ['SOHAM', 'SARVESH', 'PETER', 'CHAITAN', 'VISHNU'];

/** Show the QC-person breakdown for the currently selected line. */
function renderReadyBreakdown() {
  if (!els.readyBreakdown) return;
  const b = readyBreakdowns[selectedKey()];
  if (!b) { els.readyBreakdown.hidden = true; return; }
  if (els.breakdownScope) els.breakdownScope.textContent = comboLabel(currentCustomer, currentType);
  if (els.breakdownPeople) {
    els.breakdownPeople.innerHTML = QC_PEOPLE_DISPLAY
      .map((p) => {
        const n = Number(b[p]) || 0;
        return `<span class="person${n > 0 ? ' person--has' : ''}">`
          + `<span class="person__name">${p}</span>`
          + `<span class="person__n">${n}</span>`
          + `</span>`;
      })
      .join('');
  }
  els.readyBreakdown.hidden = false;
}

/** Loading/idle state for the whole entry table. */
function setCountsLoading(on) {
  if (els.recountBtn) els.recountBtn.disabled = on;
  if (els.entryField) els.entryField.classList.toggle('is-loading', on);
  if (on && els.entryHint) els.entryHint.textContent = 'Counting from Google…';
}

/**
 * Fetch Ready + Dispatched for all four lines for the selected date and fill
 * the table cells. No-ops to editable fields in demo mode (no backend).
 */
async function refreshAllCounts() {
  const iso = (els.dateInput && els.dateInput.value) ? els.dateInput.value : todayISO();
  const ddmmyyyy = formatDate(iso); // Drive folders are named DD-MM-YYYY

  if (!backendEnabled()) {
    COMBOS.forEach((c) => {
      if (els.ready[c.key]) els.ready[c.key].readOnly = false;
      if (els.disp[c.key]) els.disp[c.key].readOnly = false;
    });
    if (els.entryHint) els.entryHint.textContent = 'Demo mode — type Ready, Packed and Dispatched for each line.';
    return;
  }

  const myToken = ++countsToken;
  setCountsLoading(true);
  readyBreakdowns = {};
  if (els.readyBreakdown) els.readyBreakdown.hidden = true;
  COMBOS.forEach((c) => {
    if (els.ready[c.key]) { els.ready[c.key].value = ''; els.ready[c.key].readOnly = true; }
    if (els.disp[c.key]) { els.disp[c.key].value = ''; els.disp[c.key].readOnly = true; }
  });

  // Fire all 8 reads together; tag each result so we know where it belongs.
  const tasks = [];
  COMBOS.forEach((c) => {
    tasks.push(
      fetchReadyCount(ddmmyyyy, c.customer, c.type)
        .then((r) => ({ kind: 'ready', key: c.key, count: Number(r && r.count) || 0, breakdown: (r && r.breakdown) || {}, ok: true }))
        .catch(() => ({ kind: 'ready', key: c.key, ok: false }))
    );
    tasks.push(
      fetchDispatchedCount(iso, c.customer, c.type)
        .then((r) => ({ kind: 'disp', key: c.key, count: Number(r && r.count) || 0, ok: true }))
        .catch(() => ({ kind: 'disp', key: c.key, ok: false }))
    );
  });

  const results = await Promise.all(tasks);
  if (myToken !== countsToken) return; // a newer date change superseded this run

  let anyErr = false;
  results.forEach((r) => {
    const input = r.kind === 'ready' ? els.ready[r.key] : els.disp[r.key];
    if (!input) return;
    if (r.ok) {
      input.value = r.count;
      input.readOnly = true;
      input.classList.remove('is-error');
      if (r.kind === 'ready') {
        readyBreakdowns[r.key] = r.breakdown || {};
        // Tooltip on the Ready cell: who counted this line's devices.
        input.title = QC_PEOPLE_DISPLAY
          .map((p) => p + ' ' + (Number((r.breakdown || {})[p]) || 0))
          .join(' · ');
      }
    } else {
      anyErr = true;
      input.readOnly = false; // let the engineer type it so a save isn't blocked
      input.classList.add('is-error');
    }
  });

  setCountsLoading(false);
  if (els.entryHint) {
    els.entryHint.textContent = anyErr
      ? "Couldn't reach Google for some lines — type those in, or press Recount."
      : (ddmmyyyy + '  —  Ready from QC Drive · Dispatched from SHIPPING DATA');
  }
  renderReadyBreakdown();
  updateSerialPreview();
}

/* ============================================================================
   DEVICE-TYPE TOGGLE
============================================================================ */

/** Reflect the active customer + device type in the two toggles. */
function syncScopeToggles() {
  if (els.custBpclBtn && els.custIoclBtn) {
    const bpcl = currentCustomer === 'BPCL';
    els.custBpclBtn.classList.toggle('is-active', bpcl);
    els.custIoclBtn.classList.toggle('is-active', !bpcl);
    els.custBpclBtn.setAttribute('aria-selected', String(bpcl));
    els.custIoclBtn.setAttribute('aria-selected', String(!bpcl));
  }
  if (els.typeGsmBtn && els.typeWifiBtn) {
    const gsm = currentType === 'GSM';
    els.typeGsmBtn.classList.toggle('is-active', gsm);
    els.typeWifiBtn.classList.toggle('is-active', !gsm);
    els.typeGsmBtn.setAttribute('aria-selected', String(gsm));
    els.typeWifiBtn.setAttribute('aria-selected', String(!gsm));
  }
}

/** Highlight the entry-table row for the currently selected line. */
function highlightSelectedRow() {
  const key = selectedKey();
  COMBOS.forEach((c) => {
    if (els.rows[c.key]) els.rows[c.key].classList.toggle('is-selected', c.key === key);
  });
}

/** Repaint the dashboard for the current customer + device type.
 *  The entry table is global (all four lines), so its Ready/Packed/Dispatched
 *  cells are NOT touched here — only the per-line Cases field is reset. */
function repaintForScope() {
  els.casesInput.value = ''; // Cases applies to the selected line only
  clearFieldError('cases');

  highlightSelectedRow();
  renderReadyBreakdown();
  updateDashboard();
  renderHistoryTable(els.searchInput.value || '');
  updateSerialPreview();
}

/** Switch customer (BPCL / IOCL) — the primary scope. */
function setCustomer(customer) {
  const c = normCustomer(customer);
  if (c === currentCustomer) return;
  currentCustomer = c;
  syncScopeToggles();
  repaintForScope();
}

/** Switch device type (GSM / Wi-Fi) — the sub scope. */
function setDeviceType(type) {
  const t = normType(type);
  if (t === currentType) return;
  currentType = t;
  syncScopeToggles();
  repaintForScope();
}

/* ============================================================================
   VALIDATION
============================================================================ */

/**
 * Validate the four Packed fields (one per line) plus Cases. A blank Packed or
 * Cases box counts as 0, so the engineer only fills the lines that packed today.
 * Each line's Packed can't exceed what's available to pack for that line
 * (its total ready as of the date + today's newly-ready count). Shows the first
 * problem under the table and marks the offending cell(s). Returns a boolean.
 */
function validateForm() {
  let ok = true;
  let firstMsg = '';
  const entryDate = els.dateInput.value || todayISO();

  COMBOS.forEach((c) => {
    const packedEl = els.packed[c.key];
    if (packedEl) packedEl.classList.remove('invalid');
    if (!packedEl) return;

    const raw = packedEl.value.trim();
    const packed = raw === '' ? 0 : toInt(raw);
    const readyRaw = toInt(els.ready[c.key] ? els.ready[c.key].value : '');
    const safeReady = !Number.isNaN(readyRaw) && readyRaw > 0 ? readyRaw : 0;
    const base = stateAsOfDateFor(c.customer, c.type, entryDate);
    const availableToPack = base.totalDevicesReady + safeReady;

    if (raw !== '' && (Number.isNaN(packed) || packed < 0)) {
      packedEl.classList.add('invalid');
      ok = false;
      firstMsg = firstMsg || `${comboLabel(c.customer, c.type)}: packed must be a whole number of 0 or more.`;
    } else if (packed > availableToPack) {
      packedEl.classList.add('invalid');
      ok = false;
      firstMsg = firstMsg || `${comboLabel(c.customer, c.type)}: only ${availableToPack} ready to pack.`;
    }
  });

  // Cases printed today (applies to the selected line) — blank counts as 0.
  if (els.casesField) els.casesField.classList.remove('invalid');
  if (els.casesError) els.casesError.textContent = '';
  const cRaw = els.casesInput.value.trim();
  const cases = cRaw === '' ? 0 : toInt(cRaw);
  if (cRaw !== '' && (Number.isNaN(cases) || cases < 0)) {
    if (els.casesField) els.casesField.classList.add('invalid');
    if (els.casesError) els.casesError.textContent = 'Cases printed must be a whole number of 0 or more.';
    ok = false;
  }

  if (els.entryError) els.entryError.textContent = ok ? '' : firstMsg;
  return ok;
}

/** Clear all entry-table + cases validation state. */
function clearEntryErrors() {
  COMBOS.forEach((c) => { if (els.packed[c.key]) els.packed[c.key].classList.remove('invalid'); });
  if (els.entryError) els.entryError.textContent = '';
  if (els.casesField) els.casesField.classList.remove('invalid');
  if (els.casesError) els.casesError.textContent = '';
}

/** Back-compat: a couple of callers clear a named field's error. */
function clearFieldError(name) {
  if (name === 'cases') {
    if (els.casesField) els.casesField.classList.remove('invalid');
    if (els.casesError) els.casesError.textContent = '';
  }
}

/* ============================================================================
   FEEDBACK
============================================================================ */

let toastTimer = null;
/** Show a toast. type is 'success' or 'error'. */
function showToast(type, title, text) {
  const isError = type === 'error';
  els.toast.classList.toggle('toast--error', isError);
  els.toastIcon.innerHTML = isError ? ICON_ALERT : ICON_CHECK;
  els.toastTitle.textContent = title;
  els.toastText.textContent = text;
  els.toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => els.toast.classList.remove('show'), isError ? 4200 : 3200);
}

/** Toggle the Save button between idle and saving. */
function setSaving(on) {
  els.saveBtn.disabled = on;
  els.btnLabel.textContent = on ? 'Saving…' : 'Save production';
}

/* ============================================================================
   SEED DATA  (demo only) — realistic history so the dashboard looks live.
   Serials are continuous; dates are generated relative to today.
============================================================================ */
function seedData() { return []; /* demo seed unused in live mode */ }

/* ============================================================================
   INIT / WIRING
============================================================================ */
async function init() {
  // Cache DOM
  els.headerDate = document.getElementById('headerDate');
  els.cardTotalDevicesReady = document.getElementById('cardTotalDevicesReady');
  els.cardTotalDevicesPacked = document.getElementById('cardTotalDevicesPacked');
  els.cardTotalDevicesInHand = document.getElementById('cardTotalDevicesInHand');
  els.cardTotalCasesStock = document.getElementById('cardTotalCasesStock');

  els.form = document.getElementById('productionForm');
  els.dateInput = document.getElementById('dateInput');

  // Entry table: per-line Ready (auto), Packed (manual), Dispatched (auto).
  els.entryField = document.getElementById('entryField');
  els.entryHint = document.getElementById('entryHint');
  els.entryError = document.getElementById('entryError');
  els.recountBtn = document.getElementById('recountBtn');
  els.ready = {};
  els.packed = {};
  els.disp = {};
  els.rows = {};
  COMBOS.forEach((c) => {
    els.ready[c.key] = document.getElementById('ready_' + c.key);
    els.packed[c.key] = document.getElementById('packed_' + c.key);
    els.disp[c.key] = document.getElementById('disp_' + c.key);
    els.rows[c.key] = document.querySelector('tr[data-combo="' + c.key + '"]');
  });

  els.readyBreakdown = document.getElementById('readyBreakdown');
  els.breakdownScope = document.getElementById('breakdownScope');
  els.breakdownPeople = document.getElementById('breakdownPeople');

  els.casesInput = document.getElementById('casesInput');
  els.casesField = document.getElementById('casesField');
  els.casesError = document.getElementById('casesError');

  els.custBpclBtn = document.getElementById('custBpclBtn');
  els.custIoclBtn = document.getElementById('custIoclBtn');
  els.typeGsmBtn = document.getElementById('typeGsmBtn');
  els.typeWifiBtn = document.getElementById('typeWifiBtn');
  els.previewScopeNote = document.getElementById('previewScopeNote');
  els.previewTotalReady = document.getElementById('previewTotalReady');
  els.previewTotalPacked = document.getElementById('previewTotalPacked');
  els.previewTotalStock = document.getElementById('previewTotalStock');
  els.saveBtn = document.getElementById('saveBtn');
  els.btnLabel = document.getElementById('btnLabel');

  els.searchInput = document.getElementById('searchInput');
  els.historyTable = document.getElementById('historyTable');
  els.historyBody = document.getElementById('historyBody');
  els.historyEmpty = document.getElementById('historyEmpty');
  els.historyLoading = document.getElementById('historyLoading');
  els.historyError = document.getElementById('historyError');
  els.emptyTitle = document.getElementById('emptyTitle');
  els.emptyText = document.getElementById('emptyText');
  els.resultCount = document.getElementById('resultCount');
  els.retryBtn = document.getElementById('retryBtn');

  els.toast = document.getElementById('appToast');
  els.toastIcon = document.getElementById('toastIcon');
  els.toastTitle = document.getElementById('toastTitle');
  els.toastText = document.getElementById('toastText');
  els.modeBadge = document.getElementById('modeBadge');
  els.modeDot   = document.getElementById('modeDot');
  els.modeLabel = document.getElementById('modeLabel');

  // Header + form date default to today (editable)
  els.headerDate.textContent = formatDate(todayISO());
  els.dateInput.value = todayISO();

  // Events
  // When the date changes, recompute the preview and re-count all four lines.
  els.dateInput.addEventListener('change', () => { updateSerialPreview(); refreshAllCounts(); });

  // Each line's Packed box: clear its error and refresh the preview live.
  COMBOS.forEach((c) => {
    if (els.packed[c.key]) {
      els.packed[c.key].addEventListener('input', () => {
        els.packed[c.key].classList.remove('invalid');
        if (els.entryError) els.entryError.textContent = '';
        updateSerialPreview();
      });
    }
    // Ready/Dispatched are read-only auto cells, but editable on a fetch error.
    [els.ready[c.key], els.disp[c.key]].forEach((inp) => {
      if (inp) inp.addEventListener('input', updateSerialPreview);
    });
  });

  els.casesInput.addEventListener('input', () => {
    clearFieldError('cases');
    updateSerialPreview();
  });
  els.searchInput.addEventListener('input', (e) => renderHistoryTable(e.target.value));
  els.form.addEventListener('submit', handleSubmit);
  els.retryBtn.addEventListener('click', refresh);
  els.recountBtn.addEventListener('click', refreshAllCounts);
  els.custBpclBtn.addEventListener('click', () => setCustomer('BPCL'));
  els.custIoclBtn.addEventListener('click', () => setCustomer('IOCL'));
  els.typeGsmBtn.addEventListener('click', () => setDeviceType('GSM'));
  els.typeWifiBtn.addEventListener('click', () => setDeviceType('WIFI'));

  // Reflect the initial scope in the toggles + notes.
  syncScopeToggles();
  highlightSelectedRow();

  // Load + first paint
  await refresh();
}

/** Load data and (re)paint everything. Handles loading + error states. */
async function refresh() {
  // Show mode badge immediately so the engineer always knows the data source.
  const live = backendEnabled();
  if (els.modeLabel) {
    els.modeLabel.textContent = live ? 'Live' : 'Demo';
    els.modeBadge.className   = 'mode-badge ' + (live ? 'mode-badge--live' : 'mode-badge--demo');
  }

  if (live) {
    setCards('…');
    showTableStatus('loading');
  }

  try {
    await loadProductionData();
  } catch (err) {
    console.error(err);
    setCards('—');
    showTableStatus('error');
    return;
  }

  showTableStatus('none');
  updateDashboard();
  renderHistoryTable(els.searchInput.value || '');
  updateSerialPreview();
  refreshAllCounts(); // auto-fill Ready (QC Drive) + Dispatched (SHIPPING DATA) for all four lines
}

/** Handle the "Save production" action — logs all four lines at once. */
async function handleSubmit(event) {
  event.preventDefault();
  if (!validateForm()) return;

  const entryDate = els.dateInput.value || todayISO();
  const casesRaw = els.casesInput.value.trim();
  const cases = casesRaw === '' ? 0 : Math.max(0, toInt(casesRaw) || 0);
  const createdAt = new Date().toISOString();

  // Build all four entries up front, from the current (pre-save) state. The
  // four lines are independent, so order doesn't matter and there's no
  // cross-contamination. The same cases are used across all lines, so the
  // Cases-printed figure is applied to every line.
  const entries = COMBOS.map((c, i) => {
    const ready = cellInt(els.ready[c.key]);
    const packed = cellInt(els.packed[c.key]);
    const dispatched = cellInt(els.disp[c.key]);
    const printed = cases;
    const base = stateAsOfDateFor(c.customer, c.type, entryDate);
    return {
      id: `e-${Date.now()}-${i}`,
      date: entryDate,
      devicesReady: ready,
      totalDevicesReady: base.totalDevicesReady + ready - packed,
      devicesPacked: packed,
      totalDevicesPacked: base.totalDevicesPacked + packed - dispatched,
      casesPrinted: printed,
      totalCasesInStock: base.totalCasesInStock + printed,
      devicesDispatched: dispatched,
      deviceType: c.type,
      customer: c.customer,
      createdAt,
    };
  });

  setSaving(true);
  const failed = [];
  for (const entry of entries) {
    try {
      await saveProduction(entry);
    } catch (err) {
      console.error(err);
      // A save can time out while Google still writes the row — verify before
      // calling it a failure.
      const verified = await verifySaveSucceeded(entry);
      if (!verified) failed.push(entry);
    }
  }

  // Re-sync from the Sheet so the UI reflects exactly what was written
  // (also discards any optimistic rows from verifySaveSucceeded reloads).
  try { await loadProductionData(); } catch (_) { /* keep last-known state */ }
  setSaving(false);

  updateDashboard();
  renderHistoryTable(els.searchInput.value);
  highlightNewestRow();

  if (failed.length === 0) {
    // Clear the Packed boxes + Cases, reset date to today, re-count.
    COMBOS.forEach((c) => { if (els.packed[c.key]) els.packed[c.key].value = ''; });
    els.casesInput.value = '';
    els.dateInput.value = todayISO();
    clearEntryErrors();
    updateSerialPreview();
    refreshAllCounts();
    showToast('success', 'Production updated', `All four lines saved for ${formatDate(entryDate)}.`);
  } else {
    const names = failed
      .map((f) => comboLabel(f.customer, f.type))
      .join(', ');
    updateSerialPreview();
    showToast('error', "Some lines didn't save", `Please retry: ${names}.`);
  }
}

/** Briefly flash the top row after a successful save (if it's visible). */
function highlightNewestRow() {
  if (els.searchInput.value.trim() !== '') return; // may be filtered out
  const firstRow = els.historyBody.querySelector('tr');
  if (!firstRow) return;
  firstRow.classList.add('row-new');
  setTimeout(() => firstRow.classList.remove('row-new'), 1600);
}

/* Start once the DOM is ready */
document.addEventListener('DOMContentLoaded', init);

/* -----------------------------------------------------------------------------
   Backend reference: the Apps Script (Code.gs) and step-by-step setup live in
   the companion files Code.gs and SETUP.md.
----------------------------------------------------------------------------- */
