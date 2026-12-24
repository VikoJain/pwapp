'use strict';
// ─────────────────────────────────────────────────────────────────────────────
// test-arb.js  —  run with:  node test-arb.js
//
// Tests every critical feature before deployment. Covers:
//   1. findBestConsecutiveWindow  — arb slot selection
//   2. Sell slot selection         — greedy simulation, floor, consumption
//   3. Night cycle window          — midnight-spanning trigger
//   4. Phase 3/4 end detection     — midnight-spanning maths
//   5. arb-api.js handlers         — input validation, blob merging
//   6. tesla-proxy.js              — hostname allowlist security
// ─────────────────────────────────────────────────────────────────────────────

// ── Test runner ───────────────────────────────────────────────────────────────
let passed = 0, failed = 0;
const queue = [];

function test(name, fn) {
  queue.push({ name, fn });
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg || 'Assertion failed');
}

function assertEqual(a, b, msg) {
  if (a !== b) throw new Error(msg || `Expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
}

async function runAll() {
  for (const { name, fn } of queue) {
    try {
      await fn();
      console.log(`  ✓ ${name}`);
      passed++;
    } catch(e) {
      console.log(`  ✗ ${name}`);
      console.log(`    ${e.message}`);
      failed++;
    }
  }
}

// ── Load arb-tick.js test exports ─────────────────────────────────────────────
process.env.TEST_MODE = '1';
const { findBestConsecutiveWindow, planSellSlots, isNightWindowActive, isPhase3PastEnd, dayChargeStopMode, dayShouldCharge,
        deriveDayStopTime, computeReserveFloorPct, shouldFetchLive, needsDayCleanup, EXPORT_KWH_PER_SLOT, FLOOR_HEADROOM, parseAgreementsForTariffs,
        isDeviceActive, detectDuplicateSites, deviceMayControlPowerwall, DEVICE_STALE_MS,
        carResumeLimit, shouldCaptureCarLimit, shouldSkipExportForLowCar, estimateDayRevenue, carStopRestoreMode }
  = require('./netlify/functions/arb-tick')._test;

// ── Mock @netlify/blobs for arb-api.js ────────────────────────────────────────
const Module = require('module');
const BLOBS_MOCK_ID = '__netlify_blobs_mock__';
let mockStoreData = {};
const mockStore = {
  get:    async k      => mockStoreData[k] || null,
  set:    async (k, v) => { mockStoreData[k] = v; },
  delete: async k      => { delete mockStoreData[k]; },
  list:   async (opts) => {
    const prefix = (opts && opts.prefix) || '';
    return { blobs: Object.keys(mockStoreData).filter(k => k.startsWith(prefix)).map(key => ({ key })) };
  }
};
const origResolve = Module._resolveFilename;
Module._resolveFilename = function(req, ...args) {
  if (req === '@netlify/blobs') return BLOBS_MOCK_ID;
  return origResolve.call(this, req, ...args);
};
require.cache[BLOBS_MOCK_ID] = {
  id: BLOBS_MOCK_ID, filename: BLOBS_MOCK_ID, loaded: true,
  exports: { getStore: () => mockStore }
};
process.env.SITE_ID            = 'test-site';
process.env.NETLIFY_API_TOKEN  = 'test-token';
process.env.VAPID_PUBLIC_KEY   = 'test-vapid-key';
const arbApi = require('./netlify/functions/arb-api');

// ── Mock https.request so tesla-proxy tests don't make real connections ───────
const https = require('https');
const originalHttpsRequest = https.request;
let mockHttpsResponse = { statusCode: 200, body: '{"response":{}}' };
https.request = function(options, callback) {
  const res = {
    statusCode: mockHttpsResponse.statusCode,
    on: (evt, cb) => {
      if (evt === 'data') cb(mockHttpsResponse.body);
      if (evt === 'end')  cb();
      return res;
    }
  };
  if (callback) callback(res);
  return { on: () => {}, write: () => {}, end: () => {} };
};
const teslaProxy = require('./netlify/functions/tesla-proxy');

// ── Helpers ───────────────────────────────────────────────────────────────────
function resetStore(initial = {}) { mockStoreData = { ...initial }; }

async function apiPost(body) {
  return arbApi.handler({
    httpMethod: 'POST',
    queryStringParameters: {},
    body: JSON.stringify(body)
  });
}

async function apiGet(params) {
  return arbApi.handler({
    httpMethod: 'GET',
    queryStringParameters: params || {},
    body: null
  });
}

async function proxyCall(body) {
  return teslaProxy.handler({
    httpMethod: 'POST',
    body: JSON.stringify(body)
  });
}

// Rate slot with London minutes-of-day (timezone-independent for testing)
function slot(londonHour, londonMin, value) {
  return { value, timeMin: londonHour * 60 + londonMin };
}

// Consecutive UTC slots for findBestConsecutiveWindow (uses validFrom)
function makeSlots(startUTCHour, count, value) {
  return Array.from({ length: count }, (_, i) => ({
    value,
    validFrom: new Date(Date.UTC(2026, 7, 4, startUTCHour, i * 30)).toISOString()
  }));
}

const DEV = 'device_test001';

// ═════════════════════════════════════════════════════════════════════════════
console.log('\n── 1. findBestConsecutiveWindow ────────────────────────────────────────────');

test('returns empty for empty input', () => {
  assertEqual(findBestConsecutiveWindow([], 5).length, 0);
});

test('returns empty when maxSlots is 0', () => {
  assertEqual(findBestConsecutiveWindow(makeSlots(4, 3, 20), 0).length, 0);
});

test('picks a single available slot', () => {
  const win = findBestConsecutiveWindow(makeSlots(4, 1, 20), 3);
  assertEqual(win.length, 1);
  assertEqual(win[0].value, 20);
});

test('respects maxSlots limit', () => {
  // 6 consecutive slots, limit to 3
  assertEqual(findBestConsecutiveWindow(makeSlots(4, 6, 20), 3).length, 3);
});

test('slides to pick highest-revenue sub-window within a block', () => {
  // Rates: 10 10 20 20 10 10 — best 2-slot window is the two 20p slots
  const slots = [10, 10, 20, 20, 10, 10].map((v, i) => ({
    value: v,
    validFrom: new Date(Date.UTC(2026, 7, 4, 4, i * 30)).toISOString()
  }));
  const win = findBestConsecutiveWindow(slots, 2);
  assertEqual(win.length, 2);
  assert(win[0].value === 20 && win[1].value === 20, 'should pick the two 20p slots');
});

test('picks best block across non-adjacent blocks', () => {
  // Block A: 3 slots at 15p (04:00 UTC) — revenue 3 × 15 × 2.5 × 0.9 = 101.25
  // Block B: 2 slots at 22p (17:00 UTC) — revenue 2 × 22 × 2.5 × 0.9 = 99
  const slots = [...makeSlots(4, 3, 15), ...makeSlots(17, 2, 22)];
  const win = findBestConsecutiveWindow(slots, 3);
  assert(win.every(s => s.value === 15), 'block A has higher total revenue so should be picked');
});

// ═════════════════════════════════════════════════════════════════════════════
console.log('\n── 2. Sell slot selection ────────────────────────────────────────────────────');

test('picks evening high-rate slots over morning low-rate slots [REGRESSION: 4 Aug bug]', () => {
  // Morning 05:30-14:00 all at 12p, evening 16:00-19:00 at 19-21p
  const morning = Array.from({ length: 18 }, (_, i) => slot(5, 30 + i * 30, 12));
  const evening = [slot(16, 0, 19.1), slot(17, 0, 19.6), slot(17, 30, 20.1), slot(18, 0, 20.9), slot(18, 30, 21.6)];
  const result = planSellSlots({
    rates: [...morning, ...evening],
    pctForPlan: 100, planFloorPct: 30,
    minuteOfDay: 330, cRateForSell: 0.3
  });
  assert(result.length > 0, 'should select at least one slot');
  assert(result.every(s => s.timeMin >= 960), 'should pick afternoon/evening only, not 12p morning slots');
  assert(result.every(s => s.value >= 19), 'all picked slots should be high rate');
});

test('high house consumption leaves no surplus (never dumps in the cheap morning)', () => {
  const morning = [slot(6, 0, 12), slot(6, 30, 11), slot(7, 0, 12)];
  const evening = [slot(18, 0, 20.9), slot(18, 30, 21.6)];
  const rates = [...morning, ...evening];
  // Away mode: the adaptive floor reserves whatever the house needs to coast to the 23:30 off-peak
  // start. Under heavy load that is the whole battery, so there is genuinely no surplus at any slot —
  // it sells nothing, and crucially NOT the cheap morning slots.
  const offPeakStartMins = 23 * 60 + 30;
  const heavy = planSellSlots({ rates, pctForPlan: 100, planFloorPct: 30, minuteOfDay: 330, cRateForSell: 0.8, offPeakStartMins });
  // Normal drain (0.3): a real surplus survives to the evening → sold at the top evening slots.
  const normal = planSellSlots({ rates, pctForPlan: 100, planFloorPct: 30, minuteOfDay: 330, cRateForSell: 0.3, offPeakStartMins });
  assertEqual(heavy.length, 0, 'no surplus under heavy load — sells nothing, never the morning');
  assert(normal.length > 0 && normal.every(s => s.timeMin >= 1080), 'normal load: sells the evening surplus');
});

test('respects 30% manual floor — stops selecting when battery would breach it', () => {
  // Battery 50%, floor 30% = 20% headroom. Tests the floor mechanic at fine (2.5 kWh) granularity,
  // so exportKwhPerSlot is pinned to 2.5 regardless of the production ~10kW default.
  // Slot 1 at 05:30: 50% → 31.5% — passes. Slot 2 at 06:00: 31.5% → 13% — below floor, fails.
  const rates = [slot(5, 30, 20), slot(6, 0, 20), slot(6, 30, 20)];
  const result = planSellSlots({ rates, pctForPlan: 50, planFloorPct: 30, minuteOfDay: 330, cRateForSell: 0.3, exportKwhPerSlot: 2.5 });
  assertEqual(result.length, 1, 'only 1 slot fits with 20% headroom above floor');
});

test('returns empty when battery is already at the floor', () => {
  const result = planSellSlots({
    rates: [slot(10, 0, 20)],
    pctForPlan: 30, planFloorPct: 30,
    minuteOfDay: 330, cRateForSell: 0.3
  });
  assertEqual(result.length, 0, 'no slots when battery at floor already');
});

test('combines non-consecutive slots across the day when battery allows', () => {
  // With 10% floor and full battery there is room for both morning and evening.
  // Pinned to 2.5 kWh/slot to test the non-consecutive combining mechanic at fine granularity.
  const result = planSellSlots({
    rates: [slot(7, 0, 15), slot(18, 0, 15)],
    pctForPlan: 100, planFloorPct: 10,
    minuteOfDay: 330, cRateForSell: 0.3, exportKwhPerSlot: 2.5
  });
  assertEqual(result.length, 2, 'should pick both non-consecutive slots');
});

test('very high house consumption prevents reaching evening slots', () => {
  // 1.0 kWh/hr means ~13 hrs × 7.4% = ~96% gone by 18:00 — no battery left
  const result = planSellSlots({
    rates: [slot(18, 0, 20), slot(18, 30, 21)],
    pctForPlan: 100, planFloorPct: 30,
    minuteOfDay: 330, cRateForSell: 1.0
  });
  assertEqual(result.length, 0, 'high consumption drains battery before evening');
});

test('returns empty with no rates', () => {
  const result = planSellSlots({ rates: [], pctForPlan: 100, planFloorPct: 30, minuteOfDay: 330 });
  assertEqual(result.length, 0);
});

test('results are always sorted chronologically', () => {
  const rates = [slot(18, 0, 20), slot(7, 0, 18), slot(14, 0, 15), slot(18, 30, 21)];
  const result = planSellSlots({ rates, pctForPlan: 100, planFloorPct: 10, minuteOfDay: 330, cRateForSell: 0.3 });
  for (let i = 1; i < result.length; i++) {
    assert(result[i].timeMin > result[i - 1].timeMin, 'result must be in time order');
  }
});

test('on a flat/tied-price day it sells the LATER slots, not the early-morning drain', () => {
  // Every slot the same price. Selling later is strictly better for At-home (the house runs off the
  // battery through the day first), so the plan must not dump in the morning.
  const rates = Array.from({ length: 20 }, (_, i) => slot(6 + Math.floor(i / 2), (i % 2) * 30, 15));
  const result = planSellSlots({ rates, pctForPlan: 100, planFloorPct: 30, minuteOfDay: 330, cRateForSell: 0.3, isManualFloor: true });
  assert(result.length >= 1, 'still sells the excess');
  assert(result.every(s => s.timeMin >= 12 * 60), 'sells afternoon/evening, never the 06:00 slots: ' + result.map(s => s.timeMin));
});

// ═════════════════════════════════════════════════════════════════════════════
console.log('\n── 2b. Reserve floor targets tariff off-peak start [REGRESSION: 17 Aug drain] ─');

test('day stop time derives from tariff offPeakStart', () => {
  const r = deriveDayStopTime({ offPeakStart: '23:30' }, { stopHour: 23, stopMinute: 0 });
  assertEqual(r.stopHour, 23, 'stop hour from tariff');
  assertEqual(r.stopMinute, 30, 'stop minute from tariff — not the legacy 23:00');
});

test('day stop time falls back to legacy manual setting when tariff has no offPeakStart', () => {
  const r = deriveDayStopTime({}, { stopHour: 22, stopMinute: 0 });
  assertEqual(r.stopHour, 22);
  assertEqual(r.stopMinute, 0);
});

test('day stop time falls back to 23:00 when nothing is set', () => {
  const r = deriveDayStopTime({}, {});
  assertEqual(r.stopHour, 23);
  assertEqual(r.stopMinute, 0);
});

test('reserve floor reserves enough to reach off-peak start with headroom [REGRESSION: 17 Aug]', () => {
  // 17 Aug: exports ended ~19:00, real load ~0.48 kWh/hr, off-peak start 23:30.
  // Old code targeted 23:00 with no headroom → floor ~9% → battery died at 21:50.
  // Need: (23:30-19:00)=4.5h × 0.48 × 1.25 ÷ 13.5 ≈ 20%.
  const floor = computeReserveFloorPct({
    minuteOfDay: 19 * 60, stopMinuteOfDay: 23 * 60 + 30, measuredRate: 0.48,
    isManualFloor: false
  });
  assert(floor >= 18, 'floor should reserve ~20% to survive to 23:30, not the old ~9%: got ' + floor);
});

test('reserve floor shrinks toward off-peak start as time passes', () => {
  const early = computeReserveFloorPct({ minuteOfDay: 19 * 60, stopMinuteOfDay: 23 * 60 + 30, measuredRate: 0.4, isManualFloor: false });
  const late  = computeReserveFloorPct({ minuteOfDay: 22 * 60, stopMinuteOfDay: 23 * 60 + 30, measuredRate: 0.4, isManualFloor: false });
  assert(late < early, 'less time to off-peak start means a lower floor');
});

test('reserve floor honours manual floor unchanged', () => {
  const floor = computeReserveFloorPct({ minuteOfDay: 19 * 60, stopMinuteOfDay: 23 * 60 + 30, measuredRate: 0.48, isManualFloor: true, manualFloorPct: 30 });
  assertEqual(floor, 30, 'manual mode uses the user floor verbatim');
});

test('sell plan stops exporting early enough to survive to off-peak start [REGRESSION: 17 Aug]', () => {
  // Full battery, high evening rates every slot 17:30-21:00, load 0.48, off-peak start 23:30.
  // The plan must NOT sell so many slots that the post-export battery can't cover 19:00→23:30.
  const rates = [slot(17,30,25), slot(18,0,25), slot(18,30,25), slot(19,0,24), slot(19,30,24), slot(20,0,23), slot(20,30,23)];
  const result = planSellSlots({
    rates, pctForPlan: 100, planFloorPct: 10, minuteOfDay: 17 * 60,
    cRateForSell: 0.48, offPeakStartMins: 23 * 60 + 30, isManualFloor: false
  });
  // Simulate the plan forward using each slot's ACTUAL (partial) export and confirm the battery
  // reaches off-peak start above zero — the planner sizes the last slot to respect the reserve.
  let batt = 100, prev = 17 * 60;
  for (const s of result) {
    batt -= (s.timeMin - prev) / 60 * 0.48 / 13.5 * 100;
    batt -= (s.exportKwh / 13.5) * 100;
    prev = s.timeMin + 30;
  }
  batt -= ((23 * 60 + 30) - prev) / 60 * 0.48 / 13.5 * 100; // house drain from last slot to off-peak
  assert(batt > 0, 'battery must survive to off-peak start (23:30), got ' + batt.toFixed(1) + '%');
});

// ═════════════════════════════════════════════════════════════════════════════
console.log('\n── 2c. ~10kW export power concentrates on best slots [REGRESSION: 18 Aug] ─────');

// 18 Aug: app exported from 17:30 and emptied the battery by 18:06 (Powerwall discharges at
// ~10kW, not the 5kW assumed), so it missed the 24.3p peak at 18:30. With the real export power
// the greedy books far fewer slots and, because it picks highest-rate first, lands on the peak.
test('at ~10kW the sell plan skips 17:30 and lands on the 18:30 peak [REGRESSION: 18 Aug]', () => {
  // The three profitable evening slots from that day, plus some lower daytime rates.
  const rates = [
    slot(12, 0, 14), slot(12, 30, 14.5), slot(16, 0, 20),
    slot(17, 30, 23.2), slot(18, 0, 23.9), slot(18, 30, 24.3)
  ];
  const result = planSellSlots({
    rates, pctForPlan: 90, planFloorPct: 10, minuteOfDay: 330,
    cRateForSell: 0.25, offPeakStartMins: 23 * 60 + 30, isManualFloor: false,
    windowStartMins: 330
  });
  assert(result.length >= 1, 'should still export something');
  assert(result.some(s => s.timeMin === 18 * 60 + 30), 'must include the 24.3p peak slot (18:30)');
  assert(!result.some(s => s.timeMin === 17 * 60 + 30), 'must NOT include the 17:30 slot that drained before the peak');
  assert(result.every(s => s.value >= 23.9), 'every picked slot is one of the top-priced evening slots');
});

test('~10kW moves ~5kWh/slot, so a big surplus books only the top few slots (last partial)', () => {
  // Full battery, 10% floor ≈ 12 kWh usable. At ≤5 kWh/slot that is up to 3 slots (the last partial),
  // and always the highest-priced ones — never the cheaper 21/22p slots.
  const rates = [slot(17, 30, 22), slot(18, 0, 23), slot(18, 30, 24), slot(19, 0, 25), slot(19, 30, 21)];
  const result = planSellSlots({
    rates, pctForPlan: 100, planFloorPct: 10, minuteOfDay: 330,
    cRateForSell: 0.15, offPeakStartMins: 23 * 60 + 30, isManualFloor: false, windowStartMins: 330
  });
  assert(result.length <= 3, 'concentrates on the top few slots, got ' + result.length);
  assert(result.every(s => s.value >= 23), 'only the highest-priced slots, got ' + result.map(s => s.value));
});

test('house drain is counted from window open, not from a just-after-midnight build time', () => {
  // Strategy built at 00:01 (minuteOfDay=1) for an 18:00 slot. Without windowStartMins the sim would
  // subtract ~18h of house drain (phantom — the overnight cycle holds the battery full until 05:30)
  // and wrongly reject the slot. With windowStartMins=330 only ~12.5h of real drain is counted.
  const rates = [slot(18, 0, 24)];
  const withoutWindow = planSellSlots({
    rates, pctForPlan: 100, planFloorPct: 10, minuteOfDay: 1, cRateForSell: 0.6, exportKwhPerSlot: 2.5
  });
  const withWindow = planSellSlots({
    rates, pctForPlan: 100, planFloorPct: 10, minuteOfDay: 1, cRateForSell: 0.6, exportKwhPerSlot: 2.5,
    windowStartMins: 330
  });
  // Counting ~18h of phantom drain (from midnight) leaves far less to export than the real ~12.5h
  // from window-open, so the with-window plan exports meaningfully more of the same slot.
  assert(withWindow[0].exportKwh > withoutWindow[0].exportKwh + 0.5,
    'window-open drain start leaves more to export: ' + withoutWindow[0].exportKwh + ' vs ' + withWindow[0].exportKwh);
});

// ═════════════════════════════════════════════════════════════════════════════
console.log('\n── 2d. At-home: sell excess down to the manual floor, at the best price [21 Aug] ─');

// 21 Aug: At-home mode sold at 06:30 @16.5p (the earliest slot) instead of the evening peak. The
// planner insisted a full 5kWh fit above the floor before booking a slot, so a ~2-3kWh surplus
// failed everywhere and it fell back to the cheap morning. The fix books the single highest-priced
// slot and exports the partial excess straight down to the user's manual floor.
test('at-home sells the evening peak, not the cheap morning, as a partial export [REGRESSION: 21 Aug]', () => {
  const morning = [slot(6, 0, 15.5), slot(6, 30, 16.5), slot(7, 0, 16.0)];
  const evening = [slot(18, 0, 22.8), slot(18, 30, 23.3), slot(19, 0, 22.5)];
  const result = planSellSlots({
    rates: [...morning, ...evening],
    pctForPlan: 100, planFloorPct: 30, minuteOfDay: 330,
    cRateForSell: 0.55, isManualFloor: true, offPeakStartMins: 23 * 60 + 30, windowStartMins: 330
  });
  assert(result.length >= 1, 'should sell the genuine evening excess');
  assert(!result.some(s => s.timeMin < 12 * 60), 'never the cheap morning slots');
  assert(result.some(s => s.timeMin === 18 * 60 + 30), 'includes the 23.3p peak');
  // ~0.55kWh/hr from 05:30→18:30 drains ~53% (100→47%); exporting down to the 30% floor ≈ 2.3kWh.
  const peak = result.find(s => s.timeMin === 18 * 60 + 30);
  assert(peak.exportKwh > 1 && peak.exportKwh < 4, 'partial export ~2-3kWh, got ' + peak.exportKwh);
});

// ═════════════════════════════════════════════════════════════════════════════
console.log('\n── 2e. Dearest slot drained past → sell the best EARLIER slot, never bail [27 Aug] ─');

// 27 Aug: the single dearest export slot fell late in the day, by which time the house had drained
// the battery to the floor, so the old planner anchored on that one slot, found no surplus and
// booked NOTHING for the whole day — never exporting. The fix anchors on the dearest slot that still
// has genuine surplus, so it falls back to the best earlier slot instead of exporting nothing.
test('sells the best earlier slot when the single dearest slot is drained past [REGRESSION: 27 Aug]', () => {
  // At-home, manual 30% floor. Midday 13:00 @28p still has surplus above the floor; the dearest
  // 21:30 @32p spike lands after the house has drained the battery below the floor. The old planner
  // anchored on the dearest slot only, found no surplus there and booked nothing all day.
  const rates = [slot(13, 0, 28), slot(18, 0, 26), slot(21, 30, 32)];
  const result = planSellSlots({
    rates, pctForPlan: 100, planFloorPct: 30, minuteOfDay: 330,
    cRateForSell: 0.9, isManualFloor: true, windowStartMins: 330, minSellRate: 6
  });
  assert(result.length >= 1, 'must NOT bail to zero just because the dearest slot is late/drained');
  assert(result.some(s => s.timeMin === 13 * 60), 'sells the earlier 28p slot that genuinely has surplus');
  assert(!result.some(s => s.timeMin === 21 * 60 + 30), 'skips the 32p spike the battery cannot reach');
});

test('sells overnight-charged excess above the recharge cost even if below the day import rate [REGRESSION: 28 Aug]', () => {
  // No solar: the battery is filled overnight at ~3.5p. Today's best export (22.6p) is BELOW the 27.4p
  // daytime import rate but far above the recharge cost, so it must still sell. The old guard wrongly
  // compared against the day import rate and booked nothing all day.
  const rates = [slot(16, 0, 19.3), slot(17, 0, 21.3), slot(18, 30, 22.6)];
  const result = planSellSlots({
    rates, pctForPlan: 100, planFloorPct: 30, minuteOfDay: 330,
    cRateForSell: 0.43, isManualFloor: true, windowStartMins: 330, minSellRate: 6.1
  });
  assert(result.length >= 1, 'must sell the excess even though every slot is below the day import rate');
  assert(result.some(s => s.timeMin === 18 * 60 + 30), 'sells at the 22.6p peak');
});

// ═════════════════════════════════════════════════════════════════════════════
console.log('\n── 2f. Self-consumption guard — do not sell below the import rate when the house will use it [9 Sep] ─');

// 9 Sep: at-home, ~54% battery, 30% floor, ~0.31 kWh/hr load. Best export was 24.5p but the daytime
// IMPORT rate was 27.4p, and the house was projected to drain the whole surplus to the floor before
// the evening peak. So every exported kWh would just be re-imported at 27.4p — worth LESS than simply
// letting the house use it. The planner used to fall back to the cheap morning slot (17.4p) and sell.
// The guard now compares against the import rate (÷ export haircut) whenever there is no genuine
// leftover excess, so it sells nothing and keeps the battery for the house.
test('at-home does NOT sell when export is below the import rate and the house will consume the surplus [REGRESSION: 9 Sep]', () => {
  const rates = [slot(7, 30, 17.4), slot(16, 30, 19.2), slot(17, 0, 21.2), slot(17, 30, 23.3), slot(18, 0, 23.9), slot(18, 30, 24.5)];
  const result = planSellSlots({
    rates, pctForPlan: 54, planFloorPct: 30, minuteOfDay: 447,
    cRateForSell: 0.31, isManualFloor: true, windowStartMins: 330,
    offPeakStartMins: 23 * 60 + 30, minSellRate: 6.1, importRate: 27.4
  });
  assertEqual(result.length, 0, 'sells nothing — self-use (avoiding a 27.4p import) beats every export slot');
});

// The guard is a rate floor, not a blanket "never sell": a slot that DOES clear the import rate still
// sells even when the house will consume the rest of the surplus.
test('at-home still sells a slot that clears the import rate [9 Sep]', () => {
  const rates = [slot(7, 30, 17.4), slot(14, 0, 33), slot(18, 30, 24.5)];
  const result = planSellSlots({
    rates, pctForPlan: 54, planFloorPct: 30, minuteOfDay: 447,
    cRateForSell: 0.31, isManualFloor: true, windowStartMins: 330,
    offPeakStartMins: 23 * 60 + 30, minSellRate: 6.1, importRate: 27.4
  });
  assert(result.length === 1 && result[0].timeMin === 14 * 60, 'sells only the 33p slot, which clears the 27.4p import rate');
});

// The guard must NOT fire when there is genuine leftover excess — a full battery with modest load ends
// the day above its floor, so that excess is refilled overnight at off-peak and still sells (below the
// import rate is fine). This protects the 28 Aug behaviour once the import rate is wired through.
test('at-home still sells genuine leftover excess even when below the import rate [9 Sep]', () => {
  const rates = [slot(16, 0, 19.3), slot(17, 0, 21.3), slot(18, 30, 22.6)];
  const result = planSellSlots({
    rates, pctForPlan: 100, planFloorPct: 30, minuteOfDay: 330,
    cRateForSell: 0.43, isManualFloor: true, windowStartMins: 330,
    offPeakStartMins: 23 * 60 + 30, minSellRate: 6.1, importRate: 27.4
  });
  assert(result.length >= 1, 'full battery ends the day above its floor — leftover excess still sells');
  assert(result.some(s => s.timeMin === 18 * 60 + 30), 'sells the 22.6p peak despite the 27.4p import rate');
});

// Away/adaptive homes barely draw during the day, so the import-rate guard never applies there — the
// recharge-cost floor governs and the surplus sells at the best rate regardless of the import rate.
test('away/adaptive is unaffected by the import-rate guard [9 Sep]', () => {
  const rates = [slot(18, 0, 20.9), slot(18, 30, 21.6)];
  const result = planSellSlots({
    rates, pctForPlan: 100, planFloorPct: 30, minuteOfDay: 330,
    cRateForSell: 0.3, isManualFloor: false, windowStartMins: 330,
    offPeakStartMins: 23 * 60 + 30, minSellRate: 6.1, importRate: 27.4
  });
  assert(result.length >= 1, 'away mode sells the evening surplus even though export is below the import rate');
});

test('never sells below the overnight recharge cost — a too-cheap slot is not dumped', () => {
  // Off-peak recharge ~3.5p; with the round-trip margin the sell floor is ~6p. A lone 4p slot is below
  // that, so selling it would lose money against tonight's cheap refill — book nothing.
  const result = planSellSlots({
    rates: [slot(14, 0, 4), slot(18, 0, 3)], pctForPlan: 100, planFloorPct: 30,
    minuteOfDay: 330, cRateForSell: 0.3, minSellRate: 6
  });
  assertEqual(result.length, 0, 'nothing sells below the recharge-cost floor');
});

// At-home export stops AT the manual floor — never plans below it, whatever the surplus.
test('at-home never plans the battery below the manual floor', () => {
  const evening = [slot(18, 0, 22.8), slot(18, 30, 23.3), slot(19, 0, 22.5)];
  const result = planSellSlots({
    rates: evening, pctForPlan: 100, planFloorPct: 30, minuteOfDay: 330,
    cRateForSell: 0.15, isManualFloor: true, windowStartMins: 330
  });
  let batt = 100, prev = 330;
  for (const s of result) {
    batt -= (s.timeMin - prev) / 60 * 0.15 / 13.5 * 100; // house drain to the slot
    batt -= (s.exportKwh / 13.5) * 100;                  // the slot's partial export
    prev = s.timeMin + 30;
    assert(batt >= 30 - 0.5, 'battery held at/above the 30% manual floor, got ' + batt.toFixed(1) + '%');
  }
  assert(result.every(s => s.value >= 22.5), 'only the highest-priced evening slots');
});

console.log('\n── 2g. Intraday sell re-plan — live SOE + measured load unlocks a suppressed sell [29 Sep] ─');

// 29 Sep: at-home, 35% floor, one 26.5p peak, import 27.4p, off-peak ~3.5p (sell floor ~6.1p).
// The 05:30 build plans from a ~full battery and the cross-day average load (0.59), which projects the
// house draining below the 35% floor by 23:30 → self-consumption guard demands import÷0.9 = 30.4p →
// 26.5p fails → sells NOTHING. The intraday re-plan re-runs the SAME planner from the live midday SOE
// and the LOWER measured load, which ends the day above the floor → genuine excess → the peak sells.
const REPLAN_RATES = [slot(16, 30, 26.0), slot(17, 0, 26.5), slot(17, 30, 26.4)];

test('05:30 build (full battery, 0.59 avg load) correctly suppresses — house consumes the surplus', () => {
  const result = planSellSlots({
    rates: REPLAN_RATES, pctForPlan: 100, planFloorPct: 35, minuteOfDay: 330,
    cRateForSell: 0.59, isManualFloor: true, windowStartMins: 330,
    offPeakStartMins: 23 * 60 + 30, minSellRate: 6.1, importRate: 27.4
  });
  assertEqual(result.length, 0, 'ends below the 35% floor → guard demands 30.4p → 26.5p sells nothing');
});

test('midday re-plan (live 81% SOE, measured 0.43 load) now sells the 26.5p peak [REGRESSION: 29 Sep]', () => {
  const result = planSellSlots({
    rates: REPLAN_RATES, pctForPlan: 81, planFloorPct: 35, minuteOfDay: 720,
    cRateForSell: 0.43, isManualFloor: true, windowStartMins: 720,
    offPeakStartMins: 23 * 60 + 30, minSellRate: 6.1, importRate: 27.4
  });
  assert(result.length >= 1, 'ends the day above the floor → leftover excess → the peak sells');
  assert(result.some(s => s.timeMin === 17 * 60), 'sells the 26.5p @17:00 peak');
});

test('midday re-plan still suppresses when the load genuinely IS heavy (battery reaches the floor)', () => {
  const result = planSellSlots({
    rates: REPLAN_RATES, pctForPlan: 55, planFloorPct: 35, minuteOfDay: 720,
    cRateForSell: 0.7, isManualFloor: true, windowStartMins: 720,
    offPeakStartMins: 23 * 60 + 30, minSellRate: 6.1, importRate: 27.4
  });
  assertEqual(result.length, 0, 'heavy load drains to the floor → guard stays on → 26.5p < 30.4p → nothing');
});

// ═════════════════════════════════════════════════════════════════════════════
console.log('\n── 2h. Export floor is hardware-enforced via backup reserve [REGRESSION: 23 Dec overshoot] ─');

// 23 Dec (away day): the sell opened at 18:00 with the battery at 23% and an adaptive floor of 16%,
// but the next cron tick didn't land for ~12 min (Netlify scheduled functions are best-effort), so
// at ~10kW the Powerwall dumped straight through the floor to 10% before anything stopped it. The fix
// commands the Powerwall's own backup reserve = the forecast floor at export start, so the hardware
// caps the discharge at the floor no matter when the next tick runs. These tests pin the floor VALUE
// we now hand to the Powerwall (computeReserveFloorPct), for both Away (adaptive) and At-home (manual).

test('away/adaptive floor at the 23 Dec inputs reserves enough to hold to 23:30 [REGRESSION: 23 Dec]', () => {
  // 18:00, off-peak start 23:30 (5.5h), measured house load 0.3 kWh/hr.
  // (5.5 × 0.3 × 1.4) ÷ 13.5 × 100 ≈ 17% → the reserve the Powerwall is told to hold during export.
  const floor = computeReserveFloorPct({
    minuteOfDay: 18 * 60, stopMinuteOfDay: 23 * 60 + 30, measuredRate: 0.3, isManualFloor: false
  });
  assert(floor >= 15, 'away floor must be a real reserve (~17%), not 0 — so the Powerwall caps export there: got ' + floor);
  // House need 18:00→23:30 at 0.3 kWh/hr = 1.65 kWh ≈ 12%. The floor must cover it (with headroom).
  assert(floor >= 12, 'floor must cover the actual house drain to 23:30 (~12%): got ' + floor);
});

test('at-home/manual floor is handed to the Powerwall verbatim during export [REGRESSION: 23 Dec]', () => {
  // At-home overshoots the same way — the manual floor must also become the hardware reserve, not 0.
  const floor = computeReserveFloorPct({
    minuteOfDay: 18 * 60, stopMinuteOfDay: 23 * 60 + 30, measuredRate: 0.3, isManualFloor: true, manualFloorPct: 40
  });
  assertEqual(floor, 40, 'manual mode hands the user floor straight to the Powerwall reserve');
});

test('winter headroom bumped to 1.4 so heavier evening loads still reach 23:30', () => {
  assert(FLOOR_HEADROOM >= 1.4, 'headroom raised from 1.25 to cover evening winter heating: got ' + FLOOR_HEADROOM);
  // The bump must actually raise the reserve vs the old 1.25 for the same inputs.
  const now = computeReserveFloorPct({ minuteOfDay: 18 * 60, stopMinuteOfDay: 23 * 60 + 30, measuredRate: 0.5, isManualFloor: false });
  const old = computeReserveFloorPct({ minuteOfDay: 18 * 60, stopMinuteOfDay: 23 * 60 + 30, measuredRate: 0.5, isManualFloor: false, headroom: 1.25 });
  assert(now > old, 'new default headroom reserves more than the old 1.25: ' + now + ' vs ' + old);
});

// ═════════════════════════════════════════════════════════════════════════════
console.log('\n── 2i. Automatic tariff re-detection from the Octopus account [24 Dec] ─────────');

// The backend re-reads the account once a day and updates the stored tariff codes, so a tariff
// change is picked up without pressing "Re-detect". parseAgreementsForTariffs must behave IDENTICALLY
// to lookupOctopusTariff() in index.html.
const NOW_ISO = '2026-12-24T12:00:00Z';
const acct = (agreements) => ({ properties: [{ electricity_meter_points: [{ agreements }] }] });

test('picks the current import + export codes and derives product codes', () => {
  const r = parseAgreementsForTariffs(acct([
    { tariff_code: 'E-1R-IOG-SMB-FIX-12M-25-08-29-H', valid_from: '2025-08-29T00:00:00Z', valid_to: null },
    { tariff_code: 'E-1R-OUTGOING-AGILE-19-05-13-H', valid_from: '2025-08-29T00:00:00Z', valid_to: null }
  ]), NOW_ISO);
  assertEqual(r.importTariff, 'E-1R-IOG-SMB-FIX-12M-25-08-29-H', 'import tariff code');
  assertEqual(r.importProduct, 'IOG-SMB-FIX-12M-25-08-29', 'import product (region+meter stripped)');
  assertEqual(r.exportTariff, 'E-1R-OUTGOING-AGILE-19-05-13-H', 'export tariff code');
  assertEqual(r.exportProduct, 'OUTGOING-AGILE-19-05-13', 'export product');
});

test('skips expired agreements (valid_to in the past)', () => {
  const r = parseAgreementsForTariffs(acct([
    { tariff_code: 'E-1R-OLD-GO-H', valid_from: '2024-01-01T00:00:00Z', valid_to: '2026-06-01T00:00:00Z' },
    { tariff_code: 'E-1R-IOG-SMB-FIX-12M-25-08-29-H', valid_from: '2026-06-01T00:00:00Z', valid_to: null }
  ]), NOW_ISO);
  assertEqual(r.importTariff, 'E-1R-IOG-SMB-FIX-12M-25-08-29-H', 'ignores the expired OLD-GO, takes the live IOG');
});

test('during a pending switch keeps the OLD code until it actually expires [first non-expired]', () => {
  // Account lists the current agreement (expiring in the future) AND the new one (starts in the future).
  // Both are non-expired, so "first" wins — the old codes hold until the old agreement's valid_to passes,
  // which is correct because the new tariff's rates only apply from its start. Matches the UI exactly.
  const r = parseAgreementsForTariffs(acct([
    { tariff_code: 'E-1R-IOG-SMB-FIX-12M-25-08-29-H', valid_from: '2025-08-29T00:00:00Z', valid_to: '2027-01-15T00:00:00Z' },
    { tariff_code: 'E-1R-IOG-SMB-FIX-12M-27-01-15-H', valid_from: '2027-01-15T00:00:00Z', valid_to: null }
  ]), NOW_ISO);
  assertEqual(r.importTariff, 'E-1R-IOG-SMB-FIX-12M-25-08-29-H', 'holds the current tariff until the switch date');
});

test('after the old agreement expires, the new tariff is picked up', () => {
  const r = parseAgreementsForTariffs(acct([
    { tariff_code: 'E-1R-IOG-SMB-FIX-12M-25-08-29-H', valid_from: '2025-08-29T00:00:00Z', valid_to: '2026-12-01T00:00:00Z' },
    { tariff_code: 'E-1R-IOG-SMB-FIX-12M-27-01-15-H', valid_from: '2026-12-01T00:00:00Z', valid_to: null }
  ]), NOW_ISO);
  assertEqual(r.importTariff, 'E-1R-IOG-SMB-FIX-12M-27-01-15-H', 'new tariff active once the old one expired');
});

test('no agreements / empty account returns nulls (no crash)', () => {
  const r = parseAgreementsForTariffs({ properties: [] }, NOW_ISO);
  assertEqual(r.importTariff, null);
  assertEqual(r.exportTariff, null);
  const r2 = parseAgreementsForTariffs(null, NOW_ISO);
  assertEqual(r2.importTariff, null, 'null account data does not throw');
});

// ═════════════════════════════════════════════════════════════════════════════
console.log('\n── 3. Night cycle window detection ───────────────────────────────────────');

// Midnight-spanning: start=23:30, end=05:30
test('midnight-spanning: active at start time (23:30)', () => {
  assert(isNightWindowActive(23 * 60 + 30, 23, 30, 5, 30));
});
test('midnight-spanning: active at midnight (00:00)', () => {
  assert(isNightWindowActive(0, 23, 30, 5, 30));
});
test('midnight-spanning: active just before end (05:29)', () => {
  assert(isNightWindowActive(5 * 60 + 29, 23, 30, 5, 30));
});
test('midnight-spanning: NOT active at end time (05:30)', () => {
  assert(!isNightWindowActive(5 * 60 + 30, 23, 30, 5, 30));
});
test('midnight-spanning: NOT active in the afternoon (15:00)', () => {
  assert(!isNightWindowActive(15 * 60, 23, 30, 5, 30));
});
test('midnight-spanning: NOT active one minute before start (23:29)', () => {
  assert(!isNightWindowActive(23 * 60 + 29, 23, 30, 5, 30));
});

// Non-spanning: start=22:00, end=23:00
test('non-spanning: active inside window (22:30)', () => {
  assert(isNightWindowActive(22 * 60 + 30, 22, 0, 23, 0));
});
test('non-spanning: active at start (22:00)', () => {
  assert(isNightWindowActive(22 * 60, 22, 0, 23, 0));
});
test('non-spanning: NOT active at end (23:00)', () => {
  assert(!isNightWindowActive(23 * 60, 22, 0, 23, 0));
});
test('non-spanning: NOT active outside window (20:00)', () => {
  assert(!isNightWindowActive(20 * 60, 22, 0, 23, 0));
});

// ═════════════════════════════════════════════════════════════════════════════
console.log('\n── 4. Phase 3/4 end detection (midnight-spanning) ─────────────────────────');

// Overnight cycle: start=23:30, end=05:30
test('phase ends when past end time during daytime (10:00)', () => {
  assert(isPhase3PastEnd(10 * 60, 5, 30, 23, 30));
});
test('phase ends at exactly the end time (05:30)', () => {
  assert(isPhase3PastEnd(5 * 60 + 30, 5, 30, 23, 30));
});
test('phase does NOT end during overnight window (03:00)', () => {
  assert(!isPhase3PastEnd(3 * 60, 5, 30, 23, 30));
});
test('phase does NOT end at midnight (00:00)', () => {
  assert(!isPhase3PastEnd(0, 5, 30, 23, 30));
});
test('phase does NOT end one minute before end (05:29)', () => {
  assert(!isPhase3PastEnd(5 * 60 + 29, 5, 30, 23, 30));
});

// ═════════════════════════════════════════════════════════════════════════════
console.log('\n── 4b. Day charge-stop hold mode ──────────────────────────────────────────────────');

// REGRESSION: on arb days the just-in-time charge could finish BEFORE the export slot.
// The old code left the Powerwall in autonomous+0% during the gap, so Tesla's own
// Time-Based Control self-exported up to an hour before our intended slot.
test('charge finishes early (not yet in slot) → held in self_consumption 100% [REGRESSION: early export]', () => {
  const r = dayChargeStopMode(false);
  assertEqual(r.mode, 'self_consumption', 'must NOT be autonomous during the pre-slot gap');
  assertEqual(r.reserve, 100, 'reserve must be 100% so the battery cannot discharge/export early');
});
test('charge stops because export slot has started → autonomous 0% ready to export', () => {
  const r = dayChargeStopMode(true);
  assertEqual(r.mode, 'autonomous');
  assertEqual(r.reserve, 0);
});

// REGRESSION (13 Aug): battery reached 100% ~44 min before the 18:00 slot, then flapped
// charge→100%→99%→charge every few minutes, thrashing the Powerwall mode until the slot and
// leaving it in a state where the 18:00 export never triggered (needed manual intervention).
const CHARGE_CTX = {
  dayNeedsCharge: true, nextIsArb: true,
  minuteOfDay: 17 * 60 + 20,           // 17:20, before the 18:00 slot
  chargeStartMins: 15 * 60 + 10,        // 15:10
  firstFutureExportMins: 18 * 60,       // 18:00
  chargeTargetPct: 100, inExportSlot: false,
};
test('charges while below target and not yet held (17:20, 96%)', () => {
  assert(dayShouldCharge({ ...CHARGE_CTX, dayChargeHold: false, pctInt: 96 }));
});
test('does NOT charge at exactly target (17:20, 100%)', () => {
  assert(!dayShouldCharge({ ...CHARGE_CTX, dayChargeHold: false, pctInt: 100 }));
});
test('does NOT re-charge after a 1% dip once hold latched [REGRESSION: charge oscillation]', () => {
  assert(!dayShouldCharge({ ...CHARGE_CTX, dayChargeHold: true, pctInt: 99 }),
    'latch must suppress re-charge so the Powerwall does not flap until the slot');
});
test('does NOT charge once the export slot has started (18:00)', () => {
  assert(!dayShouldCharge({ ...CHARGE_CTX, dayChargeHold: true, minuteOfDay: 18 * 60, inExportSlot: true, pctInt: 100 }));
});

// ═════════════════════════════════════════════════════════════════════════════
console.log('\n── 5. arb-api.js handlers ─────────────────────────────────────────────────────────');

test('missing device_id returns 400', async () => {
  resetStore();
  const resp = await apiPost({ action: 'toggle_day', enabled: true });
  assertEqual(resp.statusCode, 400);
});

test('save_settings preserves import tariff when incoming value is null [REGRESSION]', async () => {
  resetStore();
  // First call — establishes import tariff from device A
  await apiPost({ action: 'save_settings', device_id: DEV,
    octKey: 'sk_live_abc', octTariff: 'E-1R-AGILE-OUT-24-04-03-C',
    octProduct: 'AGILE-OUT-24-04-03', octAccount: 'A-12345',
    octImportTariff: 'E-1R-GO-24-02-01-C', octImportProduct: 'GO-24-02-01',
    offPeakStart: '23:30', offPeakEnd: '05:30', offPeakRate: 7.5 });
  // Second call from different device — no import tariff in payload (null)
  await apiPost({ action: 'save_settings', device_id: DEV,
    octKey: 'sk_live_abc', octTariff: 'E-1R-AGILE-OUT-24-04-03-C',
    octProduct: 'AGILE-OUT-24-04-03', octAccount: 'A-12345',
    octImportTariff: null, octImportProduct: null,
    offPeakStart: null, offPeakEnd: null, offPeakRate: null });
  const saved = JSON.parse(mockStoreData['oct_settings_' + DEV]);
  assertEqual(saved.octImportTariff, 'E-1R-GO-24-02-01-C', 'import tariff must be preserved');
  assertEqual(saved.octImportProduct, 'GO-24-02-01', 'import product must be preserved');
  assertEqual(saved.offPeakEnd, '05:30', 'off-peak end must be preserved');
  assertEqual(saved.offPeakRate, 7.5, 'off-peak rate must be preserved');
});

test('save_tariff_window updates tariff fields and preserves API key', async () => {
  resetStore({ ['oct_settings_' + DEV]: JSON.stringify({
    octKey: 'sk_live_abc', octTariff: 'AGILE', octProduct: 'AGILE-P',
    offPeakStart: '23:00', offPeakEnd: '05:00', offPeakRate: 7.0
  })});
  await apiPost({ action: 'save_tariff_window', device_id: DEV,
    offPeakStart: '23:30', offPeakEnd: '05:30', offPeakRate: 7.5 });
  const saved = JSON.parse(mockStoreData['oct_settings_' + DEV]);
  assertEqual(saved.offPeakStart, '23:30', 'start time should update');
  assertEqual(saved.offPeakEnd, '05:30', 'end time should update');
  assertEqual(saved.offPeakRate, 7.5, 'rate should update');
  assertEqual(saved.octKey, 'sk_live_abc', 'API key must be preserved');
  assertEqual(saved.octTariff, 'AGILE', 'tariff code must be preserved');
});

test('save_day_settings resets dayRatesCacheDay to force strategy rebuild', async () => {
  resetStore({ ['state_' + DEV]: JSON.stringify({
    phase: 0, enabled: false, dayEnabled: true,
    dayRatesCacheDay: '04/08/2026', log: []
  })});
  await apiPost({ action: 'save_day_settings', device_id: DEV,
    stopHour: 23, stopMinute: 0, minMargin: 2.0,
    awayMode: false, manualFloorPct: 30, sellEnabled: true, arbEnabled: true });
  const state = JSON.parse(mockStoreData['state_' + DEV]);
  assert(state.dayRatesCacheDay === null, 'dayRatesCacheDay must be null after settings change');
});

test('toggle_day on resets stats and dayRatesCacheDay', async () => {
  resetStore({ ['state_' + DEV]: JSON.stringify({
    phase: 0, enabled: false, dayEnabled: false,
    dayRatesCacheDay: '04/08/2026',
    dayStats: { kwh: 5, earned: 1.20 }, log: []
  })});
  await apiPost({ action: 'toggle_day', enabled: true, device_id: DEV });
  const state = JSON.parse(mockStoreData['state_' + DEV]);
  assert(state.dayEnabled === true, 'dayEnabled should be true');
  assert(state.dayRatesCacheDay === null, 'cache key must reset so strategy rebuilds');
  assertEqual(state.dayStats.kwh, 0, 'daily stats must reset to zero');
  assertEqual(state.dayStats.earned, 0, 'daily earnings must reset');
});

test('save_pct_export rejects NaN target', async () => {
  resetStore();
  const resp = await apiPost({ action: 'save_pct_export', device_id: DEV, targetPct: 'not-a-number' });
  assertEqual(resp.statusCode, 400, 'should return 400 for non-numeric target');
});

test('save_pct_export accepts valid integer target', async () => {
  resetStore();
  const resp = await apiPost({ action: 'save_pct_export', device_id: DEV, targetPct: 25 });
  assertEqual(resp.statusCode, 200);
  const saved = JSON.parse(mockStoreData['pct_export_' + DEV]);
  assertEqual(saved.targetPct, 25);
});

test('save_arb_settings stores correct values', async () => {
  resetStore();
  await apiPost({ action: 'save_arb_settings', device_id: DEV,
    chargeTargetPct: 80, startHour: 23, startMinute: 30,
    endHour: 5, endMinute: 30,
    carControlEnabled: true, carChargeLimit: 80, carChargeLimitPhase2: 50 });
  const saved = JSON.parse(mockStoreData['arb_settings_' + DEV]);
  assertEqual(saved.chargeTargetPct, 80);
  assertEqual(saved.startHour, 23);
  assertEqual(saved.endHour, 5);
  assertEqual(saved.carControlEnabled, true);
});

test('GET state returns phase, arbSettings and daySettings', async () => {
  resetStore({
    ['state_'       + DEV]: JSON.stringify({ phase: 2, enabled: true, log: [], stats: {} }),
    ['arb_settings_'+ DEV]: JSON.stringify({ chargeTargetPct: 80, startHour: 23, startMinute: 30, endHour: 5, endMinute: 30 }),
    ['day_settings_'+ DEV]: JSON.stringify({ stopHour: 23, stopMinute: 0, minMargin: 2.0 })
  });
  const resp = await apiGet({ device_id: DEV });
  const data = JSON.parse(resp.body);
  assertEqual(data.phase, 2);
  assertEqual(data.arbSettings.chargeTargetPct, 80);
  assertEqual(data.daySettings.stopHour, 23);
});

// ═════════════════════════════════════════════════════════════════════════════
console.log('\n── 6. tesla-proxy.js — hostname allowlist ─────────────────────────────────');

test('blocks AWS metadata endpoint (SSRF protection)', async () => {
  const resp = await proxyCall({
    path: 'http://169.254.169.254/latest/meta-data', method: 'GET', token: 'tok'
  });
  assertEqual(resp.statusCode, 403, 'AWS metadata must be blocked');
});

test('blocks arbitrary external URL', async () => {
  const resp = await proxyCall({
    path: 'https://evil.example.com/steal', method: 'GET', token: 'tok'
  });
  assertEqual(resp.statusCode, 403);
});

test('allows Tesla EU Fleet API', async () => {
  const resp = await proxyCall({
    path: 'https://fleet-api.prd.eu.vn.cloud.tesla.com/api/1/products',
    method: 'GET', token: 'tok'
  });
  assert(resp.statusCode !== 403, 'Tesla EU hostname should be allowed');
});

test('allows Tesla NA Fleet API', async () => {
  const resp = await proxyCall({
    path: 'https://fleet-api.prd.na.vn.cloud.tesla.com/api/1/products',
    method: 'GET', token: 'tok'
  });
  assert(resp.statusCode !== 403, 'Tesla NA hostname should be allowed');
});

test('allows Tesla auth endpoint', async () => {
  const resp = await proxyCall({
    path: 'https://fleet-auth.prd.vn.cloud.tesla.com/oauth2/v3/token',
    method: 'POST', token: 'tok'
  });
  assert(resp.statusCode !== 403, 'Tesla auth hostname should be allowed');
});

test('returns 400 for missing path', async () => {
  const resp = await proxyCall({ token: 'tok' });
  assertEqual(resp.statusCode, 400);
});

test('returns 400 for missing token', async () => {
  const resp = await proxyCall({ path: 'https://fleet-api.prd.eu.vn.cloud.tesla.com/api/1/products' });
  assertEqual(resp.statusCode, 400);
});

// ═════════════════════════════════════════════════════════════════════════════
console.log('\n── 7. Tesla live_status poll gate (API cost reduction) ────────────────────────');

// Base "armed but idle, holding a reserve" case: Day mode on, mid-afternoon, no slot nearby.
const gateBase = {
  enabled: false, phase: 0, dayEnabled: true, holidayEnabled: false, carSyncEnabled: false,
  hasPctExport: false, pendingCmd: null, timedExportActive: false, dayExporting: false, dayCharging: false,
  dayExportSlots: [{ time: '18:30' }], dayNeedsCharge: false, dayChargeStartMins: null,
  ltMins: 14 * 60, lastLivePoll: null, nowMs: 1000000
};
const gate = (o) => shouldFetchLive(Object.assign({}, gateBase, o));

test('fully idle (nothing armed) → never polls', () => {
  const r = gate({ dayEnabled: false });
  assert(!r.poll && r.reason === 'idle', 'idle must not poll');
});

test('night-only waiting in the daytime dead zone → skips entirely', () => {
  const r = gate({ dayEnabled: false, enabled: true, ltMins: 14 * 60 });
  assert(!r.poll && r.reason === 'night-waiting', 'night-only daytime must skip');
});

test('actively exporting → fine poll every tick', () => {
  assert(gate({ dayExporting: true }).poll === true, 'must poll while exporting');
  assert(gate({ dayCharging: true }).needFine === true, 'must fine-poll while charging');
  assert(gate({ phase: 2 }).needFine === true, 'night phase 2 export must fine-poll');
});

test('within 6 min of an export slot → fine poll', () => {
  assert(gate({ ltMins: 18 * 60 + 25 }).needFine === true, '18:25 is within 6 min of 18:30 slot');
  assert(gate({ ltMins: 18 * 60 + 15, lastLivePoll: 1000000 - 2 * 60000 }).poll === false, '18:15 is >6 min away → held (throttled)');
});

test('during an export slot → fine poll', () => {
  assert(gate({ ltMins: 18 * 60 + 40 }).needFine === true, '18:40 is inside the 18:30–19:00 slot');
});

test('near the just-in-time charge start → fine poll', () => {
  assert(gate({ dayNeedsCharge: true, dayChargeStartMins: 17 * 60, ltMins: 16 * 60 + 55 }).needFine === true, 'within 6 min of charge start');
});

test('overnight cycle window (Night armed) → fine poll', () => {
  assert(gate({ enabled: true, dayEnabled: false, ltMins: 23 * 60 + 25 }).needFine === true, '23:25 is in the cycle window');
  assert(gate({ enabled: true, dayEnabled: false, ltMins: 2 * 60 }).needFine === true, '02:00 is in the cycle window');
});

test('holding a reserve between slots → ~15-min heartbeat, not every tick', () => {
  // Just polled 2 min ago → throttled (skip). Polled 16 min ago → heartbeat fires.
  assert(gate({ lastLivePoll: 1000000 - 2 * 60000 }).poll === false, 'throttled 2 min after last poll');
  assert(gate({ lastLivePoll: 1000000 - 16 * 60000 }).poll === true, 'heartbeat fires after 15 min');
  assert(gate({ lastLivePoll: null }).poll === true, 'first-ever tick polls to seed lastLivePoll');
});

// ─────────────────────────────────────────────────────────────────────────────
// Section 8 — Day-mode disable cleanup (regression: Day off but still exporting)
// toggle_day leaves dayExporting/dayCharging true so the next tick restores normal
// mode. The tick's early-return guards must let the tick REACH that cleanup block,
// else a Day-only user (Night off, no car sync) returns early and the Powerwall is
// left in `autonomous, 0%` export mode forever.
// ─────────────────────────────────────────────────────────────────────────────

test('Day disabled mid-export → cleanup is pending (Day-only user)', () => {
  // Night off, phase 0, day just toggled off but was exporting.
  const state = { enabled: false, phase: 0, dayEnabled: false, holidayEnabled: false,
    dayExporting: true, dayCharging: false };
  assert(needsDayCleanup(state) === true, 'must flag cleanup so the tick does not early-return');
});

test('Day disabled mid-charge → cleanup is pending', () => {
  const state = { enabled: false, phase: 0, dayEnabled: false, holidayEnabled: false,
    dayExporting: false, dayCharging: true };
  assert(needsDayCleanup(state) === true, 'leftover charge mode must be cleaned up too');
});

test('Day still enabled → no cleanup (normal running)', () => {
  const state = { enabled: false, phase: 0, dayEnabled: true, holidayEnabled: false,
    dayExporting: true, dayCharging: false };
  assert(needsDayCleanup(state) === false, 'an active Day export is not a cleanup case');
});

test('Day off and flags cleared → no cleanup (steady idle)', () => {
  const state = { enabled: false, phase: 0, dayEnabled: false, holidayEnabled: false,
    dayExporting: false, dayCharging: false };
  assert(needsDayCleanup(state) === false, 'fully idle must early-return as before');
});

test('Night cycle active → defer Day cleanup to a phase-0 tick', () => {
  // Cleanup restores self_consumption; must not fight the Night phase controller.
  const state = { enabled: true, phase: 2, dayEnabled: false, holidayEnabled: false,
    dayExporting: true, dayCharging: false };
  assert(needsDayCleanup(state) === false, 'cleanup only runs once the Night cycle is at phase 0');
});

// ═════════════════════════════════════════════════════════════════════════════
console.log('\n── 9. Orphaned/duplicate device guards ────────────────────────────────────');

// isDeviceActive — staleness guard that retires orphaned records
test('recently-seen device → active', () => {
  const now = 1_000_000_000_000;
  assert(isDeviceActive({ lastClientSeen: now - 60_000, phase: 0 }, now) === true, 'seen a minute ago is active');
});
test('device silent for > 14 days → orphan (inactive)', () => {
  const now = 1_000_000_000_000;
  assert(isDeviceActive({ lastClientSeen: now - DEVICE_STALE_MS - 1, phase: 0 }, now) === false, 'two weeks silent is stale');
});
test('stale but mid-cycle (phase > 0) → never culled', () => {
  const now = 1_000_000_000_000;
  assert(isDeviceActive({ lastClientSeen: now - DEVICE_STALE_MS - 1, phase: 2 }, now) === true, 'never cull a device mid-cycle');
});
test('no lastClientSeen stamp → active (migration grace)', () => {
  const now = 1_000_000_000_000;
  assert(isDeviceActive({ phase: 0 }, now) === true, 'records predating the field must not be culled');
});

// detectDuplicateSites — two installs driving one Powerwall
test('two devices on one energy site → conflict flagged', () => {
  const conflicts = detectDuplicateSites([
    { deviceId: 'a', energySiteId: 'site1' },
    { deviceId: 'b', energySiteId: 'site1' },
    { deviceId: 'c', energySiteId: 'site2' }
  ]);
  assertEqual(conflicts.length, 1);
  assertEqual(conflicts[0].energySiteId, 'site1');
  assert(conflicts[0].deviceIds.includes('a') && conflicts[0].deviceIds.includes('b'), 'both conflicting ids reported');
});
test('distinct energy sites → no conflict', () => {
  assertEqual(detectDuplicateSites([
    { deviceId: 'a', energySiteId: 'site1' },
    { deviceId: 'b', energySiteId: 'site2' }
  ]).length, 0);
});
test('devices with no energySiteId are ignored', () => {
  assertEqual(detectDuplicateSites([
    { deviceId: 'a', energySiteId: null },
    { deviceId: 'b', energySiteId: null }
  ]).length, 0);
});

// deviceMayControlPowerwall — the "all-off ⇒ no control" invariant
test('all modes off → device may NOT control the Powerwall', () => {
  const state = { enabled: false, phase: 0, dayEnabled: false, holidayEnabled: false, dayExporting: false, dayCharging: false };
  assert(deviceMayControlPowerwall(state, { carSyncEnabled: false }) === false, 'an idle/orphaned record must stay hands-off');
});
test('each active role → device MAY control', () => {
  assert(deviceMayControlPowerwall({ enabled: true,  phase: 0, dayEnabled: false, holidayEnabled: false }, {}) === true, 'night armed');
  assert(deviceMayControlPowerwall({ enabled: false, phase: 2, dayEnabled: false, holidayEnabled: false }, {}) === true, 'active cycle');
  assert(deviceMayControlPowerwall({ enabled: false, phase: 0, dayEnabled: true,  holidayEnabled: false }, {}) === true, 'day mode');
  assert(deviceMayControlPowerwall({ enabled: false, phase: 0, dayEnabled: false, holidayEnabled: true  }, {}) === true, 'holiday mode');
  assert(deviceMayControlPowerwall({ enabled: false, phase: 0, dayEnabled: false, holidayEnabled: false }, { carSyncEnabled: true }) === true, 'car sync');
  assert(deviceMayControlPowerwall({ enabled: false, phase: 0, dayEnabled: false, holidayEnabled: false, dayExporting: true }, {}) === true, 'pending Day cleanup');
});

// keysForDevice — delete matcher must be exact, never bleed into another device's blobs
test('keysForDevice matches all per-device keys and nothing else', () => {
  const keys = [
    'device_dev_aaa', 'state_dev_aaa', 'token_dev_aaa', 'day_settings_dev_aaa', 'soe_history_dev_aaa',
    'device_dev_bbb', 'state_dev_bbb', 'token_dev_bbb'
  ];
  const matched = arbApi.keysForDevice(keys, 'dev_aaa');
  assertEqual(matched.length, 5);
  assert(matched.every(k => k.endsWith('_dev_aaa')), 'only dev_aaa keys');
  assert(!matched.includes('state_dev_bbb'), 'never touches another device');
});
test('keysForDevice does not match an id that is a bare substring', () => {
  const keys = ['state_dev_aaa', 'state_xdev_aaa'];
  const matched = arbApi.keysForDevice(keys, 'dev_aaa');
  assertEqual(matched.length, 1);
  assertEqual(matched[0], 'state_dev_aaa');
});

// delete_device — evicts an orphan, protects the current device
test('delete_device removes only the orphan, leaves current intact', async () => {
  resetStore({
    'device_cur': 'tok', 'state_cur': '{}', 'token_cur': 'tok', 'day_settings_cur': '{}',
    'device_orphan': 'tok', 'state_orphan': '{}', 'token_orphan': 'tok', 'soe_history_orphan': '[]'
  });
  const resp = await apiPost({ action: 'delete_device', device_id: 'cur', target_device_id: 'orphan' });
  assertEqual(resp.statusCode, 200);
  assert(mockStoreData['device_cur'] !== undefined, 'current device kept');
  assert(mockStoreData['state_cur'] !== undefined, 'current state kept');
  assert(mockStoreData['device_orphan'] === undefined, 'orphan device blob removed');
  assert(mockStoreData['state_orphan'] === undefined, 'orphan state removed');
  assert(mockStoreData['soe_history_orphan'] === undefined, 'orphan history removed');
});
test('delete_device refuses to delete the current device', async () => {
  resetStore({ 'device_cur': 'tok', 'state_cur': '{}' });
  const resp = await apiPost({ action: 'delete_device', device_id: 'cur', target_device_id: 'cur' });
  assertEqual(resp.statusCode, 400);
  assert(mockStoreData['device_cur'] !== undefined, 'current device not deleted');
});

// type=devices — surfaces every record so the orphan is visible
test('GET type=devices lists all records and flags the current one', async () => {
  resetStore({
    'device_cur':    'x', 'token_cur':    JSON.stringify({ access: 'a', energySiteId: 'site1' }),
    'state_cur':     JSON.stringify({ enabled: true, dayEnabled: false, log: ['[x] night ok'] }),
    'device_orphan': 'x', 'token_orphan': JSON.stringify({ access: 'a', energySiteId: 'site1' }),
    'state_orphan':  JSON.stringify({ enabled: false, dayEnabled: true, log: ['[x] Day: export on'] }),
    'day_settings_orphan': JSON.stringify({ sellEnabled: true })
  });
  const resp = await apiGet({ type: 'devices', device_id: 'cur' });
  const data = JSON.parse(resp.body);
  assertEqual(data.devices.length, 2);
  const cur = data.devices.find(d => d.deviceId === 'cur');
  const orphan = data.devices.find(d => d.deviceId === 'orphan');
  assert(cur.isCurrent === true, 'current flagged');
  assert(orphan.isCurrent === false, 'orphan not flagged current');
  assert(orphan.dayEnabled === true && orphan.sellEnabled === true, 'orphan Day+Sell surfaced');
});

console.log('\n── 10. Night-mode car charge-limit capture & restore [18 Oct] ─────────────');

// carResumeLimit: Phase 3 should restore the car's OWN captured target, not the app's 80%.
test('carResumeLimit — uses the car\'s captured target (100%) over the app limit', () => {
  assertEqual(carResumeLimit(100, 80), 100);
});
test('carResumeLimit — falls back to the app limit when nothing captured', () => {
  assertEqual(carResumeLimit(null, 80), 80);
});
test('carResumeLimit — falls back to 80 when neither is set', () => {
  assertEqual(carResumeLimit(null, undefined), 80);
});
test('carResumeLimit — ignores a zero/invalid captured value', () => {
  assertEqual(carResumeLimit(0, 90), 90);
});
test('carResumeLimit — honours a captured target below the app default', () => {
  assertEqual(carResumeLimit(60, 80), 60);
});

// shouldCaptureCarLimit: only capture a real target ABOVE the park value (never a leftover 50%).
test('shouldCaptureCarLimit — captures a genuine 100% target above the 50% park', () => {
  assert(shouldCaptureCarLimit(100, 50) === true, '100 > 50 should capture');
});
test('shouldCaptureCarLimit — does NOT re-capture a leftover park value (50 == 50)', () => {
  assert(shouldCaptureCarLimit(50, 50) === false, '50 is the park value, must not capture');
});
test('shouldCaptureCarLimit — does NOT capture below the park value', () => {
  assert(shouldCaptureCarLimit(40, 50) === false, '40 < 50 must not capture');
});
test('shouldCaptureCarLimit — does NOT capture a missing/null reading', () => {
  assert(shouldCaptureCarLimit(null, 50) === false, 'null must not capture');
});
test('shouldCaptureCarLimit — custom park value (80) captures 90 but not 80', () => {
  assert(shouldCaptureCarLimit(90, 80) === true, '90 > 80 should capture');
  assert(shouldCaptureCarLimit(80, 80) === false, '80 == park must not capture');
});

console.log('\n── 11. Low-car-battery → prioritise car (skip overnight export) [19 Oct] ───');

test('shouldSkipExportForLowCar — car at 10% below 30% threshold → skip export', () => {
  assert(shouldSkipExportForLowCar(10, 30) === true, '10 < 30 should skip');
});
test('shouldSkipExportForLowCar — car at 45% above 30% threshold → export as normal', () => {
  assert(shouldSkipExportForLowCar(45, 30) === false, '45 >= 30 should not skip');
});
test('shouldSkipExportForLowCar — exactly at the threshold does NOT skip (strictly below)', () => {
  assert(shouldSkipExportForLowCar(30, 30) === false, '30 is not < 30');
});
test('shouldSkipExportForLowCar — threshold 0 disables the feature entirely', () => {
  assert(shouldSkipExportForLowCar(5, 0) === false, '0 threshold = off');
});
test('shouldSkipExportForLowCar — unknown SOC (null, e.g. car asleep) → never skip', () => {
  assert(shouldSkipExportForLowCar(null, 30) === false, 'null SOC must not skip');
});
test('shouldSkipExportForLowCar — custom 40% threshold catches a 35% car', () => {
  assert(shouldSkipExportForLowCar(35, 40) === true, '35 < 40 should skip');
});

// ── estimateDayRevenue — phantom-loss regression (intraday re-plan) ────────────
// Bug: once a SELL slot had run, the re-plan summed revenue only over FUTURE sell slots, so the
// executed sell revenue vanished while the full charge cost stayed — a fake "net loss" by evening.
// The estimate must count ALL slots (past + future), not just the future-replanned ones.
const EFF = 0.9, SLOT = EXPORT_KWH_PER_SLOT;
test('estimateDayRevenue — counts an already-executed (past) sell slot', () => {
  // One sell slot that has already run (16:30) + one arb slot (17:00). Both must count.
  const slots = [
    { type: 'sell', time: '16:30', rate: 32.9, estKwh: 4.71 },
    { type: 'arb',  time: '17:00', rate: 33.0, estKwh: SLOT }
  ];
  const expected = (32.9 * EFF * 4.71 + 33.0 * EFF * SLOT) / 100;
  assert(Math.abs(estimateDayRevenue(slots, EFF, SLOT) - expected) < 1e-9,
    'past sell slot must still contribute revenue');
});
test('estimateDayRevenue — sell revenue does NOT collapse to arb-only', () => {
  // The exact shape from the reported bug: dropping the sell slot would give arb-only (~£1.48).
  const withSell = estimateDayRevenue([
    { type: 'sell', rate: 32.9, estKwh: 4.71 },
    { type: 'arb',  rate: 33.0, estKwh: SLOT }
  ], EFF, SLOT);
  const arbOnly = estimateDayRevenue([{ type: 'arb', rate: 33.0, estKwh: SLOT }], EFF, SLOT);
  assert(withSell > arbOnly + 1.0, 'including the sell slot should add ~£1.39 over arb-only');
});
test('estimateDayRevenue — arb slot ignores estKwh and uses a full export slot', () => {
  // Arb force-charges to 100% first, so it always assumes a full slot regardless of estKwh.
  const r = estimateDayRevenue([{ type: 'arb', rate: 30.0, estKwh: 0 }], EFF, SLOT);
  assert(Math.abs(r - (30.0 * EFF * SLOT) / 100) < 1e-9, 'arb uses exportKwhPerSlot, not estKwh');
});
test('estimateDayRevenue — empty / nullish slot list is £0', () => {
  assertEqual(estimateDayRevenue([], EFF, SLOT), 0);
  assertEqual(estimateDayRevenue(null, EFF, SLOT), 0);
});

// ── carStopRestoreMode — reserve handed back when the car finishes charging ─────
// Regression: 9 Dec 2026. Car finished at 04:57 during Phase 4 (fully-charged standby
// until 05:30). The car-stop handler treated Phase 4 as idle and dropped the battery to
// self_consumption/0, so it discharged to power the house BEFORE the 05:30 peak instead
// of holding full. Phase 4 must stay at autonomous/100 like Phase 3.
test('carStopRestoreMode — Phase 4 standby holds autonomous/100 (does NOT discharge before peak)', () => {
  const r = carStopRestoreMode({ phase: 4 }, 20);
  assertEqual(r.mode, 'autonomous', 'Phase 4 must stay autonomous, not self_consumption');
  assertEqual(r.reserve, 100, 'Phase 4 must hold reserve 100 until peak');
});
test('carStopRestoreMode — Phase 3 recharge holds autonomous/100', () => {
  const r = carStopRestoreMode({ phase: 3 }, 20);
  assertEqual(r.mode, 'autonomous');
  assertEqual(r.reserve, 100);
});
test('carStopRestoreMode — Phase 1 restores autonomous at its own reserve floor', () => {
  const r = carStopRestoreMode({ phase: 1 }, 35);
  assertEqual(r.mode, 'autonomous');
  assertEqual(r.reserve, 35, 'Phase 1 keeps its configured charge reserve');
});
test('carStopRestoreMode — Day charge holds autonomous/100', () => {
  const r = carStopRestoreMode({ phase: 0, dayCharging: true }, 20);
  assertEqual(r.mode, 'autonomous');
  assertEqual(r.reserve, 100);
});
test('carStopRestoreMode — genuinely idle restores self_consumption/0 (never autonomous)', () => {
  const r = carStopRestoreMode({ phase: 0, dayCharging: false }, 20);
  assertEqual(r.mode, 'self_consumption', 'idle must never go autonomous — 14 Oct evening-peak self-export');
  assertEqual(r.reserve, 0);
});

// ─────────────────────────────────────────────────────────────────────────────
// Run all tests and print summary
// ─────────────────────────────────────────────────────────────────────────────
runAll().then(() => {
  console.log(`\n${'─'.repeat(60)}`);
  console.log(`  ${passed} passed, ${failed} failed`);
  if (failed > 0) {
    console.log('  Fix failing tests before deploying.\n');
    process.exit(1);
  } else {
    console.log('  All tests passed — safe to deploy.\n');
  }
});
