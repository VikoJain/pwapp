const https = require('https');
const crypto = require('crypto');

const DEFAULT_STATE = { phase: 0, enabled: false, log: [], stats: { kwh: 0, rate: 0, earned: 0 } };
const DEFAULT_SETTINGS = { chargeTargetPct: 50, startHour: 23, startMinute: 30, endHour: 5, endMinute: 30, carLowSocThreshold: 30 };

function makeRequest(options, postData) {
  return new Promise((resolve, reject) => {
    const req = https.request(options, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => resolve({ statusCode: res.statusCode, body: data }));
    });
    req.on('error', reject);
    if (postData) req.write(postData);
    req.end();
  });
}

function signCommand(body) {
  const pem = process.env.TESLA_PRIVATE_KEY;
  if (!pem) return null;
  try {
    const privateKey = crypto.createPrivateKey(pem);
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const nonce = crypto.randomBytes(16).toString('hex');
    const bodyStr = body ? JSON.stringify(body) : '';
    const sign = crypto.createSign('SHA256');
    sign.update(timestamp + nonce + bodyStr);
    return { timestamp, nonce, signature: sign.sign(privateKey, 'base64') };
  } catch (e) { return null; }
}

async function teslaGet(token, apiBase, path) {
  const url = new URL(apiBase + path);
  const res = await makeRequest({
    hostname: url.hostname, path: url.pathname, method: 'GET',
    headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' }
  }, null);
  return JSON.parse(res.body);
}

async function teslaPost(token, apiBase, path, body) {
  const url = new URL(apiBase + path);
  const postData = JSON.stringify(body);
  const signed = signCommand(body);
  const headers = {
    'Authorization': 'Bearer ' + token,
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(postData),
    ...(signed ? { 'X-Tesla-Timestamp': signed.timestamp, 'X-Tesla-Nonce': signed.nonce, 'X-Tesla-Signature': signed.signature } : {})
  };
  const res = await makeRequest({ hostname: url.hostname, path: url.pathname, method: 'POST', headers }, postData);
  return JSON.parse(res.body);
}

async function refreshTeslaToken(tokenData) {
  const postData = new URLSearchParams({
    grant_type: 'refresh_token',
    client_id: tokenData.clientId,
    refresh_token: tokenData.refresh
  }).toString();
  const res = await makeRequest({
    hostname: 'fleet-auth.prd.vn.cloud.tesla.com',
    path: '/oauth2/v3/token', method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(postData) }
  }, postData);
  return JSON.parse(res.body);
}

async function sendPush(store, deviceId, title, body) {
  try {
    const sub = JSON.parse(await store.get('push_subscription_' + deviceId) || 'null');
    if (!sub) return;
    const webpush = require('web-push');
    webpush.setVapidDetails(
      process.env.VAPID_EMAIL,
      process.env.VAPID_PUBLIC_KEY,
      process.env.VAPID_PRIVATE_KEY
    );
    await webpush.sendNotification(sub, JSON.stringify({ title, body }));
  } catch(e) {
    if (e.statusCode === 410 || e.statusCode === 404) {
      try { await store.delete('push_subscription_' + deviceId); } catch(_) {}
    }
  }
}

function log(state, msg) {
  const now = new Date();
  const date = now.toLocaleDateString('en-GB', { timeZone: 'Europe/London', day: 'numeric', month: 'short' });
  const time = now.toLocaleTimeString('en-GB', { timeZone: 'Europe/London', hour: '2-digit', minute: '2-digit', second: '2-digit' });
  state.log = state.log || [];
  state.log.unshift('[' + date + ' ' + time + '] ' + msg);
  if (state.log.length > 50) state.log = state.log.slice(0, 50);
}

async function setMode(token, apiBase, siteId, mode, reserve) {
  await teslaPost(token, apiBase, `/api/1/energy_sites/${siteId}/operation`, { default_real_mode: mode, backup_reserve_percent: reserve });
  await teslaPost(token, apiBase, `/api/1/energy_sites/${siteId}/backup`, { backup_reserve_percent: reserve });
}

// When the car stops charging, work out what mode/reserve to hand the battery back to.
// Phases 1/3/4 and Day charge are all "hold the battery" states → autonomous with their
// reserve. Phase 4 is the fully-charged standby window before peak: it MUST stay at
// autonomous/100, otherwise dropping to self_consumption/0 discharges the battery to power
// the house before 05:30 and leaves it short when the peak export window opens.
// Everything else is genuinely idle → self_consumption/0 (never autonomous, which is Tesla
// Time-Based Control and would self-export at the evening peak — the 14 Oct failure mode).
function carStopRestoreMode(state, phase1Reserve) {
  if (state.phase === 3 || state.phase === 4 || state.phase === 1 || state.dayCharging) {
    const reserve = (state.phase === 3 || state.phase === 4) ? 100 : state.phase === 1 ? phase1Reserve : 100;
    return { mode: 'autonomous', reserve };
  }
  return { mode: 'self_consumption', reserve: 0 };
}

async function setExport(token, apiBase, siteId, enable) {
  return teslaPost(token, apiBase, `/api/1/energy_sites/${siteId}/grid_import_export`, {
    disallow_charge_from_grid_with_solar_installed: false,
    customer_preferred_export_rule: enable ? 'battery_ok' : 'never'
  });
}

async function getOctopusRate(store, deviceId) {
  try {
    const settings = JSON.parse(await store.get('oct_settings_' + deviceId) || 'null');
    if (!settings || !settings.octKey || !settings.octTariff || !settings.octProduct) return 0;
    const now = new Date();
    const slotStart = new Date(now);
    slotStart.setMinutes(now.getMinutes() >= 30 ? 30 : 0, 0, 0);
    const slotEnd = new Date(slotStart.getTime() + 30 * 60 * 1000);
    const fmt = d => d.toISOString().replace(/\.\d{3}Z$/, 'Z');
    const path = '/v1/products/' + settings.octProduct + '/electricity-tariffs/' + settings.octTariff +
      '/standard-unit-rates/?period_from=' + fmt(slotStart) + '&period_to=' + fmt(slotEnd) + '&page_size=2';
    const authHeader = 'Basic ' + Buffer.from(settings.octKey + ':').toString('base64');
    const res = await makeRequest({ hostname: 'api.octopus.energy', path, method: 'GET', headers: { 'Authorization': authHeader } }, null);
    const data = JSON.parse(res.body);
    if (data.results && data.results.length > 0) return parseFloat(parseFloat(data.results[0].value_inc_vat).toFixed(2));
  } catch (e) {}
  return 0;
}

async function getOctopusRatesForWindow(store, periodFrom, periodTo, deviceId) {
  try {
    const settings = JSON.parse(await store.get('oct_settings_' + deviceId) || 'null');
    if (!settings || !settings.octKey || !settings.octTariff || !settings.octProduct) return [];
    const fmt = d => d.toISOString().replace(/\.\d{3}Z$/, 'Z');
    const path = '/v1/products/' + settings.octProduct + '/electricity-tariffs/' + settings.octTariff +
      '/standard-unit-rates/?period_from=' + fmt(periodFrom) + '&period_to=' + fmt(periodTo) + '&page_size=50';
    const authHeader = 'Basic ' + Buffer.from(settings.octKey + ':').toString('base64');
    const res = await makeRequest({ hostname: 'api.octopus.energy', path, method: 'GET', headers: { 'Authorization': authHeader } }, null);
    const data = JSON.parse(res.body);
    if (data.results && data.results.length) return data.results.map(r => ({ value: parseFloat(parseFloat(r.value_inc_vat).toFixed(2)), validFrom: r.valid_from }));
  } catch (e) {}
  return [];
}

async function getImportRateAtHour(store, deviceId, hour) {
  try {
    const settings = JSON.parse(await store.get('oct_settings_' + deviceId) || 'null');
    if (!settings || !settings.octKey || !settings.octImportTariff || !settings.octImportProduct) return null;
    const t = new Date(); t.setHours(hour, 0, 0, 0);
    const tEnd = new Date(t.getTime() + 30 * 60 * 1000);
    const fmt = d => d.toISOString().replace(/\.\d{3}Z$/, 'Z');
    const path = '/v1/products/' + settings.octImportProduct + '/electricity-tariffs/' + settings.octImportTariff +
      '/standard-unit-rates/?period_from=' + fmt(t) + '&period_to=' + fmt(tEnd) + '&page_size=2';
    const authHeader = 'Basic ' + Buffer.from(settings.octKey + ':').toString('base64');
    const res = await makeRequest({ hostname: 'api.octopus.energy', path, method: 'GET', headers: { 'Authorization': authHeader } }, null);
    const data = JSON.parse(res.body);
    if (data.results && data.results.length > 0) return parseFloat(parseFloat(data.results[0].value_inc_vat).toFixed(2));
    // Two-rate smart tariffs (e.g. Intelligent Octopus Go) leave standard-unit-rates empty and
    // expose the daytime rate under day-unit-rates instead.
    const fallback = await fetchImportEndpointRate(settings, 'day-unit-rates');
    if (fallback != null) return fallback;
  } catch (e) {}
  return null;
}

async function getImportDayRate(store, deviceId) {
  return getImportRateAtHour(store, deviceId, 12); // noon = Go standard/daytime rate
}

async function getGoOffPeakRate(store, deviceId) {
  try {
    const settings = JSON.parse(await store.get('oct_settings_' + deviceId) || 'null');
    // Prefer the stored off-peak rate detected from the tariff at setup time
    if (settings && settings.offPeakRate) return parseFloat(settings.offPeakRate);
    // Fallback: fetch the current slot — safe because this is only called during 23:30–05:30 BST
    if (!settings || !settings.octKey || !settings.octImportTariff || !settings.octImportProduct) return null;
    const now = new Date();
    const slotStart = new Date(now);
    slotStart.setMinutes(now.getMinutes() >= 30 ? 30 : 0, 0, 0);
    const slotEnd = new Date(slotStart.getTime() + 30 * 60 * 1000);
    const fmt = d => d.toISOString().replace(/\.\d{3}Z$/, 'Z');
    const path = '/v1/products/' + settings.octImportProduct + '/electricity-tariffs/' + settings.octImportTariff +
      '/standard-unit-rates/?period_from=' + fmt(slotStart) + '&period_to=' + fmt(slotEnd) + '&page_size=2';
    const authHeader = 'Basic ' + Buffer.from(settings.octKey + ':').toString('base64');
    const res = await makeRequest({ hostname: 'api.octopus.energy', path, method: 'GET', headers: { 'Authorization': authHeader } }, null);
    const data = JSON.parse(res.body);
    if (data.results && data.results.length > 0) return parseFloat(parseFloat(data.results[0].value_inc_vat).toFixed(2));
    // Two-rate smart tariffs (e.g. Intelligent Octopus Go) leave standard-unit-rates empty and
    // expose the off-peak rate under night-unit-rates instead.
    const fallback = await fetchImportEndpointRate(settings, 'night-unit-rates');
    if (fallback != null) return fallback;
  } catch(e) {}
  return null;
}

// Two-rate smart tariffs (Intelligent Octopus Go, Go, Cosy, Economy 7) don't populate
// standard-unit-rates — their rates live in day-unit-rates (daytime/peak) and night-unit-rates
// (off-peak) as flat values. Fetch the current value from the given endpoint for the import tariff.
async function fetchImportEndpointRate(settings, endpoint) {
  try {
    if (!settings || !settings.octKey || !settings.octImportTariff || !settings.octImportProduct) return null;
    const path = '/v1/products/' + settings.octImportProduct + '/electricity-tariffs/' + settings.octImportTariff +
      '/' + endpoint + '/?page_size=2';
    const authHeader = 'Basic ' + Buffer.from(settings.octKey + ':').toString('base64');
    const res = await makeRequest({ hostname: 'api.octopus.energy', path, method: 'GET', headers: { 'Authorization': authHeader } }, null);
    const data = JSON.parse(res.body);
    if (data.results && data.results.length > 0) return parseFloat(parseFloat(data.results[0].value_inc_vat).toFixed(2));
  } catch(e) {}
  return null;
}

// PURE — picks the current import + export tariff codes from an Octopus /accounts/ response.
// Mirrors lookupOctopusTariff() in index.html EXACTLY so the backend auto-detect and the manual
// "Re-detect tariff" button can never diverge: skip expired agreements (valid_to in the past), take
// the first OUTGOING code as export and the first non-OUTGOING as import, and strip the region/meter
// prefix+suffix to derive the product code. During a pending switch the account lists both the old
// (valid_to in the future) and new agreement; "first non-expired" keeps the old codes until the old
// agreement actually expires, which is correct — the new tariff's rates only apply from its start.
function parseAgreementsForTariffs(accountData, nowIso) {
  const deriveProduct = code => code.replace(/^[A-Z]-\dR-/, '').replace(/-[A-Z]$/, '');
  let exportTariff = null, importTariff = null;
  for (const property of (accountData && accountData.properties) || []) {
    for (const mp of property.electricity_meter_points || []) {
      for (const agreement of mp.agreements || []) {
        if (!agreement.tariff_code || (agreement.valid_to && agreement.valid_to < nowIso)) continue;
        if (agreement.tariff_code.includes('OUTGOING')) {
          if (!exportTariff) exportTariff = agreement.tariff_code;
        } else {
          if (!importTariff) importTariff = agreement.tariff_code;
        }
      }
    }
  }
  return {
    exportTariff, exportProduct: exportTariff ? deriveProduct(exportTariff) : null,
    importTariff, importProduct: importTariff ? deriveProduct(importTariff) : null
  };
}

// Auto-refresh the stored tariff codes from the user's Octopus account, so a tariff change is picked
// up without them having to press Settings › Re-detect. Throttled to once a day (lastTariffCheck in
// the oct_settings blob) — one Octopus /accounts/ call per device per day. Octopus's account API is
// free and unmetered, so this has ZERO impact on the Tesla bill. Self-contained: reads and writes
// oct_settings directly, so the update persists regardless of the device's mode/early-returns.
const TARIFF_CHECK_MS = 24 * 60 * 60 * 1000;
async function autoDetectTariff(store, deviceId, state) {
  try {
    const settings = JSON.parse(await store.get('oct_settings_' + deviceId) || 'null');
    if (!settings || !settings.octKey || !settings.octAccount) return; // not connected to Octopus
    const now = Date.now();
    if (settings.lastTariffCheck && now - settings.lastTariffCheck < TARIFF_CHECK_MS) return; // once/day
    const authHeader = 'Basic ' + Buffer.from(settings.octKey + ':').toString('base64');
    const path = '/v1/accounts/' + encodeURIComponent(settings.octAccount) + '/';
    const res = await makeRequest({ hostname: 'api.octopus.energy', path, method: 'GET', headers: { 'Authorization': authHeader } }, null);
    const data = JSON.parse(res.body);
    const detected = parseAgreementsForTariffs(data, new Date().toISOString());
    const updated = { ...settings, lastTariffCheck: now }; // stamp even on no-change so we don't re-hit next tick
    let importChanged = false, exportChanged = false;
    if (detected.importTariff && detected.importTariff !== settings.octImportTariff) {
      updated.octImportTariff = detected.importTariff;
      updated.octImportProduct = detected.importProduct;
      updated.offPeakRate = null; // force getGoOffPeakRate to re-fetch the new tariff's night rate
      importChanged = true;
    }
    if (detected.exportTariff && detected.exportTariff !== settings.octTariff) {
      updated.octTariff = detected.exportTariff;
      updated.octProduct = detected.exportProduct;
      exportChanged = true;
    }
    await store.set('oct_settings_' + deviceId, JSON.stringify(updated));
    if ((importChanged || exportChanged) && state) {
      const parts = [];
      if (importChanged) parts.push('import → ' + detected.importTariff);
      if (exportChanged) parts.push('export → ' + detected.exportTariff);
      log(state, 'Tariff auto-updated (' + parts.join(', ') + '). Costs use the new rate automatically. If your cheap-rate hours changed, check Settings › Tariff tab.');
      state.dayRatesCacheDay = null; // rebuild the Day strategy today with the new import rate
    }
  } catch (e) { /* network/parse errors are non-fatal — retry tomorrow */ }
}

async function wakeVehicle(token, apiBase, vehicleId) { return teslaPost(token, apiBase, `/api/1/vehicles/${vehicleId}/wake_up`, {}); }
async function getVehicleState(token, apiBase, vehicleId) { const d = await teslaGet(token, apiBase, `/api/1/vehicles/${vehicleId}`); return d.response?.state || 'unknown'; }
async function getVehicleChargeState(token, apiBase, vehicleId) {
  // Returns both the charging state AND the car's own charge-limit target (charge_limit_soc),
  // from the SAME vehicle_data response — no extra API call to learn the limit.
  const d = await teslaGet(token, apiBase, `/api/1/vehicles/${vehicleId}/vehicle_data?endpoints=charge_state`);
  const cs = d.response?.charge_state || {};
  return {
    state: cs.charging_state || 'Unknown',
    limit: typeof cs.charge_limit_soc === 'number' ? cs.charge_limit_soc : null,
    soc: typeof cs.battery_level === 'number' ? cs.battery_level : null
  };
}
async function vehicleChargeStop(token, apiBase, vehicleId) { return teslaPost(token, apiBase, `/api/1/vehicles/${vehicleId}/command/charge_stop`, {}); }
async function vehicleSetChargeLimit(token, apiBase, vehicleId, percent) { return teslaPost(token, apiBase, `/api/1/vehicles/${vehicleId}/command/set_charge_limit`, { percent }); }
async function vehicleChargeStart(token, apiBase, vehicleId) { return teslaPost(token, apiBase, `/api/1/vehicles/${vehicleId}/command/charge_start`, {}); }

// Sum the estimated export revenue (£) across a combined slot list (each slot {type, rate, estKwh}).
// Counts ALL slots, past and future — so the daily estimate does NOT collapse as slots execute.
// Summing only the future-replanned sell window would drop each sell slot's revenue the moment it
// ran, leaving arb-only revenue against the full charge cost → a phantom "net loss" by evening.
// Sell slots use their per-slot estKwh; arb slots assume a full export slot (they force-charge first).
function estimateDayRevenue(slots, efficiency, exportKwhPerSlot) {
  return (slots || []).reduce((sum, s) => {
    if (s.type === 'sell') return sum + s.rate * efficiency * (s.estKwh || 0);
    if (s.type === 'arb')  return sum + s.rate * efficiency * exportKwhPerSlot;
    return sum;
  }, 0) / 100;
}

// Car charge-limit resume target for Phase 3: prefer the car's OWN captured target (what the user
// set in the Tesla app, e.g. 100%), falling back to the app's configured limit, then 80%.
function carResumeLimit(carOriginalLimit, carChargeLimit) {
  return (typeof carOriginalLimit === 'number' && carOriginalLimit > 0) ? carOriginalLimit : (carChargeLimit || 80);
}
// Only capture the car's own limit if it's a real target ABOVE the Phase-2 park value — this stops
// us re-capturing a leftover 50% park limit from a cycle that never reached the Phase 3 resume.
function shouldCaptureCarLimit(currentLimit, parkLimit) {
  return typeof currentLimit === 'number' && currentLimit > (parkLimit || 50);
}
// When the car is below the user's "prioritise car" threshold, skip the overnight export this cycle
// and let the car charge to its own target at the cheap off-peak rate (full Car-first). threshold 0 = off.
function shouldSkipExportForLowCar(carSoc, threshold) {
  return typeof carSoc === 'number' && (threshold || 0) > 0 && carSoc < threshold;
}

function fmt2(n) { return String(n).padStart(2, '0'); }

function findBestConsecutiveWindow(slots, maxSlots) {
  if (!slots.length || maxSlots < 1) return [];
  const blocks = [], SLOT_KWH = EXPORT_KWH_PER_SLOT, EFF = 0.9;
  let blk = [];
  for (const s of slots) {
    if (!blk.length) { blk.push(s); continue; }
    const gap = new Date(s.validFrom) - new Date(blk[blk.length - 1].validFrom);
    if (gap <= 31 * 60 * 1000) { blk.push(s); } else { blocks.push(blk); blk = [s]; }
  }
  if (blk.length) blocks.push(blk);
  let best = [], bestRev = 0;
  for (const block of blocks) {
    const w = Math.min(maxSlots, block.length);
    for (let i = 0; i <= block.length - w; i++) {
      const win = block.slice(i, i + w);
      const rev = win.reduce((sum, s) => sum + s.value * EFF * SLOT_KWH, 0);
      if (rev > bestRev) { bestRev = rev; best = win; }
    }
  }
  return best;
}

// Day-mode stop time = when the tariff's off-peak (cheap overnight) period begins, read from
// the Tariff tab. This mirrors how the window OPEN time is derived from offPeakEnd, so there's
// a single source of truth. Falls back to the legacy manual stop setting, then 23:00.
function deriveDayStopTime(octSettings, ds) {
  if (octSettings && octSettings.offPeakStart) {
    const [h, m] = octSettings.offPeakStart.split(':').map(Number);
    if (Number.isFinite(h) && Number.isFinite(m)) return { stopHour: h, stopMinute: m };
  }
  return {
    stopHour: ds && ds.stopHour !== undefined ? ds.stopHour : 23,
    stopMinute: ds && ds.stopMinute !== undefined ? ds.stopMinute : 0
  };
}

// Reserve floor: the minimum battery % to hold back so the house can run until the tariff
// off-peak start (when the cheap overnight charge takes over). Away/adaptive mode reserves
// (hours until off-peak × measured house load × safety headroom); manual mode uses the user's
// fixed floor. FLOOR_HEADROOM guards against the measured load under-estimating the evening —
// bumped 1.25→1.4 (Dec 2026) because evening heating on winter away-days draws more than the
// daytime-measured average, emptying the battery before 23:30. Reserving a little more loses a
// touch of export but avoids re-importing at the ~27p day rate (worth more than the ~21p peak).
const FLOOR_HEADROOM = 1.4;

// Powerwall grid-export (discharge) power. A PW3 / 2×PW2 install dumps to grid at ~10 kW, i.e.
// ~5 kWh per 30-min slot — NOT the 5 kW / 2.5 kWh a single PW2 does. Getting this right matters:
// the sell planner uses it to work out how many slots the battery can fill. Underestimate it and
// it over-books slots and opens export too early (draining before the highest-priced slot); the
// battery empties in ~1 slot, so with the correct figure the greedy naturally concentrates on the
// single best-priced slot (or the top 2 if there's charge for it). Could become a per-user setting.
const EXPORT_KW = 10;
const EXPORT_KWH_PER_SLOT = EXPORT_KW * 0.5;
function computeReserveFloorPct({ minuteOfDay, stopMinuteOfDay, measuredRate, isManualFloor, manualFloorPct, headroom = FLOOR_HEADROOM }) {
  if (isManualFloor) return Math.min(95, Math.max(0, parseInt(manualFloorPct)));
  const hoursToStop = Math.max(0, (stopMinuteOfDay - minuteOfDay) / 60);
  const requiredKwh = hoursToStop * measuredRate * headroom;
  return Math.min(95, Math.ceil((requiredKwh / 13.5) * 100));
}

// Tesla data-call gate (PURE — unit-tested). Decides whether a cron tick fetches live_status, which
// is ~99% of Tesla API cost. Full 2-min cadence only when something is happening or imminent (active
// export/charge/command, in/near an export slot or the just-in-time charge, or the overnight cycle
// window); a ~15-min heartbeat while merely holding a reserve (keeps the load average + SOE chart
// alive); nothing when fully idle or when Night mode alone is waiting through the daytime dead zone.
// ltMins = minutes past midnight (London). Returns { poll, needFine, reason }.
function shouldFetchLive({ enabled, phase, dayEnabled, holidayEnabled, carSyncEnabled, hasPctExport,
  pendingCmd, timedExportActive, dayExporting, dayCharging, dayExportSlots, dayNeedsCharge,
  dayChargeStartMins, ltMins, lastLivePoll, nowMs, holdPollMs = 15 * 60 * 1000, slotBuffer = 6 }) {
  const armed = enabled || dayEnabled || holidayEnabled || carSyncEnabled || hasPctExport || pendingCmd || phase !== 0;
  if (!armed) return { poll: false, needFine: false, reason: 'idle' };
  const nightOnlyWaiting = enabled && phase === 0 && !dayEnabled && !holidayEnabled && !carSyncEnabled
    && !hasPctExport && !pendingCmd && (ltMins >= 360 && ltMins < 1320); // 06:00–22:00 London
  if (nightOnlyWaiting) return { poll: false, needFine: false, reason: 'night-waiting' };
  const activeNow = phase !== 0 || dayExporting || dayCharging || hasPctExport || pendingCmd || !!timedExportActive;
  let dayImminent = false;
  if (dayEnabled) {
    for (const s of (dayExportSlots || [])) {
      const [sh, sm] = String(s.time).split(':').map(Number);
      const st = sh * 60 + sm;
      if (ltMins >= st - slotBuffer && ltMins < st + 30) { dayImminent = true; break; }
    }
    if (!dayImminent && dayNeedsCharge && dayChargeStartMins != null && ltMins >= dayChargeStartMins - slotBuffer) dayImminent = true;
  }
  const nightImminent = enabled && phase === 0 && (ltMins >= 1400 || ltMins < 360); // 23:20→06:00
  const needFine = activeNow || dayImminent || nightImminent;
  if (needFine) return { poll: true, needFine: true, reason: 'active' };
  if (lastLivePoll && (nowMs - lastLivePoll < holdPollMs)) return { poll: false, needFine: false, reason: 'hold-throttled' };
  return { poll: true, needFine: false, reason: 'heartbeat' };
}

// True when Day mode has been turned off but the Powerwall was left in a Day-driven export/charge
// mode. toggle_day leaves dayExporting/dayCharging set so the tick can send the restore command on
// the next pass — but the tick's early-return guards must let the tick REACH the cleanup block
// (otherwise a Day-only user, with Night off and no car sync, returns early and the Powerwall stays
// in `autonomous, 0%` export mode forever — Tesla's TOU algorithm keeps exporting at peak).
function needsDayCleanup(state) {
  return !state.dayEnabled && !state.holidayEnabled && state.phase === 0
    && (state.dayExporting || state.dayCharging);
}

// ── Orphaned/duplicate device guards ─────────────────────────────────────────────────────────
// arb-tick processes EVERY device_ blob it finds. device_id lives in the browser's localStorage,
// so reinstalling the PWA (e.g. the 15 Sep iOS service-worker fix) mints a fresh device_id and
// ORPHANS the old record — which keeps running with its old settings and its own auto-refreshed
// Tesla token, silently driving the same Powerwall (the 14 Oct evening-peak export that never
// appeared in the current UI's log). These three guards make that class of bug self-correcting and
// loud instead of silent, and are unit-tested so future changes can't reintroduce it.

const DEVICE_STALE_MS = 14 * 24 * 60 * 60 * 1000; // 14 days with no client (UI) contact → orphan

// A real device's UI polls constantly, stamping state.lastClientSeen (see arb-api GET). A record
// not seen by any client for DEVICE_STALE_MS is treated as orphaned and skipped — it stops running
// AND stops making its (billed) Tesla live_status calls. Never cull a device mid-cycle (phase > 0),
// and treat a missing stamp as active (migration grace for records predating this field).
function isDeviceActive(state, nowMs, maxAgeMs = DEVICE_STALE_MS) {
  if (state && state.phase > 0) return true;
  const seen = state && state.lastClientSeen;
  if (!seen) return true;
  return (nowMs - seen) < maxAgeMs;
}

// Site-conflict tripwire: returns groups of ≥2 device records that share one energySiteId — i.e.
// two installs both driving the same Powerwall. Had this existed the orphan would have been obvious
// on day one instead of hiding for a month.
function detectDuplicateSites(devices) {
  const bySite = {};
  for (const d of devices) {
    if (!d || !d.energySiteId) continue;
    (bySite[d.energySiteId] = bySite[d.energySiteId] || []).push(d.deviceId);
  }
  return Object.keys(bySite)
    .filter(site => bySite[site].length > 1)
    .map(site => ({ energySiteId: site, deviceIds: bySite[site] }));
}

// Invariant: a device issues Tesla control commands (setMode/setExport) ONLY when it has an active
// role. With Night off, Day/Holiday off, car sync off, no pending Day cleanup and no active cycle,
// it must stay completely hands-off. This is the single gate used by processUser's early return,
// so the tested predicate and the runtime behaviour cannot drift. (Manual pct/timed exports are
// handled before this gate and leave export enabled on their own.)
function deviceMayControlPowerwall(state, ctx) {
  const carSyncEnabled = !!(ctx && ctx.carSyncEnabled);
  return !!state.enabled || state.phase > 0 || !!state.dayEnabled || !!state.holidayEnabled
    || carSyncEnabled || needsDayCleanup(state);
}

// Sell-slot selection — sell the battery's genuine excess at the HIGHEST export price(s), with
// partial-slot precision. rates need a numeric timeMin (minutes past midnight). Each returned slot
// carries an `exportKwh` estimate; the last one usually runs partial (the runtime stops mid-slot the
// moment the battery reaches the floor, so a 2kWh excess exports for ~12 min, not the full 30).
//
// Two modes, differing only in where the floor sits:
//  • At-home (isManualFloor): export straight down to the user's fixed manual floor. The house runs
//    off the grid below the floor afterwards — the user's explicit choice.
//  • Away/adaptive: the floor is the battery estimated to still be needed to reach the tariff
//    off-peak start (23:30), so it never drains to empty before the cheap overnight charge.
function planSellSlots({ rates, pctForPlan, planFloorPct, minuteOfDay, cRateForSell = 0.5, offPeakStartMins = null, isManualFloor = false, headroom = FLOOR_HEADROOM, exportKwhPerSlot = EXPORT_KWH_PER_SLOT, windowStartMins = null, minSellRate = null, importRate = null }) {
  if (!rates || !rates.length) return [];
  const exportPctPerSlot = exportKwhPerSlot / 13.5 * 100;
  const MIN_EXPORT_KWH = 0.25;
  // House drain is only counted from when the day window opens (the overnight cycle holds the
  // battery ~full until then), so a strategy built just after midnight doesn't phantom-drain the
  // battery for the pre-window hours. Falls back to minuteOfDay when no window start is given.
  const drainStartMin = windowStartMins != null ? Math.max(minuteOfDay, windowStartMins) : minuteOfDay;
  // The floor is an EXPORT limit, never a hold: the runtime never keeps the battery AT the floor, it
  // simply never SELLS below it, so the capacity down to the floor stays for the user's evening use.
  // reservePctAt is the level a slot must leave behind when it ends — the flat manual floor for
  // At-home; for Away, enough to coast to the off-peak start, with the floor as a hard minimum.
  const reservePctAt = (slotEndMin) => (isManualFloor || offPeakStartMins == null)
    ? planFloorPct
    : Math.max(planFloorPct, (offPeakStartMins - slotEndMin) / 60 * cRateForSell * headroom / 13.5 * 100);

  const battAt = (mins) => pctForPlan - Math.max(0, (mins - drainStartMin) / 60 * cRateForSell / 13.5 * 100);

  // Never sell energy for less than it costs to REPLACE it. With no solar the battery is refilled
  // overnight at the cheap off-peak rate, so the baseline cost of exported energy is that off-peak
  // rate. The caller passes minSellRate derived from the off-peak rate (plus a round-trip margin).
  //
  // Self-consumption guard (at-home only): the recharge cost is the right floor ONLY for energy the
  // house will NOT use — genuine leftover excess that would otherwise just sit in the battery and be
  // topped up overnight at off-peak. But if the house is projected to drain the battery down to (or
  // below) its floor by the day's end, then there is NO leftover excess: every kWh exported is a kWh
  // the house must instead re-import from the grid at the daytime rate. In that case exporting only
  // beats self-consumption when the slot clears the import rate (÷ the ~0.9 export haircut, so the
  // comparison is like-for-like with revenue). Away/adaptive homes barely draw during the day, so the
  // leftover excess almost always exists and the recharge floor governs there — this only bites the
  // at-home case where the house genuinely consumes the whole surplus. See the 28 Aug regression: a
  // full battery with modest load still ends the day above its floor, so it keeps selling that excess.
  const SELL_EFF = 0.9;
  let effMinSellRate = minSellRate;
  if (isManualFloor && importRate && offPeakStartMins != null) {
    const noLeftoverExcess = battAt(offPeakStartMins) <= planFloorPct;
    if (noLeftoverExcess) effMinSellRate = Math.max(minSellRate || 0, importRate / SELL_EFF);
  }
  const candidates = effMinSellRate ? rates.filter(s => s.value >= effMinSellRate) : rates.slice();
  if (!candidates.length) return [];

  // Best-priced slots first (tie-break LATER first — same revenue, but the house runs off the battery
  // through the day first rather than being pushed onto the grid by an early-morning drain). "Viable"
  // = a slot that still holds genuine surplus above its floor at its own time, after the day's house
  // drain. Anchor on the dearest VIABLE slot, NOT simply the dearest one: a late price spike the house
  // has already drained the battery past no longer makes us bail to zero — we fall back to the best
  // earlier slot that actually has surplus to sell.
  const byPrice = candidates.sort((a, b) => (b.value - a.value) || (b.timeMin - a.timeMin));
  const viable = byPrice.filter(s => battAt(s.timeMin) - reservePctAt(s.timeMin + 30) > 0);
  if (!viable.length) return [];
  const excessPct = battAt(viable[0].timeMin) - reservePctAt(viable[0].timeMin + 30);
  // The Powerwall exports at ~10kW, so one 30-min slot shifts up to `exportKwhPerSlot`. Book as many
  // of the dearest viable slots as it takes to move that surplus; the last one runs partial.
  const slotsNeeded = Math.min(viable.length, Math.max(1, Math.ceil(excessPct / exportPctPerSlot)));
  const chosen = viable.slice(0, slotsNeeded).sort((a, b) => a.timeMin - b.timeMin);

  // Walk the chosen slots chronologically to estimate each one's actual export (partial allowed),
  // selling down to its floor and dropping any negligible tail below MIN_EXPORT_KWH.
  let batt = pctForPlan, prevMin = drainStartMin;
  const out = [];
  for (const slot of chosen) {
    batt -= Math.max(0, (slot.timeMin - prevMin) / 60 * cRateForSell / 13.5 * 100);
    const exportPct = Math.max(0, Math.min(exportPctPerSlot, batt - reservePctAt(slot.timeMin + 30)));
    batt -= exportPct;
    prevMin = slot.timeMin + 30;
    const exportKwh = parseFloat((exportPct / 100 * 13.5).toFixed(2));
    if (exportKwh >= MIN_EXPORT_KWH) out.push({ ...slot, exportKwh });
  }
  return out;
}

async function runDayMode(state, store, tokenData, currentPctRaw, h, m, deviceId, loadPowerKw) {
  const ds = JSON.parse(await store.get('day_settings_' + deviceId) || 'null') ||
             JSON.parse(await store.get('holiday_settings_' + deviceId) || 'null') || {};
  const octSettings = JSON.parse(await store.get('oct_settings_' + deviceId) || 'null') || {};
  // Day window opens when the off-peak overnight rate ends — read from tariff tab settings
  const _offPeakEnd = octSettings.offPeakEnd || '05:30';
  const [_opEndH, _opEndM] = _offPeakEnd.split(':').map(Number);
  const windowStartMins = (_opEndH || 5) * 60 + (_opEndM || 30);
  // Window closes at the tariff off-peak start (single source of truth with the Tariff tab).
  const { stopHour, stopMinute } = deriveDayStopTime(octSettings, ds);
  const minMargin = ds.minMargin !== undefined ? parseFloat(ds.minMargin) : 2.0;
  const { access, apiBase, energySiteId: siteId } = tokenData;
  const minuteOfDay = h * 60 + m;
  const stopMinuteOfDay = stopHour * 60 + stopMinute;
  const inWindow = minuteOfDay >= windowStartMins && minuteOfDay < stopMinuteOfDay;

  // Build day strategy once per calendar day (before window guard so UI shows it at any time)
  const currentDateKey = new Date().toLocaleDateString('en-GB', { timeZone: 'Europe/London' });
  if (state.dayRatesCacheDay !== currentDateKey) {
    // Reset operational state for the new day — clears any stale charging/exporting
    // state left over from yesterday (e.g. dayCharging=true when overnight arb ran overnight)
    state.dayCharging = false;
    state.dayChargeStart = null;
    state.dayExporting = false;
    state.dayExportStart = null;
    state.dayLoadSum = 0;   // running total of today's live house-load readings (kWh/hr)
    state.dayLoadCount = 0;  // reading count for today's average; dayLoadAvgPersisted carries across days
    state.dayConsumptionKwhPerHr = 0; // repopulated from live load_power during today's ticks
    state.dayChargeStartMins = null;
    state.dayStats = { kwh: 0, earned: 0, avgRate: 0, importCost: 0, rateSum: 0, rateSamples: 0 };
    state.dayExportSlots = [];
    state.dayFloorApplied = false;
    state.dayChargeHold = false;
    state.dayExportRatesCache = []; // today's export rates, cached for the intraday sell re-plan
    state.dayArbSlotTimes = [];     // arb slot timestamps to exclude from re-planned sells
    state.dayLastReplan = null;     // throttle stamp (ms) for the intraday re-plan

    const _londonDate = new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/London' });
    const _londonTz = new Date().toLocaleTimeString('en-GB', { timeZone: 'Europe/London', timeZoneName: 'short' }).includes('BST') ? '+01:00' : '+00:00';
    const windowStart = new Date(`${_londonDate}T${String(_opEndH || 5).padStart(2,'0')}:${String(_opEndM || 30).padStart(2,'0')}:00${_londonTz}`);
    const stopTimeDate = new Date(`${_londonDate}T${String(stopHour).padStart(2,'0')}:${String(stopMinute).padStart(2,'0')}:00${_londonTz}`);
    const [exportRates, importRate] = await Promise.all([
      getOctopusRatesForWindow(store, windowStart, stopTimeDate, deviceId),
      getImportDayRate(store, deviceId)
    ]);
    state.dayImportRate = importRate;
    if (!importRate) log(state, 'Day: import rate unavailable — day costs will not be tracked. Check Settings and press Re-detect tariff.');
    // Cache off-peak rate for sell-export cost attribution. getGoOffPeakRate returns the stored
    // offPeakRate when present, else falls back to the tariff's night-unit-rate (Intelligent Octopus
    // Go and other two-rate tariffs), so this is populated even when standard-unit-rates is empty.
    state.dayOffPeakRate = await getGoOffPeakRate(store, deviceId);
    const EFFICIENCY = 0.9;
    const SLOT_KWH = EXPORT_KWH_PER_SLOT; // ~10kW export discharge × 0.5hr (see EXPORT_KW)
    const CHARGE_RATE_KW = 3.68;
    const pctForPlan = currentPctRaw >= 0 ? currentPctRaw : 0;
    const isManualFloor = ds.awayMode === false && ds.manualFloorPct !== undefined;
    const planFloorPct = isManualFloor ? ds.manualFloorPct : 10;
    // House load for planning: the average measured on previous days (persists across days, so a
    // sunny full-battery day doesn't blind us). Falls back to 0.5 kWh/hr — a realistic always-on
    // standby base load (fridge, freezer, networking, gateway) — because the old 0.3 default was
    // too low for real homes and drained the house before the overnight cheap rate.
    const planConsumption = state.dayLoadAvgPersisted > 0 ? state.dayLoadAvgPersisted : 0.5;
    const offPeakStartMins = stopMinuteOfDay; // window closes at the tariff off-peak start
    const usableKwh = Math.max(0, (100 - planFloorPct) / 100 * 13.5);
    const cRateAtBuild = planConsumption;
    const maxSlotsFullBattery = Math.max(1, Math.floor(usableKwh / (SLOT_KWH + cRateAtBuild * 0.5)));
    const sellEnabled = ds.sellEnabled !== false; // default true
    const arbEnabled = ds.arbEnabled !== false;   // default true

    const sortedRates = exportRates.slice().sort((a, b) => new Date(a.validFrom) - new Date(b.validFrom));
    let arbWindow = [], sellWindow = [];
    let dayExportSlots = [], dayNeedsCharge = false, dayChargeTargetPct = 100, dayChargeSlot = null;
    let dayEstimatedRevenue = 0, dayEstimatedImportCost = 0;

    state.dayRatesCacheDay = currentDateKey; // always set to prevent retry storm if rates are empty
    if (exportRates.length > 0) {
      // Arb strategy: spread-profitable slots, will import from grid
      if (arbEnabled && importRate) {
        const profitable = sortedRates.filter(r => (r.value * EFFICIENCY) - importRate >= minMargin);
        arbWindow = findBestConsecutiveWindow(profitable, maxSlotsFullBattery);
      }

      // Sell strategy: pick highest-rate slots the battery can actually sustain.
      // Greedy by rate: try best slots first, simulate forward chronologically to verify
      // the battery stays above the floor after each export and house drain gap.
      if (sellEnabled) {
        const arbTimes = new Set(arbWindow.map(s => s.validFrom));
        const forSell = sortedRates.filter(s => !arbTimes.has(s.validFrom));
        const cRateForSell = planConsumption;
        const sellCandidates = forSell.map(s => {
          const _tsStr = new Date(s.validFrom).toLocaleTimeString('en-GB', { timeZone: 'Europe/London', hour: '2-digit', minute: '2-digit', hour12: false });
          const [_tsh, _tsm] = _tsStr.split(':').map(Number);
          return { ...s, timeMin: _tsh * 60 + _tsm };
        });
        // Sell floor = the overnight recharge cost (off-peak rate) plus the round-trip margin, since
        // exported energy is refilled overnight at off-peak, not at the daytime import rate.
        const offPeakForSell = state.dayOffPeakRate || (octSettings.offPeakRate ? parseFloat(octSettings.offPeakRate) : 0);
        const minSellRate = offPeakForSell > 0 ? (offPeakForSell + minMargin) / EFFICIENCY : null;
        sellWindow = planSellSlots({
          rates: sellCandidates, pctForPlan, planFloorPct, minuteOfDay,
          cRateForSell, offPeakStartMins, isManualFloor, windowStartMins, minSellRate,
          importRate
        });
      }

      // Combine all slots chronologically, tagged by type
      const combined = [
        ...sellWindow.map(s => ({ ...s, slotType: 'sell' })),
        ...arbWindow.map(s => ({ ...s, slotType: 'arb' }))
      ].sort((a, b) => new Date(a.validFrom) - new Date(b.validFrom));

      dayExportSlots = combined.map(s => {
        const _lsStr = new Date(s.validFrom).toLocaleTimeString('en-GB', { timeZone: 'Europe/London', hour: '2-digit', minute: '2-digit', hour12: false });
        const [_lsh, _lsm] = _lsStr.split(':').map(Number);
        // Estimated export for this slot: sell slots carry a partial exportKwh; arb runs a full slot.
        const estKwh = s.slotType === 'arb' ? SLOT_KWH : (s.exportKwh || 0);
        return {
          time: fmt2(_lsh) + ':' + fmt2(_lsm),
          rate: s.value,
          profit: s.slotType === 'arb' && importRate ? parseFloat(((s.value * EFFICIENCY) - importRate).toFixed(1)) : null,
          type: s.slotType,
          estKwh: parseFloat(estKwh.toFixed(2)),
          estMins: Math.min(30, Math.max(1, Math.round(estKwh / EXPORT_KW * 60)))
        };
      });

      // Charge planning: only for arb window, accounts for sell depletion
      const futureArb = arbWindow.filter(s => {
        const _lsStr = new Date(s.validFrom).toLocaleTimeString('en-GB', { timeZone: 'Europe/London', hour: '2-digit', minute: '2-digit', hour12: false });
        const [_lsh, _lsm] = _lsStr.split(':').map(Number);
        return _lsh * 60 + _lsm > minuteOfDay;
      });

      if (futureArb.length > 0 && importRate) {
        const _faStr = new Date(futureArb[0].validFrom).toLocaleTimeString('en-GB', { timeZone: 'Europe/London', hour: '2-digit', minute: '2-digit', hour12: false });
        const [_fah, _fam] = _faStr.split(':').map(Number);
        const firstArbMins = _fah * 60 + _fam;
        const consumptionRate = planConsumption;
        // After sell, battery is at floor; if no sell, estimate drain from now to arb
        const battAfterSell = sellWindow.length > 0 ? planFloorPct
          : Math.max(0, pctForPlan - ((firstArbMins - minuteOfDay) / 60 * consumptionRate / 13.5 * 100));
        const chargeNeededKwh = Math.max(0, (100 - battAfterSell) / 100 * 13.5);
        dayNeedsCharge = chargeNeededKwh > 0.5;
        dayChargeTargetPct = 100;
        const chargeTimeMins = Math.ceil(chargeNeededKwh / CHARGE_RATE_KW * 60) + 15;
        const chargeStartMins = Math.max(minuteOfDay, firstArbMins - chargeTimeMins);
        state.dayChargeStartMins = chargeStartMins;
        if (dayNeedsCharge) {
          dayChargeSlot = {
            startTime: fmt2(Math.floor(chargeStartMins / 60)) + ':' + fmt2(chargeStartMins % 60),
            endTime: fmt2(_fah) + ':' + fmt2(_fam),
            targetPct: 100,
            estimatedCostGbp: parseFloat((chargeNeededKwh * importRate / 100).toFixed(2))
          };
          dayEstimatedImportCost = dayChargeSlot.estimatedCostGbp;
        }
      }

      // Sell revenue uses each slot's estimated partial export (exportKwh); arb still assumes a full
      // slot (it force-charges to 100% first so a full 5kWh discharge is available).
      const sellRevenue = sellWindow.reduce((sum, s) => sum + s.value * EFFICIENCY * (s.exportKwh || 0), 0) / 100;
      const arbRevenue = arbWindow.reduce((sum, s) => sum + s.value * EFFICIENCY * SLOT_KWH, 0) / 100;
      dayEstimatedRevenue = parseFloat((sellRevenue + arbRevenue).toFixed(2));

      state.dayExportSlots = dayExportSlots;
      // Cache today's raw export rates + the arb slot times so the intraday sell re-plan can
      // re-evaluate the SELL window against the live battery % and measured load without another
      // Octopus fetch. Arb slots are excluded there (they run their own charge/export).
      state.dayExportRatesCache = sortedRates.map(r => ({ validFrom: r.validFrom, value: r.value }));
      state.dayArbSlotTimes = arbWindow.map(s => s.validFrom);
      state.dayNeedsCharge = dayNeedsCharge;
      state.dayChargeTargetPct = dayChargeTargetPct;
      state.dayChargeSlot = dayChargeSlot;
      state.dayEstimatedRevenue = dayEstimatedRevenue;
      state.dayEstimatedImportCost = dayEstimatedImportCost;
      state.dayEstimatedProfit = parseFloat((dayEstimatedRevenue - dayEstimatedImportCost).toFixed(2));
      const sellCount = sellWindow.length, arbCount = arbWindow.length;
      const floorLabel = ds.awayMode === false && ds.manualFloorPct !== undefined ? 'manual floor ' + planFloorPct + '%' : 'adaptive floor';
      // Show each slot with its estimated partial export, e.g. "18:30 (~2.3kWh/14m)".
      const slotTimeList = dayExportSlots.map(s => s.time + ' (~' + s.estKwh + 'kWh/' + s.estMins + 'm)').join(', ');
      log(state, 'Day: strategy — ' + (sellCount ? sellCount + ' sell' : '') + (sellCount && arbCount ? ' + ' : '') + (arbCount ? arbCount + ' arb' : '') + ' slot(s)' +
        (slotTimeList ? ' [' + slotTimeList + ']' : '') +
        (dayNeedsCharge && dayChargeSlot ? ', charge ' + dayChargeSlot.startTime + '→' + dayChargeSlot.endTime : '') +
        (importRate ? ' · import ' + importRate.toFixed(1) + 'p' : ' · no import tariff') +
        ' · ' + floorLabel +
        ' · house ' + planConsumption.toFixed(2) + 'kWh/hr');
    }
  }

  if (!inWindow) {
    if (state.dayExporting) {
      try { await setExport(access, apiBase, siteId, false); await setMode(access, apiBase, siteId, 'self_consumption', 0); } catch(e) {}
      state.dayExporting = false;
      state.dayWindowEndReset = false;
      log(state, 'Day: window ended at ' + fmt2(h) + ':' + fmt2(m) + ' — export off, ready for overnight cycle');
    }
    if (state.dayCharging) {
      try { await setMode(access, apiBase, siteId, 'self_consumption', 0); } catch(e) {}
      state.dayCharging = false;
      state.dayWindowEndReset = false;
      log(state, 'Day: window ended — charge off');
    }
    // Restore to self-powered mode once per window-end so Tesla doesn't auto-charge before the overnight cycle
    if (!state.dayWindowEndReset) {
      try { await setMode(access, apiBase, siteId, 'self_consumption', 0); } catch(e) {}
      state.dayWindowEndReset = true;
    }
    return;
  }
  state.dayWindowEndReset = false; // clear flag when window is active so it fires again next window-end

  const pct = currentPctRaw >= 0 ? currentPctRaw : 0;
  const pctInt = Math.round(pct);
  const now = Date.now();

  // Adaptive house-load tracking — measured directly from Tesla's live load_power, which is
  // already in the live_status response we fetch each tick (so zero extra Tesla calls). This
  // replaces the old battery-%-drop inference, which saw nothing on sunny days when the battery
  // stayed full and so fell back to an over-optimistic 0.3 kWh/hr default and drained the house.
  // Accumulate a running average of TODAY's readings, from window-open (05:30) onwards, so by
  // export time the reserve floor reflects the house's actual measured passive load across the
  // whole day rather than any hardcoded guess.
  if (loadPowerKw != null && loadPowerKw >= 0) {
    // Clamp a single reading so a transient spike or glitch can't skew the day's average.
    const sample = Math.max(0.05, Math.min(3.0, loadPowerKw));
    state.dayLoadSum = (state.dayLoadSum || 0) + sample;
    state.dayLoadCount = (state.dayLoadCount || 0) + 1;
  }
  const loadCount = state.dayLoadCount || 0;
  // Seed from the persisted cross-day average until today has a few readings; only a brand-new
  // install with no history at all ever falls through to the 0.5 kWh/hr cold-start default.
  const persistedAvg = state.dayLoadAvgPersisted > 0 ? state.dayLoadAvgPersisted : 0.5;
  const measuredRate = loadCount >= 3 ? state.dayLoadSum / loadCount : persistedAvg;
  state.dayConsumptionKwhPerHr = parseFloat(measuredRate.toFixed(3));
  // Slow-moving average that persists across days so tomorrow's plan starts from a real number
  // even if tomorrow is sunny and the battery never drops.
  if (loadCount >= 3) {
    state.dayLoadAvgPersisted = parseFloat(
      (state.dayLoadAvgPersisted > 0
        ? state.dayLoadAvgPersisted * 0.8 + measuredRate * 0.2
        : measuredRate).toFixed(3));
  }

  const reserveFloorPct = computeReserveFloorPct({
    minuteOfDay, stopMinuteOfDay, measuredRate,
    isManualFloor: ds.awayMode === false && ds.manualFloorPct !== undefined,
    manualFloorPct: ds.manualFloorPct
  });
  state.dayReserveFloorPct = reserveFloorPct;

  // ── Intraday sell re-plan ───────────────────────────────────────────────────────────────────
  // The daily strategy is built once at ~05:30 from a ~full battery and the cross-day average house
  // load (dayLoadAvgPersisted). That can be too pessimistic: on a light-load day the house will not
  // actually drain to the floor, so genuine leftover excess exists that the morning plan suppressed
  // (the self-consumption guard demanded the slot clear import÷0.9). Re-evaluate the SELL window on a
  // ~30-min cadence using the LIVE battery % and TODAY's measured load, replacing only FUTURE sell
  // slots. Arb slots (which drive charge timing) are left exactly as planned. The runtime floor gate
  // (pctInt > reserveFloorPct) still bounds every export, so a re-plan can never sell below the floor.
  const sellEnabledRT = ds.sellEnabled !== false;
  const REPLAN_INTERVAL_MS = 30 * 60 * 1000;
  const replanDue = !state.dayLastReplan || (now - state.dayLastReplan >= REPLAN_INTERVAL_MS);
  if (sellEnabledRT && currentPctRaw >= 0 && !state.dayExporting && !state.dayCharging
      && Array.isArray(state.dayExportRatesCache) && state.dayExportRatesCache.length && replanDue) {
    state.dayLastReplan = now;
    const EFFICIENCY = 0.9;
    const isManualFloorRT = ds.awayMode === false && ds.manualFloorPct !== undefined;
    const planFloorPctRT = isManualFloorRT ? ds.manualFloorPct : 10;
    const offPeakForSellRT = state.dayOffPeakRate || (octSettings.offPeakRate ? parseFloat(octSettings.offPeakRate) : 0);
    const minSellRateRT = offPeakForSellRT > 0 ? (offPeakForSellRT + minMargin) / EFFICIENCY : null;
    const arbTimesRT = new Set(state.dayArbSlotTimes || []);
    // Only FUTURE rate slots can still be sold; exclude arb slots (they run their own charge/export).
    const sellCandidatesRT = state.dayExportRatesCache
      .filter(s => !arbTimesRT.has(s.validFrom))
      .map(s => {
        const _tsStr = new Date(s.validFrom).toLocaleTimeString('en-GB', { timeZone: 'Europe/London', hour: '2-digit', minute: '2-digit', hour12: false });
        const [_tsh, _tsm] = _tsStr.split(':').map(Number);
        return { ...s, timeMin: _tsh * 60 + _tsm };
      })
      .filter(s => s.timeMin > minuteOfDay);
    // Drain clock starts NOW (windowStartMins = minuteOfDay): we plan forward from the live SOE.
    const sellWindowRT = planSellSlots({
      rates: sellCandidatesRT, pctForPlan: pct, planFloorPct: planFloorPctRT, minuteOfDay,
      cRateForSell: measuredRate, offPeakStartMins: stopMinuteOfDay, isManualFloor: isManualFloorRT,
      windowStartMins: minuteOfDay, minSellRate: minSellRateRT, importRate: state.dayImportRate
    });
    // Rebuild dayExportSlots: keep past/current slots (already executed/executing) and ALL arb slots,
    // then splice in the freshly re-planned future SELL slots.
    const kept = (state.dayExportSlots || []).filter(s => {
      const [sh, sm] = s.time.split(':').map(Number);
      return (sh * 60 + sm) <= minuteOfDay || s.type === 'arb';
    });
    const newSellSlots = sellWindowRT.map(s => {
      const _lsStr = new Date(s.validFrom).toLocaleTimeString('en-GB', { timeZone: 'Europe/London', hour: '2-digit', minute: '2-digit', hour12: false });
      const [_lsh, _lsm] = _lsStr.split(':').map(Number);
      const estKwh = s.exportKwh || 0;
      return {
        time: fmt2(_lsh) + ':' + fmt2(_lsm),
        rate: s.value,
        profit: null,
        type: 'sell',
        estKwh: parseFloat(estKwh.toFixed(2)),
        estMins: Math.min(30, Math.max(1, Math.round(estKwh / EXPORT_KW * 60)))
      };
    });
    const combinedRT = [...kept, ...newSellSlots].sort((a, b) => {
      const [ah, am] = a.time.split(':').map(Number); const [bh, bm] = b.time.split(':').map(Number);
      return (ah * 60 + am) - (bh * 60 + bm);
    });
    // Compare the future-sell signature before/after so we only log a real change (not every 30 min).
    const futureSellSig = arr => arr
      .filter(s => { const [x, y] = s.time.split(':').map(Number); return x * 60 + y > minuteOfDay && s.type === 'sell'; })
      .map(s => s.time + ':' + s.estKwh).join(',');
    const changed = futureSellSig(state.dayExportSlots || []) !== futureSellSig(combinedRT);
    state.dayExportSlots = combinedRT;
    // Refresh the revenue estimate from the full combined slot list (past + future) so already-
    // executed slots keep contributing — see estimateDayRevenue for why future-only would under-count.
    state.dayEstimatedRevenue = parseFloat(estimateDayRevenue(combinedRT, EFFICIENCY, EXPORT_KWH_PER_SLOT).toFixed(2));
    state.dayEstimatedProfit = parseFloat((state.dayEstimatedRevenue - (state.dayEstimatedImportCost || 0)).toFixed(2));
    if (changed) {
      const list = newSellSlots.map(s => s.time + ' (~' + s.estKwh + 'kWh/' + s.estMins + 'm)').join(', ');
      log(state, 'Day: re-plan at ' + fmt2(h) + ':' + fmt2(m) + ' — ' +
        (newSellSlots.length ? newSellSlots.length + ' sell slot(s) [' + list + ']' : 'no sell slots') +
        ' · batt ' + pctInt + '% · house ' + measuredRate.toFixed(2) + 'kWh/hr' +
        (state.dayImportRate ? ' · import ' + state.dayImportRate.toFixed(1) + 'p' : ''));
    }
  }

  // The floor is an EXPORT limit, NOT a level to hold the battery at. We deliberately do NOT set a
  // Powerwall backup reserve to the floor: the house keeps running off the battery normally all day
  // and discharges below the floor in the evening for the user's own use (washing etc). Holding the
  // floor as a reserve would instead pin the battery there and import from the grid to keep it — the
  // exact behaviour we are avoiding. The floor is honoured only in the export logic below
  // (pctInt > reserveFloorPct), so exports never eat into the evening reserve.

  const exportSlots = state.dayExportSlots || [];

  // Determine if currently in a profitable export slot
  let inExportSlot = false;
  for (const slot of exportSlots) {
    const [sh, sm] = slot.time.split(':').map(Number);
    const slotMins = sh * 60 + sm;
    if (minuteOfDay >= slotMins && minuteOfDay < slotMins + 30) { inExportSlot = true; break; }
  }

  // Only consider FUTURE slots for charge timing — handles mid-day enabling correctly
  const futureSlots = exportSlots.filter(s => {
    const [sh, sm] = s.time.split(':').map(Number);
    return sh * 60 + sm > minuteOfDay;
  });
  const firstFutureExportMins = futureSlots.length > 0
    ? (() => { const [sh, sm] = futureSlots[0].time.split(':').map(Number); return sh * 60 + sm; })()
    : 9999;

  // Just-in-time charge: only fire when the next upcoming slot is an arb slot (not sell)
  const nextFutureSlot = futureSlots[0];
  const nextIsArb = nextFutureSlot && nextFutureSlot.type === 'arb';
  const chargeStartMins = state.dayChargeStartMins || 0;
  // dayChargeHold latch: once the battery has reached the charge target before the export
  // slot, do NOT re-enter charging when it dips a percent or two. Without this the battery
  // flaps charge→100%→stop→99%→charge every few minutes until the slot, thrashing the
  // Powerwall mode and importing repeatedly from the grid. The hold mode keeps it ~full.
  const shouldCharge = !!(state.dayNeedsCharge &&
    !state.dayChargeHold &&
    nextIsArb &&
    minuteOfDay >= chargeStartMins &&
    minuteOfDay < firstFutureExportMins &&
    pctInt < (state.dayChargeTargetPct || 100) &&
    !inExportSlot);

  if (shouldCharge && !state.dayCharging && !state.dayExporting) {
    try {
      await setMode(access, apiBase, siteId, 'autonomous', 100);
      state.dayCharging = true;
      state.dayChargeStart = { pct, time: now };
      log(state, 'Day: force charge started — battery at ' + pctInt + '%, target ' + state.dayChargeTargetPct + '%');
      await sendPush(store, deviceId, 'Day: charging for export', 'Charging to ' + state.dayChargeTargetPct + '% before export window');
    } catch(e) { log(state, 'Day: charge start error: ' + e.message); }
  }

  if (state.dayCharging && (!shouldCharge || inExportSlot)) {
    try {
      // If the export slot has begun, the export block below will enable export this same tick.
      // If charging finished EARLY (battery hit target before the slot), we must NOT leave the
      // Powerwall in autonomous+0% during the gap — Tesla's own Time-Based Control would then
      // self-export at what IT considers peak, up to an hour before our intended slot. Hold the
      // battery in self_consumption at 100% reserve (never exports) until the real slot starts.
      if (inExportSlot) {
        await setMode(access, apiBase, siteId, 'autonomous', 0);
      } else {
        // Target reached before the slot — hold full and latch so we don't re-charge on a dip.
        await setMode(access, apiBase, siteId, 'self_consumption', 100);
        state.dayChargeHold = true;
      }
      state.dayCharging = false;
      if (state.dayChargeStart) {
        const kwhCharged = parseFloat((Math.max(0, pct - state.dayChargeStart.pct) / 100 * 13.5).toFixed(2));
        const importCostActual = parseFloat((kwhCharged * (state.dayImportRate || 0) / 100).toFixed(2));
        state.dayStats = state.dayStats || { kwh: 0, earned: 0, avgRate: 0, importCost: 0, rateSum: 0, rateSamples: 0 };
        state.dayStats.importCost = parseFloat(((state.dayStats.importCost || 0) + importCostActual).toFixed(2));
        const reason = inExportSlot ? 'export window starting' : 'target reached — holding full until slot';
        log(state, 'Day: charge stopped (' + reason + ') — at ' + pctInt + '%, imported ~' + kwhCharged + ' kWh · £' + importCostActual);
        state.dayChargeStart = null;
      }
    } catch(e) { log(state, 'Day: charge stop error: ' + e.message); }
  }

  // Export slot logic
  const rate = await getOctopusRate(store, deviceId);
  state.dayCurrentRate = rate;
  const shouldExport = inExportSlot && pctInt > reserveFloorPct && !state.dayCharging;

  if (shouldExport && !state.dayExporting) {
    try {
      // Hand the forecast floor to the Powerwall itself as its backup reserve so the HARDWARE stops
      // exporting at the floor, not us. The software gate (pctInt > reserveFloorPct) only re-checks
      // when a cron tick happens to run, and Netlify's scheduled functions are best-effort — a ~12-min
      // gap at ~10kW discharge overshoots the floor by ~13% (23 Dec: floor 16%, sold down to 10%).
      // Setting the reserve here caps the discharge regardless of tick timing, at zero extra API cost
      // (a command, not a billed live_status read). On stop we revert to self_consumption/0 (below),
      // so the house still runs the reserved charge down on cheap stored energy to 23:30 — we never
      // hold the floor by importing from the grid. Applies to BOTH Away (adaptive floor) and At-home
      // (manual floor), since both overshoot the same way.
      await setMode(access, apiBase, siteId, 'autonomous', reserveFloorPct);
      await setExport(access, apiBase, siteId, true);
      state.dayExporting = true;
      // Tag the export with its slot type so cost can be attributed correctly on stop
      const currentExportSlot = exportSlots.find(s => {
        const [sh, sm] = s.time.split(':').map(Number);
        const slotMins = sh * 60 + sm;
        return minuteOfDay >= slotMins && minuteOfDay < slotMins + 30;
      });
      state.dayExportStart = { pct, time: now, rate, type: currentExportSlot ? currentExportSlot.type : (state.dayNeedsCharge ? 'arb' : 'sell') };
      log(state, 'Day: export on — ' + (rate > 0 ? rate.toFixed(1) + 'p' : 'rate unavailable') + ' (battery ' + pctInt + '%, floor ' + reserveFloorPct + '%)');
      await sendPush(store, deviceId, 'Day export started', (rate > 0 ? rate.toFixed(1) + 'p/kWh · ' : '') + 'Battery at ' + pctInt + '%');
    } catch(e) { log(state, 'Day: export start error: ' + e.message); }
  } else if (!shouldExport && state.dayExporting && !state.carSyncPausedExport) {
    try {
      await setExport(access, apiBase, siteId, false);
      // Restore normal self-powered mode at 0% reserve — never hold the floor. After an export the
      // house resumes running off the battery freely, including down through the floor in the evening
      // for the user's own use. The floor was already honoured while exporting (we stopped at it), so
      // there is nothing to protect by pinning a reserve here.
      await setMode(access, apiBase, siteId, 'self_consumption', 0);
      state.dayExporting = false;
      if (state.dayExportStart) {
        const durationHrs = (now - state.dayExportStart.time) / 3600000;
        const totalDropPct = state.dayExportStart.pct - pct;
        const houseUsedPct = durationHrs * measuredRate / 13.5 * 100;
        const netExportedKwh = parseFloat((Math.max(0, totalDropPct - houseUsedPct) / 100 * 13.5).toFixed(2));
        const useRate = state.dayExportStart.rate > 0 ? state.dayExportStart.rate : (rate > 0 ? rate : 0);
        const avgPeriodRate = useRate > 0 && rate > 0 ? (useRate + rate) / 2 : useRate;
        const periodEarned = parseFloat((netExportedKwh * avgPeriodRate / 100).toFixed(2));
        state.dayStats = state.dayStats || { kwh: 0, earned: 0, avgRate: 0, importCost: 0, rateSum: 0, rateSamples: 0 };
        state.dayStats.kwh = parseFloat((state.dayStats.kwh + netExportedKwh).toFixed(2));
        state.dayStats.earned = parseFloat((state.dayStats.earned + periodEarned).toFixed(2));
        if (avgPeriodRate > 0) {
          state.dayStats.rateSum = (state.dayStats.rateSum || 0) + avgPeriodRate;
          state.dayStats.rateSamples = (state.dayStats.rateSamples || 0) + 1;
          state.dayStats.avgRate = parseFloat((state.dayStats.rateSum / state.dayStats.rateSamples).toFixed(1));
        }
        // Attribute cost for sell exports: the kWh came from the overnight charge at off-peak rate
        if (netExportedKwh > 0 && (state.dayExportStart.type || 'sell') === 'sell') {
          const sellChargeRate = state.dayOffPeakRate || (state.stats && state.stats.offPeakRate) || 0;
          if (sellChargeRate > 0) {
            const sellCost = parseFloat((netExportedKwh * sellChargeRate / 100).toFixed(2));
            state.dayStats.importCost = parseFloat(((state.dayStats.importCost || 0) + sellCost).toFixed(2));
          }
        }
        // (Arb export cost was already added to dayStats.importCost when the charge phase ended)
        state.dayExportStart = null;
        const floorMode = ds.awayMode === false && ds.manualFloorPct !== undefined ? 'manual' : 'adaptive';
        const reason = pctInt <= reserveFloorPct ? 'reserve floor (' + pctInt + '% ≤ ' + reserveFloorPct + '% ' + floorMode + ')' : 'slot ended';
        log(state, 'Day: export off — ' + reason + ' · ~' + netExportedKwh + ' kWh · £' + periodEarned);
        await sendPush(store, deviceId, 'Day export ended', '~' + netExportedKwh + ' kWh · Est. £' + periodEarned);
      }
    } catch(e) { log(state, 'Day: export stop error: ' + e.message); }
  }

  // No periodic reserve refresh — the adaptive floor only controls when to stop exporting
  // (via shouldExport condition). After export stops, self_consumption mode lets the house
  // drain the battery naturally to 0% by stop time without locking in a reserve.
}

async function runCarSync(state, store, tokenData, settings, deviceId, phase1Reserve = 50, arbSettings = {}) {
  if (!tokenData.vehicleId) return;
  const { access, apiBase, energySiteId: siteId } = tokenData;
  const priority = settings.priority || 'export';
  const arbExporting = state.phase === 2;
  const isExporting = arbExporting || !!state.dayExporting;

  // Export-first during Phase 2: stay dormant, but if car control enabled send mid-cycle charge_stop
  if (arbExporting && priority === 'export') {
    if (state.carSyncActive) {
      try { await setMode(access, apiBase, siteId, 'autonomous', 0); } catch(e) {}
      state.carSyncActive = false;
      state.carChargingSince = null;
    }
    // Mid-Phase-2 car control: if car starts charging during export, stop it
    if (arbSettings.carControlEnabled && tokenData.vehicleId) {
      const now2 = Date.now();
      if (!state.midPhase2CarCheckTime || (now2 - state.midPhase2CarCheckTime) > 2 * 60 * 1000) {
        state.midPhase2CarCheckTime = now2;
        try {
          const vState = await getVehicleState(access, apiBase, tokenData.vehicleId);
          if (vState === 'online') {
            const cs = await getVehicleChargeState(access, apiBase, tokenData.vehicleId);
            if (cs.state === 'Charging' && !state.midPhase2CarStopSent) {
              await wakeVehicle(access, apiBase, tokenData.vehicleId);
              const limit = arbSettings.carChargeLimitPhase2 || 50;
              await store.set('pending_vehicle_cmd_' + deviceId, JSON.stringify({ cmd: 'charge_stop', chargeLimit: limit, requestedAt: Date.now() }));
              state.midPhase2CarStopSent = true;
              log(state, 'Car sync: car started charging mid-Phase 2 (export-first) — sending charge stop');
            }
          }
        } catch(e) {}
      }
    }
    return;
  }

  // Day export with export-first: stay dormant
  if (state.dayExporting && priority === 'export') {
    if (state.carSyncActive) {
      try { await setMode(access, apiBase, siteId, 'autonomous', 0); } catch(e) {}
      state.carSyncActive = false;
      state.carChargingSince = null;
    }
    return;
  }

  // Rate-limit vehicle checks: 1 min when active or recently stopped, 2 min when idle
  const now = Date.now();
  const recentlyStopped = state.carSyncRecentStop && (now - state.carSyncRecentStop) < 10 * 60 * 1000;
  const checkInterval = (state.carSyncActive || recentlyStopped) ? 60000 : 2 * 60 * 1000;
  if (state.carSyncLastCheck && (now - state.carSyncLastCheck) < checkInterval) return;
  state.carSyncLastCheck = now;

  let vehicleCharging = false;
  try {
    const vState = await getVehicleState(access, apiBase, tokenData.vehicleId);
    if (vState === 'online') {
      const chargeState = await getVehicleChargeState(access, apiBase, tokenData.vehicleId);
      vehicleCharging = chargeState.state === 'Charging';
    }
  } catch(e) { return; }

  if (vehicleCharging) {
    if (!state.carChargingSince) state.carChargingSince = Date.now();
    const minsCharging = (Date.now() - state.carChargingSince) / 60000;
    if (minsCharging >= 2) {
      // Car-first during Phase 2: pause export, charge battery alongside car at cheap Go rate
      if (isExporting && priority === 'car' && !state.carSyncPausedExport) {
        try { await setExport(access, apiBase, siteId, false); } catch(e) {}
        try { await setMode(access, apiBase, siteId, 'autonomous', 100); } catch(e) {}
        state.carSyncPausedExport = true;
        log(state, 'Car sync: pausing export — charging battery with car at cheap rate');
      }
      if (!state.carSyncActive) {
        try {
          await setMode(access, apiBase, siteId, 'autonomous', 100);
          state.carSyncActive = true;
          log(state, 'Car sync: active — battery charging with car (reserve 100%)');
          await sendPush(store, deviceId, 'Car detected charging', state.carSyncPausedExport ? 'Battery charging with car · Export paused' : 'Battery charging alongside car');
        } catch(e) { log(state, 'Car sync start error: ' + e.message); }
      }
    }
  } else {
    state.carChargingSince = null;
    if (state.carSyncActive) {
      state.carSyncRecentStop = Date.now();
      try {
        const restore = carStopRestoreMode(state, phase1Reserve);
        await setMode(access, apiBase, siteId, restore.mode, restore.reserve);
        state.carSyncActive = false;

        if (state.carSyncPausedExport) {
          state.carSyncPausedExport = false;

          if (state.phase === 2) {
            // Viability check before resuming Phase 2 export
            const londonNowStr = new Date().toLocaleTimeString('en-GB', { timeZone: 'Europe/London', hour: '2-digit', minute: '2-digit', hour12: false });
            const [_lnh, _lnm] = londonNowStr.split(':').map(Number);
            const nowMins = _lnh * 60 + _lnm;
            const endMins = (arbSettings.endHour || 5) * 60 + (arbSettings.endMinute || 30);
            const minsLeft = endMins >= nowMins ? endMins - nowMins : (24 * 60 - nowMins + endMins);
            const currentPct = state.stats.phase2LastPct || 50;
            const exportMinsNeeded = Math.ceil((currentPct / 100 * 13.5) / 5.0 * 60);
            if (minsLeft >= exportMinsNeeded + 60) {
              try { await setExport(access, apiBase, siteId, true); } catch(e) {}
              log(state, 'Car sync: car stopped — ' + minsLeft + ' min left, resuming Phase 2 export from ' + currentPct + '%');
              await sendPush(store, deviceId, 'Car finished charging', 'Export resumed · ' + minsLeft + ' min remaining');
            } else {
              state.phase = 3;
              state.stats.phase3StartPct = currentPct;
              await setMode(access, apiBase, siteId, 'autonomous', 100);
              log(state, 'Car sync: car stopped — only ' + minsLeft + ' min left, not enough to export + recharge — skipping to Phase 3');
              await sendPush(store, deviceId, 'Car finished charging', 'Not enough time to export before ' + fmt2(arbSettings.endHour || 5) + ':' + fmt2(arbSettings.endMinute || 30) + ' — recharging now');
            }
          } else if (state.dayExporting) {
            try { await setExport(access, apiBase, siteId, true); } catch(e) {}
            log(state, 'Car sync: car stopped — Day export resumed');
            await sendPush(store, deviceId, 'Car finished charging', 'Export resumed');
          } else {
            log(state, 'Car sync: car stopped — reserve reset to 0%');
          }

        } else if (state.phase === 3) {
          log(state, 'Car sync: car stopped — Phase 3 active, reserve kept at 100%');
          await sendPush(store, deviceId, 'Car finished charging', 'Battery recharge continuing');
        } else if (state.phase === 4) {
          log(state, 'Car sync: car stopped — Phase 4 standby, reserve kept at 100% until ' + fmt2(arbSettings.endHour || 5) + ':' + fmt2(arbSettings.endMinute || 30));
          await sendPush(store, deviceId, 'Car finished charging', 'Battery held full until ' + fmt2(arbSettings.endHour || 5) + ':' + fmt2(arbSettings.endMinute || 30));
        } else if (state.dayCharging) {
          log(state, 'Car sync: car stopped — Day charge active, reserve kept at 100%');
          await sendPush(store, deviceId, 'Car finished charging', 'Battery continuing to charge for export');
        } else {
          log(state, 'Car sync: car stopped — reserve reset to 0%');
          await sendPush(store, deviceId, 'Car finished charging', 'Normal mode restored');
        }
      } catch(e) { log(state, 'Car sync stop error: ' + e.message); }
    }
  }
}

async function processUser(store, deviceId) {
  const state = JSON.parse(await store.get('state_' + deviceId) || JSON.stringify(DEFAULT_STATE));
  const pendingCmd = JSON.parse(await store.get('pending_vehicle_cmd_' + deviceId) || 'null');

  let tokenData = JSON.parse(await store.get('token_' + deviceId) || 'null');
  if (!tokenData) return;

  // Keep the stored tariff codes in step with the user's Octopus account (once a day, free API).
  // Writes oct_settings itself; any log line persists via the state save at the end of the tick.
  await autoDetectTariff(store, deviceId, state);

  const carSyncSettings = JSON.parse(await store.get('car_sync_settings_' + deviceId) || 'null');
  const carSyncEnabled = !!(carSyncSettings && carSyncSettings.enabled && tokenData.vehicleId);

  if (tokenData.expiry && Date.now() > tokenData.expiry - 120000) {
    try {
      const refreshed = await refreshTeslaToken(tokenData);
      if (refreshed.access_token) {
        tokenData.access = refreshed.access_token;
        tokenData.refresh = refreshed.refresh_token;
        tokenData.expiry = Date.now() + refreshed.expires_in * 1000;
        await store.set('token_' + deviceId, JSON.stringify(tokenData));
      }
    } catch (e) { log(state, 'Token refresh error: ' + e.message); }
  }

  const timedExport = JSON.parse(await store.get('timed_export_' + deviceId) || 'null');
  if (timedExport && timedExport.endTime) {
    if (Date.now() >= timedExport.endTime) {
      try {
        await setExport(tokenData.access, tokenData.apiBase, tokenData.energySiteId, false);
        await sendPush(store, deviceId, 'Timed export finished', 'Export stopped — timer complete');
        await store.delete('timed_export_' + deviceId);
      } catch (e) {
        // Only give up after 10 minutes of failed retries to avoid retrying forever
        if (Date.now() - timedExport.endTime > 10 * 60 * 1000) {
          await store.delete('timed_export_' + deviceId);
        }
      }
    } else if (!timedExport.startNotified) {
      const minsRemaining = Math.round((timedExport.endTime - Date.now()) / 60000);
      await sendPush(store, deviceId, 'Timed export started', 'Exporting to grid · ~' + minsRemaining + ' min');
      timedExport.startNotified = true;
      await store.set('timed_export_' + deviceId, JSON.stringify(timedExport));
    }
  }

  // Read pctExport before live_status so idle check can account for it
  const pctExport = JSON.parse(await store.get('pct_export_' + deviceId) || 'null');
  const hasPctExport = pctExport && pctExport.targetPct !== undefined;

  // ── Tesla data-call gating (see shouldFetchLive) ────────────────────────────────────────────
  const _now = Date.now();
  const _ltStr = new Date().toLocaleTimeString('en-GB', { timeZone: 'Europe/London', hour: '2-digit', minute: '2-digit', hour12: false });
  const [_lth, _ltm] = _ltStr.split(':').map(Number);
  const _ltMins = _lth * 60 + _ltm;
  const _gate = shouldFetchLive({
    enabled: state.enabled, phase: state.phase, dayEnabled: state.dayEnabled, holidayEnabled: state.holidayEnabled,
    carSyncEnabled, hasPctExport, pendingCmd, timedExportActive: !!(timedExport && timedExport.endTime),
    dayExporting: state.dayExporting, dayCharging: state.dayCharging, dayExportSlots: state.dayExportSlots,
    dayNeedsCharge: state.dayNeedsCharge, dayChargeStartMins: state.dayChargeStartMins,
    ltMins: _ltMins, lastLivePoll: state.lastLivePoll, nowMs: _now
  });

  let currentPct = -1;
  let currentLoadKw = -1;
  if (_gate.poll) {
    try {
      const live = await teslaGet(tokenData.access, tokenData.apiBase, `/api/1/energy_sites/${tokenData.energySiteId}/live_status`);
      state.lastLivePoll = _now;
      currentPct = Math.round(live.response?.percentage_charged ?? -1);
      // load_power is the live house load in WATTS — reused for the adaptive reserve floor.
      currentLoadKw = live.response?.load_power != null ? live.response.load_power / 1000 : -1;
      if (currentPct >= 0) {
        const soeHistory = JSON.parse(await store.get('soe_history_' + deviceId) || '[]');
        const lastEntry = soeHistory[soeHistory.length - 1];
        const fiveMinAgo = Date.now() - 5 * 60 * 1000;
        if (!lastEntry || lastEntry.t < fiveMinAgo) {
          soeHistory.push({ t: Date.now(), pct: currentPct });
          const cutoff = Date.now() - 6 * 24 * 3600 * 1000;
          await store.set('soe_history_' + deviceId, JSON.stringify(soeHistory.filter(r => r.t > cutoff)));
        }
      }
    } catch (e) {}
  }

  if (hasPctExport) {
    if (currentPct >= 0 && currentPct <= pctExport.targetPct + 4) {
      try {
        await setExport(tokenData.access, tokenData.apiBase, tokenData.energySiteId, false);
        await sendPush(store, deviceId, 'Export target reached', 'Battery at ' + currentPct + '% — export stopped');
        await store.delete('pct_export_' + deviceId);
      } catch (e) {}
    } else if (!pctExport.startNotified) {
      await sendPush(store, deviceId, 'Export to target started', 'Exporting to grid until battery reaches ' + pctExport.targetPct + '%');
      pctExport.startNotified = true;
      await store.set('pct_export_' + deviceId, JSON.stringify(pctExport));
    }
  }

  if (pendingCmd && tokenData.vehicleId) {
    const { access, apiBase } = tokenData;
    const vehicleId = tokenData.vehicleId;
    // A car waking from deep sleep can take several minutes and may need multiple nudges; a 5-min
    // window only gave ~1-2 wake attempts and often abandoned the resume before the car was online,
    // stranding it at the Phase-2 park limit. 15 min spans ~5 ticks of wake attempts.
    if (Date.now() - pendingCmd.requestedAt > 15 * 60 * 1000) {
      log(state, 'Vehicle command timed out: ' + pendingCmd.cmd);
      await store.delete('pending_vehicle_cmd_' + deviceId);
    } else {
      try {
        // wake_up both nudges the car AND returns its current online/asleep state, so we drive the
        // readiness check off its response — no separate getVehicleState GET (keeps vehicle API
        // calls flat despite the longer window; the car's own charge target is unaffected).
        const wakeResp = await wakeVehicle(access, apiBase, vehicleId);
        const vState = wakeResp?.response?.state || 'unknown';
        if (vState === 'online') {
          if (pendingCmd.cmd === 'charge_stop') {
            // Capture the car's OWN charge target before we park it, so Phase 3 restores it (not 80%).
            if (state.carOriginalLimit == null) {
              try {
                const info = await getVehicleChargeState(access, apiBase, vehicleId);
                if (shouldCaptureCarLimit(info.limit, pendingCmd.chargeLimit || 50)) {
                  state.carOriginalLimit = info.limit;
                  log(state, 'Vehicle: remembered your charge target of ' + info.limit + '% — will restore it in Phase 3');
                }
              } catch(e) {}
            }
            await vehicleSetChargeLimit(access, apiBase, vehicleId, pendingCmd.chargeLimit || 50);
            await vehicleChargeStop(access, apiBase, vehicleId);
            log(state, 'Vehicle: charge limit set to ' + (pendingCmd.chargeLimit || 50) + '%, charging stopped for Phase 2 export');
            await sendPush(store, deviceId, 'Car charging stopped', 'Charge limit set to ' + (pendingCmd.chargeLimit || 50) + '% — export running');
          } else if (pendingCmd.cmd === 'charge_resume') {
            await vehicleSetChargeLimit(access, apiBase, vehicleId, pendingCmd.chargeLimit);
            await vehicleChargeStart(access, apiBase, vehicleId);
            log(state, 'Vehicle: charging resumed at ' + pendingCmd.chargeLimit + '% limit');
            await sendPush(store, deviceId, 'Car charging resumed', 'Charging to ' + pendingCmd.chargeLimit + '%');
          }
          await store.delete('pending_vehicle_cmd_' + deviceId);
        }
        // Still asleep/offline: the wake_up above has nudged it; we retry on the next tick until online.
      } catch (e) { log(state, 'Vehicle command error: ' + e.message); }
    }
    await store.set('state_' + deviceId, JSON.stringify(state));
    if (!deviceMayControlPowerwall(state, { carSyncEnabled })) return;
  }

  if (!deviceMayControlPowerwall(state, { carSyncEnabled })) {
    return;
  }

  const rawSettings = await store.get('arb_settings_' + deviceId);
  const s = rawSettings ? { ...DEFAULT_SETTINGS, ...JSON.parse(rawSettings) } : DEFAULT_SETTINGS;
  const { chargeTargetPct, startHour, startMinute, endHour, endMinute } = s;
  const { access, apiBase, energySiteId: siteId } = tokenData;
  const londonTimeStr = new Date().toLocaleTimeString('en-GB', { timeZone: 'Europe/London', hour: '2-digit', minute: '2-digit', hour12: false });
  const [h, m] = londonTimeStr.split(':').map(Number);
  const pct = currentPct >= 0 ? currentPct : 0;

  try {
    if (!state.enabled && state.phase > 0) {
      await setExport(access, apiBase, siteId, false);
      await setMode(access, apiBase, siteId, 'self_consumption', 0);
      log(state, 'Arbitrage disabled mid-cycle — export stopped, normal mode restored');
      state.phase = 0;
    }
    else if (state.phase === 0 && state.enabled && (() => {
      const startMins = startHour * 60 + startMinute;
      const endMins = endHour * 60 + endMinute;
      const nowMins = h * 60 + m;
      return startMins > endMins
        ? (nowMins >= startMins || nowMins < endMins)
        : (nowMins >= startMins && nowMins < endMins);
    })()) {
      state.phase = 1;
      state.stats = { kwh: 0, rate: 0, earned: 0, phase2StartPct: 0, phase1StartPct: pct, offPeakRate: null, importCost: 0, profit: 0 };
      state.phase1CarStopSent = false;
      state.phase1CarCheckTime = null;
      state.carOriginalLimit = null;
      state.carLowSkipExport = false;
      log(state, '=== Arbitrage cycle started ===');
      await setExport(access, apiBase, siteId, false);
      await setMode(access, apiBase, siteId, 'autonomous', chargeTargetPct);
      log(state, 'Phase 1: Reserve set to ' + chargeTargetPct + '% — charging from grid (export disabled)');
      await sendPush(store, deviceId, 'Overnight cycle started', 'Charging battery to ' + chargeTargetPct + '%');
      try { const r = await getGoOffPeakRate(store, deviceId); if (r) { state.stats.offPeakRate = r; } else { log(state, 'Note: import rate unavailable — night costs will not be tracked. Check Settings and press Re-detect tariff.'); } } catch(e) { log(state, 'Note: import rate fetch error — night costs will not be tracked'); }
    }
    else if (state.phase === 1) {
      // Re-apply export-off and autonomous mode every tick to prevent Tesla reverting
      try { await setExport(access, apiBase, siteId, false); await setMode(access, apiBase, siteId, 'autonomous', chargeTargetPct); } catch(e) {}
      if (m % 30 < 3) log(state, 'Phase 1 charging — battery at ' + pct + '%');
      // Car is allowed to keep charging through Phase 1 (house-battery charge). Both draw cheap
      // off-peak, so pausing the car here only shrinks its charge window. The car is paused only for
      // the Phase 2 export (see the Phase 1→2 transition below) and resumed in Phase 3. This also
      // avoids spending vehicle API calls every tick through Phase 1.
      if (pct >= chargeTargetPct) {
        log(state, 'Phase 1 complete — battery reached ' + pct + '%');
        const endTotalMins = endHour * 60 + endMinute;
        const nowTotalMins = h * 60 + m;
        const minsRemaining = endTotalMins >= nowTotalMins ? endTotalMins - nowTotalMins : (24 * 60 - nowTotalMins + endTotalMins);
        const exportMins = Math.ceil((pct / 100 * 13.5) / 5.0 * 60);
        const minExportWindow = 30;
        // Read the car ONCE here — used both for the low-SOC "prioritise car" check and to capture
        // the car's own charge limit (so the Phase 2 park handler needs no second read).
        let carInfo = null;
        if (s.carControlEnabled && tokenData.vehicleId) {
          try { carInfo = await getVehicleChargeState(access, apiBase, tokenData.vehicleId); } catch(e) {}
        }
        const carLow = carInfo && shouldSkipExportForLowCar(carInfo.soc, s.carLowSocThreshold);
        if (minsRemaining < exportMins + minExportWindow) {
          log(state, 'Export skipped — only ' + minsRemaining + ' min until ' + fmt2(endHour) + ':' + fmt2(endMinute) + ', need ~' + (exportMins + minExportWindow) + ' min — recharging instead');
          state.phase = 3;
          state.stats.phase3StartPct = pct;
          await setMode(access, apiBase, siteId, 'autonomous', 100);
          log(state, 'Phase 3: Recharging from grid');
          await sendPush(store, deviceId, 'Overnight export skipped', 'Not enough time before ' + fmt2(endHour) + ':' + fmt2(endMinute) + ' — recharging instead');
        } else if (carLow) {
          // Car is below the user's "prioritise car" threshold — skip the overnight export this cycle
          // and let the car charge to its own target at the cheap rate. Recharge the battery to 100%
          // alongside (reserve 100%); do NOT park/stop the car.
          state.phase = 3;
          state.stats.phase3StartPct = pct;
          state.carLowSkipExport = true;
          await setExport(access, apiBase, siteId, false);
          await setMode(access, apiBase, siteId, 'autonomous', 100);
          log(state, 'Car at ' + carInfo.soc + '% is below your ' + s.carLowSocThreshold + '% threshold — skipping overnight export so the car charges cheaply; recharging battery to 100%');
          await sendPush(store, deviceId, 'Charging the car first', 'Car at ' + carInfo.soc + '% — export skipped so it charges at the cheap rate');
        } else {
          state.phase = 2;
          const rate = await getOctopusRate(store, deviceId);
          state.stats.phase2StartPct = pct;
          // Retry off-peak rate fetch if it was unavailable at Phase 1 start
          if (!state.stats.offPeakRate) {
            try { const r = await getGoOffPeakRate(store, deviceId); if (r) { state.stats.offPeakRate = r; } } catch(e) {}
          }
          state.stats.rateSum = rate;
          state.stats.rateSamples = rate > 0 ? 1 : 0;
          state.stats.rate = rate;
          state.stats.phase2LastPct = pct;
          state.stats.phase2LastPctTime = Date.now();
          await setMode(access, apiBase, siteId, 'autonomous', 0);
          await setExport(access, apiBase, siteId, true);
          log(state, 'Phase 2: Export enabled' + (rate > 0 ? ' at ' + rate.toFixed(1) + 'p/kWh' : ' (rate unavailable — will retry)'));
          await sendPush(store, deviceId, 'Battery charged — exporting now', 'Battery at ' + pct + '%, exporting to grid' + (rate > 0 ? ' at ' + rate.toFixed(1) + 'p/kWh' : ''));
          const carSyncCarFirst = carSyncEnabled && carSyncSettings.priority === 'car';
          // Capture the car's own target now (from the read above) so Phase 3 restores it, not 80%.
          if (carInfo && !carSyncCarFirst && shouldCaptureCarLimit(carInfo.limit, s.carChargeLimitPhase2 || 50)) {
            state.carOriginalLimit = carInfo.limit;
          }
          if (s.carControlEnabled && tokenData.vehicleId && !carSyncCarFirst) {
            try {
              await wakeVehicle(access, apiBase, tokenData.vehicleId);
              await store.set('pending_vehicle_cmd_' + deviceId, JSON.stringify({ cmd: 'charge_stop', chargeLimit: s.carChargeLimitPhase2 || 50, requestedAt: Date.now() }));
              log(state, 'Vehicle: wake-up sent — charging will stop shortly');
            } catch (e) { log(state, 'Vehicle wake error: ' + e.message); }
          } else if (carSyncCarFirst) {
            log(state, 'Phase 2: car sync priority set to car — skipping charge stop');
          }
        }
      }
    }
    else if (state.phase === 2) {
      const tickRate = await getOctopusRate(store, deviceId);
      if (tickRate > 0) {
        state.stats.rateSum = (state.stats.rateSum || 0) + tickRate;
        state.stats.rateSamples = (state.stats.rateSamples || 0) + 1;
        state.stats.rate = parseFloat((state.stats.rateSum / state.stats.rateSamples).toFixed(2));
      }
      // Stuck detection: if battery has risen by >5% over the last 20 min, something
      // has overridden export mode — re-establish it
      const lastPct = state.stats.phase2LastPct;
      const lastPctTime = state.stats.phase2LastPctTime;
      if (lastPct !== undefined && lastPctTime && (Date.now() - lastPctTime) > 20 * 60 * 1000) {
        if (pct > lastPct + 5) {
          log(state, 'Phase 2: battery rising (' + lastPct + '%→' + pct + '%) — re-establishing export mode');
          await sendPush(store, deviceId, 'Phase 2 override detected', 'Re-establishing export — battery was rising');
          try { await setMode(access, apiBase, siteId, 'autonomous', 0); await setExport(access, apiBase, siteId, true); } catch(e) {}
        }
        state.stats.phase2LastPct = pct;
        state.stats.phase2LastPctTime = Date.now();
      } else if (!lastPctTime) {
        state.stats.phase2LastPct = pct;
        state.stats.phase2LastPctTime = Date.now();
      }
      if (m % 30 < 3) log(state, 'Phase 2 exporting — battery at ' + pct + '%' + (state.stats.rate > 0 ? ' @ ' + state.stats.rate.toFixed(1) + 'p avg' : ''));
      if (m % 10 < 3) {
        // Mid-cycle viability check: if not enough time to finish export AND get ≥60 min recharge, skip to Phase 3
        const endTotalMins2 = endHour * 60 + endMinute;
        const nowTotalMins2 = h * 60 + m;
        const minsLeft = endTotalMins2 >= nowTotalMins2 ? endTotalMins2 - nowTotalMins2 : (24 * 60 - nowTotalMins2 + endTotalMins2);
        const exportMinsNeeded = Math.ceil((pct / 100 * 13.5) / 5.0 * 60);
        if (minsLeft < exportMinsNeeded + 60) {
          log(state, 'Phase 2: not enough time (battery ' + pct + '%, ' + minsLeft + ' min left, need ' + (exportMinsNeeded + 60) + ') — skipping to Phase 3');
          state.phase = 3;
          state.stats.phase3StartPct = pct;
          state.midPhase2CarStopSent = false;
          state.midPhase2CarCheckTime = null;
          await setExport(access, apiBase, siteId, false);
          await setMode(access, apiBase, siteId, 'autonomous', 100);
          await sendPush(store, deviceId, 'Export shortened — recharging', 'Not enough time to fully export · Recharging now');
          // Resume the car to its own target — it was parked at the Phase 2 stop; don't strand it at 50%.
          if (s.carControlEnabled && tokenData.vehicleId) {
            try {
              await wakeVehicle(access, apiBase, tokenData.vehicleId);
              const limit = carResumeLimit(state.carOriginalLimit, s.carChargeLimit);
              await store.set('pending_vehicle_cmd_' + deviceId, JSON.stringify({ cmd: 'charge_resume', chargeLimit: limit, requestedAt: Date.now() }));
              log(state, 'Vehicle: wake-up sent — charging will resume to ' + limit + '%' + (state.carOriginalLimit ? ' (your car\'s own target)' : '') + ' shortly');
            } catch (e) { log(state, 'Vehicle wake error: ' + e.message); }
          }
        }
      }
      if (pct <= 2) {
        log(state, 'Phase 2 complete — battery at ' + pct + '%');
        const startPct = state.stats.phase2StartPct || chargeTargetPct;
        const kwhExported = parseFloat(((startPct - pct) / 100 * 13.5).toFixed(2));
        const avgRate = state.stats.rate || 0;
        const earned = parseFloat((kwhExported * avgRate / 100).toFixed(2));
        state.stats.kwh = kwhExported;
        state.stats.earned = earned;
        log(state, 'Est. £' + earned.toFixed(2) + ' earned (' + kwhExported + ' kWh @ ' + avgRate.toFixed(1) + 'p avg)');
        state.phase = 3;
        state.stats.phase3StartPct = pct;
        state.midPhase2CarStopSent = false;
        state.midPhase2CarCheckTime = null;
        await setExport(access, apiBase, siteId, false);
        await setMode(access, apiBase, siteId, 'autonomous', 100);
        log(state, 'Phase 3: Export off — reserve set to 100%, recharging from grid');
        await sendPush(store, deviceId, 'Export complete — recharging', '~' + kwhExported + ' kWh · Est. £' + earned.toFixed(2) + ' · Battery recharging now');
        if (s.carControlEnabled && tokenData.vehicleId) {
          try {
            await wakeVehicle(access, apiBase, tokenData.vehicleId);
            const limit = carResumeLimit(state.carOriginalLimit, s.carChargeLimit);
            await store.set('pending_vehicle_cmd_' + deviceId, JSON.stringify({ cmd: 'charge_resume', chargeLimit: limit, requestedAt: Date.now() }));
            log(state, 'Vehicle: wake-up sent — charging will resume to ' + limit + '%' + (state.carOriginalLimit ? ' (your car\'s own target)' : '') + ' shortly');
          } catch (e) { log(state, 'Vehicle wake error: ' + e.message); }
        }
      }
    }
    else if (state.phase === 3) {
      const _nowM3 = h * 60 + m, _endM3 = endHour * 60 + endMinute, _startM3 = startHour * 60 + startMinute;
      const phase3PastEnd = _startM3 > _endM3 ? (_nowM3 >= _endM3 && _nowM3 < _startM3) : (_nowM3 >= _endM3);
      if (phase3PastEnd) {
        if (state.stats.offPeakRate && (state.stats.kwh || 0) > 0) {
          state.stats.importCost = parseFloat((state.stats.kwh * state.stats.offPeakRate / 100).toFixed(2));
          state.stats.profit = parseFloat((state.stats.earned - state.stats.importCost).toFixed(2));
        }
        log(state, 'Phase 3 ended at ' + fmt2(endHour) + ':' + fmt2(endMinute) + ' — battery at ' + pct + '% — normal mode restored');
        await sendPush(store, deviceId, 'Overnight cycle ended', 'End time reached · Battery at ' + pct + '% · Normal mode restored');
        state.phase = 0;
        await setExport(access, apiBase, siteId, false);
        await setMode(access, apiBase, siteId, 'self_consumption', 0);
      } else {
        if (m % 30 < 3) log(state, 'Phase 3 recharging — battery at ' + pct + '%');
        if (pct >= 98) {
          log(state, 'Phase 3 complete — battery at ' + pct + '%');
          state.phase = 4;
          log(state, 'Phase 4: Fully charged — standby until ' + fmt2(endHour) + ':' + fmt2(endMinute));
          await sendPush(store, deviceId, 'Battery fully recharged', 'At ' + pct + '% · Standby until ' + fmt2(endHour) + ':' + fmt2(endMinute));
        }
      }
    }
    else if (state.phase === 4 && (() => { const _n = h*60+m, _e = endHour*60+endMinute, _s = startHour*60+startMinute; return _s > _e ? (_n >= _e && _n < _s) : (_n >= _e); })()) {
      if (state.stats.offPeakRate && (state.stats.kwh || 0) > 0) {
        state.stats.importCost = parseFloat((state.stats.kwh * state.stats.offPeakRate / 100).toFixed(2));
        state.stats.profit = parseFloat((state.stats.earned - state.stats.importCost).toFixed(2));
      }
      state.phase = 0;
      await setExport(access, apiBase, siteId, false);
      await setMode(access, apiBase, siteId, 'self_consumption', 0);
      log(state, '=== Cycle complete — self-powered mode restored, 0% reserve ===');
      await sendPush(store, deviceId, 'Overnight cycle complete', 'Normal operation restored · Check Night tab for earnings');
    }
    else if (state.phase === 4) {
      if (m % 30 < 3) log(state, 'Phase 4: standby — battery at ' + pct + '%, waiting until ' + fmt2(endHour) + ':' + fmt2(endMinute));
    }
    else if (state.phase > 0 && h >= endHour + 1) {
      log(state, 'Safety fallback at ' + fmt2(h) + ':' + fmt2(m) + ' — restoring normal mode');
      await sendPush(store, deviceId, 'Safety override triggered', 'Normal mode restored at ' + fmt2(h) + ':' + fmt2(m) + ' — check Night tab');
      state.phase = 0;
      await setExport(access, apiBase, siteId, false);
      await setMode(access, apiBase, siteId, 'self_consumption', 0);
    }
  } catch (e) {
    log(state, 'Error in phase ' + state.phase + ': ' + e.message);
  }

  // If Day mode was disabled while charging or exporting, restore normal mode
  if (needsDayCleanup(state)) {
    try {
      await setExport(access, apiBase, siteId, false);
      await setMode(access, apiBase, siteId, 'self_consumption', 0);
      log(state, 'Day: mode disabled — ' + (state.dayCharging ? 'charge' : 'export') + ' stopped, normal mode restored');
      await sendPush(store, deviceId, 'Day mode disabled', 'Powerwall returned to normal mode');
    } catch(e) {}
    state.dayCharging = false;
    state.dayExporting = false;
  }

  if ((state.dayEnabled || state.holidayEnabled) && state.phase === 0) {
    // Migrate legacy holidayEnabled to dayEnabled
    if (state.holidayEnabled && !state.dayEnabled) { state.dayEnabled = true; state.holidayEnabled = false; }
    try { await runDayMode(state, store, tokenData, currentPct, h, m, deviceId, currentLoadKw); }
    catch (e) { log(state, 'Day error: ' + e.message); }
  }

  // Skip car sync during Phase 1 — battery is already charging from grid and the car
  // drawing power simultaneously can exceed the grid import limit, causing the Powerwall
  // to discharge its own battery to supply the car load, creating an oscillation
  if (carSyncEnabled && state.phase !== 1) {
    try { await runCarSync(state, store, tokenData, carSyncSettings, deviceId, chargeTargetPct, s); }
    catch (e) { log(state, 'Car sync error: ' + e.message); }
  }

  await store.set('state_' + deviceId, JSON.stringify(state));
}

// Append a throttled red warning to each conflicted device's activity log when ≥2 ACTIVE records
// are driving the same Powerwall. Throttled per device (6h) so it is a tripwire, not spam.
async function warnSiteConflicts(store, summaries, conflicts, nowMs) {
  const DUP_WARN_MS = 6 * 60 * 60 * 1000;
  const flagged = new Set();
  for (const c of conflicts) for (const id of c.deviceIds) flagged.add(id);
  for (const s of summaries) {
    if (!flagged.has(s.id)) continue;
    if (s.st.lastDupWarn && (nowMs - s.st.lastDupWarn) < DUP_WARN_MS) continue;
    s.st.log = s.st.log || [];
    const when = new Date().toLocaleString('en-GB', { timeZone: 'Europe/London', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
    s.st.log.unshift('[' + when + '] ⚠️ Multiple app installs are controlling this Powerwall — open Settings › Connected devices and remove any you do not recognise');
    s.st.log = s.st.log.slice(0, 50);
    s.st.lastDupWarn = nowMs;
    try { await store.set('state_' + s.id, JSON.stringify(s.st)); } catch(_) {}
  }
}

exports.handler = async () => {
  const { getStore } = require('@netlify/blobs');
  const store = getStore({ name: 'arb', siteID: process.env.SITE_ID, token: process.env.NETLIFY_API_TOKEN });
  try {
    const result = await store.list({ prefix: 'device_' });
    const blobs = result.blobs || [];
    const nowMs = Date.now();
    // Load a lightweight summary per device: state (for the staleness guard) and token (energy site
    // id, for the duplicate-site tripwire). These are Netlify blob reads only — no billed Tesla calls.
    const summaries = await Promise.all(blobs.map(async blob => {
      const id = blob.key.replace('device_', '');
      const st = JSON.parse(await store.get('state_' + id) || '{}');
      const tok = JSON.parse(await store.get('token_' + id) || 'null');
      return { id, st, active: isDeviceActive(st, nowMs), energySiteId: (tok && tok.energySiteId) || null };
    }));
    // Tripwire: two live records on one Powerwall is the orphaned-device symptom — make it loud.
    const conflicts = detectDuplicateSites(summaries.filter(s => s.active).map(s => ({ deviceId: s.id, energySiteId: s.energySiteId })));
    if (conflicts.length) { try { await warnSiteConflicts(store, summaries, conflicts, nowMs); } catch(_) {} }
    // Only process ACTIVE records — orphaned ones are skipped, so they stop driving the Powerwall
    // and stop making their billed Tesla live_status calls.
    await Promise.all(summaries.map(s => s.active ? processUser(store, s.id).catch(() => {}) : null));
  } catch (e) {}
  return { statusCode: 200, body: 'OK' };
};

// Test utilities — only active when TEST_MODE=1 (no production impact)
if (process.env.TEST_MODE === '1') {
  module.exports._test = {
    findBestConsecutiveWindow,

    // Real production functions exposed directly so tests can't drift from behaviour.
    planSellSlots,
    deriveDayStopTime,
    computeReserveFloorPct,
    shouldFetchLive,
    needsDayCleanup,
    isDeviceActive,
    detectDuplicateSites,
    deviceMayControlPowerwall,
    carResumeLimit,
    carStopRestoreMode,
    estimateDayRevenue,
    shouldCaptureCarLimit,
    shouldSkipExportForLowCar,
    DEVICE_STALE_MS,
    EXPORT_KWH_PER_SLOT,
    FLOOR_HEADROOM,
    parseAgreementsForTariffs,

    // Night cycle window trigger logic
    isNightWindowActive: function(nowMins, startHour, startMinute, endHour, endMinute) {
      const startMins = startHour * 60 + startMinute;
      const endMins = endHour * 60 + endMinute;
      return startMins > endMins
        ? (nowMins >= startMins || nowMins < endMins)
        : (nowMins >= startMins && nowMins < endMins);
    },

    // Phase 3/4 end detection (mirrors midnight-spanning logic in processUser)
    isPhase3PastEnd: function(nowMins, endHour, endMinute, startHour, startMinute) {
      const endMins = endHour * 60 + endMinute;
      const startMins = startHour * 60 + startMinute;
      return startMins > endMins ? (nowMins >= endMins && nowMins < startMins) : (nowMins >= endMins);
    },

    // Day charge-stop mode selection (mirrors the charge-stop block in runDayMode).
    // When charging finishes EARLY (target reached before the export slot), the Powerwall
    // must be held in a non-exporting mode so Tesla's autonomous/TOU logic cannot self-export
    // before our intended slot. Returns { mode, reserve }.
    dayChargeStopMode: function(inExportSlot) {
      return inExportSlot
        ? { mode: 'autonomous', reserve: 0 }
        : { mode: 'self_consumption', reserve: 100 };
    },

    // Just-in-time charge trigger (mirrors the shouldCharge condition in runDayMode).
    // The dayChargeHold latch prevents re-charging once the target was reached before the
    // slot — without it the battery flaps charge→100%→99%→charge every few minutes.
    dayShouldCharge: function({ dayNeedsCharge, dayChargeHold, nextIsArb, minuteOfDay,
                                chargeStartMins, firstFutureExportMins, pctInt, chargeTargetPct, inExportSlot }) {
      return !!(dayNeedsCharge &&
        !dayChargeHold &&
        nextIsArb &&
        minuteOfDay >= chargeStartMins &&
        minuteOfDay < firstFutureExportMins &&
        pctInt < (chargeTargetPct || 100) &&
        !inExportSlot);
    }
  };
}
