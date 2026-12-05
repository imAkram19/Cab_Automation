/**
 * Production Readiness & Edge-Case Test Suite
 * Covers:
 *  1. Pickup matching & OCR text parsing edge cases
 *  2. Image buffer parsing, blank-image safety, and OCR timing benchmarks
 *  3. Gemini fallback error/timeout/empty-response handling
 *  4. Monitor history filtering, midnight wrap, image buffer eviction, disconnect checks
 *  5. Responder critical-path ordering & non-blocking buzzer lifecycle
 *  6. JSONL logger output
 *
 * Run: npm run test:all
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const matcher = require('../src/matcher');
const monitor = require('../src/monitor');
const responder = require('../src/responder');
const buzzer = require('../src/buzzer');
const health = require('../src/health');
const {
  shouldSkipDuplicateText,
  shouldSkipDuplicateImage,
  shouldInstantReplyFollowUpImage,
} = require('../src/index');
const logger = require('../src/logger');

const ALLOWLIST = [
  'warangal',
  'hanamkonda',
  'hanumakonda',
  'kazipet',
  'subedari',
  'balasamudram',
  'fathimanagar',
];

const SAMPLE_DIR = path.join(
  'C:',
  'Users',
  'Iamaz',
  '.gemini',
  'antigravity',
  'brain',
  '17c20d20-e019-4aca-8e3b-054bd30e5ff0',
  '.user_uploaded'
);

const SAMPLES = [
  { file: 'media_1796050799295_15da903a.jpg', city: 'Hyderabad (Nallakunta)', shouldMatch: false },
  { file: 'media_1796050819443_59da79bd.jpg', city: 'Hyderabad (Madhapur)', shouldMatch: false },
  { file: 'media_1796050828555_aa32cf50.jpg', city: 'Poranki (AP)', shouldMatch: false },
  { file: 'media_1796050849842_a98ba372.jpg', city: 'Hyderabad (HITEC City)', shouldMatch: false },
  { file: 'media_1796050863783_631737ee.jpg', city: 'Vijayawada (AP)', shouldMatch: false },
  { file: 'media_1796050877255_cbd365f3.jpg', city: 'Shamshabad (Telangana)', shouldMatch: false },
];

// Minimal valid 1x1 transparent PNG (67 bytes)
const BLANK_1X1_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    console.log(`✅ PASS: ${name}`);
    passed++;
  } catch (err) {
    console.error(`❌ FAIL: ${name}\n   -> ${err.message}`);
    failed++;
  }
}

async function run() {
  console.log('='.repeat(70));
  console.log('PRODUCTION EDGE-CASE & OCR TIMING SUITE');
  console.log('='.repeat(70));

  // -------------------------------------------------------------------------
  // 1. Pickup Matching & OCR Text Parsing Edge Cases
  // -------------------------------------------------------------------------
  await test('Matcher: case-insensitive & whitespace allowlist', () => {
    const res = matcher.isInWarangalDistrict('Near NIT, KaZiPeT, Telangana', ['  KAZIPET  ']);
    assert.strictEqual(res.match, true);
    assert.strictEqual(res.keyword, 'kazipet');
  });

  await test('Matcher: null, undefined, and empty inputs never throw', () => {
    assert.strictEqual(matcher.isInWarangalDistrict(null, ALLOWLIST).match, false);
    assert.strictEqual(matcher.isInWarangalDistrict('Warangal', null).match, false);
    assert.strictEqual(matcher.matchTextMessage('', ALLOWLIST).match, false);
    assert.strictEqual(matcher.matchTextMessage('   \n  ', ALLOWLIST).match, false);
    assert.strictEqual(matcher.matchTextMessage(null, ALLOWLIST).match, false);
  });

  await test('Matcher: Unicode/emoji text with Warangal drop-off still SKIPS', () => {
    const msg = '🚕 Urgent Ride!\nMadhapur, Hyderabad 📍\nWarangal Bus Stand 🏁';
    const res = matcher.matchTextMessage(msg, ALLOWLIST);
    assert.strictEqual(res.match, false);
  });

  await test('Matcher: 1-line, 2-line, and 3-line OCR pickup extraction + header stripping', () => {
    const ocr = [
      'Reservation Request',
      '₹3,750.72',
      'Dec 2',
      'Cash • Round trip',
      '10:30 AM GMT+5:30',
      'Line 1: H.No 2-4-110',
      'Line 2: Balasamudram, Hanamkonda',
      'Telangana 506001, India',
      'Shamshabad Airport, Hyderabad, Telangana',
    ].join('\n');
    const pickup = matcher.extractPickupFromOCRText(ocr);
    assert.ok(pickup && pickup.includes('Balasamudram'));
    assert.ok(!pickup.includes('Reservation'));
    assert.ok(!pickup.includes('Shamshabad'));
  });

  await test('Matcher: OCR typo tolerance ("telangans", "nda") & garbage text', () => {
    const typoOcr = 'Narsampet Rd, Kashibugga\nWarangal, Telangans 506002, nda';
    const pickup = matcher.extractPickupFromOCRText(typoOcr);
    assert.ok(pickup && pickup.toLowerCase().includes('warangal'));
    assert.strictEqual(matcher.extractPickupFromOCRText('random noise 12345 @#$'), null);
    assert.strictEqual(matcher.extractPickupFromOCRText(''), null);
  });

  // -------------------------------------------------------------------------
  // 2. Image Buffer Parsing & OCR Timing Benchmarks
  // -------------------------------------------------------------------------
  await test('ImageDimensions: PNG, JPEG SOF0, and corrupt/truncated buffers', () => {
    const pngBuf = Buffer.from(BLANK_1X1_PNG_BASE64, 'base64');
    assert.deepStrictEqual(matcher.getImageDimensions(pngBuf), { width: 1, height: 1 });

    // Minimal JPEG with SOF0 (width=640, height=480), padded >= 24 bytes
    const jpegBuf = Buffer.alloc(24);
    Buffer.from([
      0xff, 0xd8, // SOI
      0xff, 0xc0, // SOF0
      0x00, 0x0b, // length
      0x08,       // precision
      0x01, 0xe0, // height = 480
      0x02, 0x80, // width = 640
      0x03,
    ]).copy(jpegBuf);
    assert.deepStrictEqual(matcher.getImageDimensions(jpegBuf), { width: 640, height: 480 });

    assert.strictEqual(matcher.getImageDimensions(Buffer.alloc(0)), null);
    assert.strictEqual(matcher.getImageDimensions(Buffer.from('not-an-image')), null);
    assert.strictEqual(matcher.getImageDimensions(null), null);
  });

  await test('OCR: warms up and handles 1x1 blank PNG safely without crashing', async () => {
    await matcher.initOCR();
    const res = await matcher.extractPickupFromImage(BLANK_1X1_PNG_BASE64);
    assert.strictEqual(res.confident, false);
    assert.strictEqual(res.pickup, null);
  });

  const existingSamples = SAMPLES.filter((s) => fs.existsSync(path.join(SAMPLE_DIR, s.file)));
  if (existingSamples.length > 0) {
    await test(`OCR Timing & Accuracy on ${existingSamples.length} real sample screenshots (< 1500ms each)`, async () => {
      const times = [];
      for (const s of existingSamples) {
        const base64 = fs.readFileSync(path.join(SAMPLE_DIR, s.file)).toString('base64');
        const t0 = Date.now();
        const res = await matcher.extractPickupFromImage(base64);
        const dt = Date.now() - t0;
        times.push(dt);

        const match = res.pickup ? matcher.isInWarangalDistrict(res.pickup, ALLOWLIST).match : false;
        assert.strictEqual(match, s.shouldMatch, `Misclassified ${s.city}: ${res.pickup}`);
        assert.ok(res.pickup, `Empty pickup for ${s.city}`);
        assert.ok(dt < 1500, `OCR too slow on ${s.city}: ${dt}ms`);
      }
      const avg = Math.round(times.reduce((a, b) => a + b, 0) / times.length);
      const max = Math.max(...times);
      const min = Math.min(...times);
      console.log(`   ⏱️  OCR timings -> min: ${min}ms | avg: ${avg}ms | max: ${max}ms`);
    });
  } else {
    console.log('ℹ️  Skipping real screenshot OCR timing test (sample directory not found)');
  }

  // -------------------------------------------------------------------------
  // 3. Gemini Fallback Edge Cases (Mocked fetch)
  // -------------------------------------------------------------------------
  await test('Gemini fallback: missing/placeholder key, HTTP 500, timeout, empty, and success', async () => {
    const origKey = process.env.GEMINI_API_KEY;
    const origFetch = global.fetch;

    try {
      delete process.env.GEMINI_API_KEY;
      let res = await matcher.geminiExtractPickup(BLANK_1X1_PNG_BASE64);
      assert.strictEqual(res.confident, false);

      process.env.GEMINI_API_KEY = 'test-key';

      // HTTP 500
      global.fetch = async () => ({ ok: false, status: 500 });
      res = await matcher.geminiExtractPickup(BLANK_1X1_PNG_BASE64);
      assert.strictEqual(res.confident, false);

      // Network timeout / error
      global.fetch = async () => {
        throw new Error('Request timed out');
      };
      res = await matcher.geminiExtractPickup(BLANK_1X1_PNG_BASE64);
      assert.strictEqual(res.confident, false);

      // Empty candidate response
      global.fetch = async () => ({
        ok: true,
        json: async () => ({ candidates: [] }),
      });
      res = await matcher.geminiExtractPickup(BLANK_1X1_PNG_BASE64);
      assert.strictEqual(res.confident, false);

      // Valid response
      global.fetch = async () => ({
        ok: true,
        json: async () => ({
          candidates: [{ content: { parts: [{ text: 'Kazipet, Warangal, Telangana' }] } }],
        }),
      });
      res = await matcher.geminiExtractPickup(BLANK_1X1_PNG_BASE64);
      assert.strictEqual(res.confident, true);
      assert.strictEqual(res.pickup, 'Kazipet, Warangal, Telangana');
    } finally {
      process.env.GEMINI_API_KEY = origKey;
      global.fetch = origFetch;
    }
  });

  // -------------------------------------------------------------------------
  // 4. Monitor History Filtering, Image Buffer & Disconnect Checks
  // -------------------------------------------------------------------------
  await test('Monitor: isHistoricalMessage handles 24h, 12h am/pm, previous day, and midnight wrap', () => {
    const startMs = new Date(2026, 11, 2, 12, 0, 0).getTime();
    // >90s older same day -> historical
    assert.strictEqual(monitor.isHistoricalMessage({ timeText: '11:55 am' }, startMs, startMs), true);
    assert.strictEqual(monitor.isHistoricalMessage({ timeText: '11:50' }, startMs, startMs), true);
    // Current minute -> live
    assert.strictEqual(monitor.isHistoricalMessage({ timeText: '12:00 pm' }, startMs, startMs), false);
    // Previous day prePlainText -> historical
    assert.strictEqual(
      monitor.isHistoricalMessage({ prePlainText: '[12:00, 01/12/2026] Driver: ' }, startMs, startMs),
      true
    );
    // Today prePlainText -> live
    assert.strictEqual(
      monitor.isHistoricalMessage({ prePlainText: '[12:00, 02/12/2026] Driver: ' }, startMs, startMs),
      false
    );
    // Midnight wrap: 23:55 checked at 00:05
    const afterMidnight = new Date(2026, 11, 2, 0, 5, 0).getTime();
    assert.strictEqual(
      monitor.isHistoricalMessage({ timeText: '23:55' }, afterMidnight, afterMidnight),
      true
    );
    // Malformed / missing -> safe false
    assert.strictEqual(monitor.isHistoricalMessage({}, startMs, startMs), false);
  });

  await test('Monitor: getLatestInterceptedImage pops newest and ignores expired', () => {
    const now = Date.now();
    const buf = new Map([
      ['old', { base64: 'OLD', timestamp: now - 30000 }],
      ['mid', { base64: 'MID', timestamp: now - 5000 }],
      ['new', { base64: 'NEW', timestamp: now - 1000 }],
    ]);
    assert.strictEqual(monitor.getLatestInterceptedImage(buf, 15000), 'NEW');
    assert.strictEqual(monitor.getLatestInterceptedImage(buf, 15000), 'MID');
    assert.strictEqual(monitor.getLatestInterceptedImage(buf, 15000), null);
  });

  await test('Monitor: isDisconnected detects banner and handles page errors', async () => {
    const disconnectedPage = { evaluate: async () => true };
    const connectedPage = { evaluate: async () => false };
    const crashedPage = {
      evaluate: async () => {
        throw new Error('Target closed');
      },
    };
    assert.strictEqual(await monitor.isDisconnected(disconnectedPage), true);
    assert.strictEqual(await monitor.isDisconnected(connectedPage), false);
    assert.strictEqual(await monitor.isDisconnected(crashedPage), true);
  });

  // -------------------------------------------------------------------------
  // 5. Responder Critical Path & Non-Blocking Buzzer
  // -------------------------------------------------------------------------
  await test('Buzzer: 5s/2s constants, non-blocking idempotent start(), instant stop()', async () => {
    assert.strictEqual(buzzer.ON_DURATION_MS, 5000);
    assert.strictEqual(buzzer.OFF_DURATION_MS, 2000);
    buzzer.stop();

    const t0 = Date.now();
    buzzer.start();
    buzzer.start(); // idempotent
    const startMs = Date.now() - t0;
    assert.ok(startMs < 50, `buzzer.start() blocked for ${startMs}ms`);
    assert.strictEqual(buzzer.isActive(), true);

    await new Promise((r) => setTimeout(r, 150));
    assert.strictEqual(buzzer.stop(), true);
    assert.strictEqual(buzzer.isActive(), false);
    assert.strictEqual(buzzer.stop(), false);
  });

  await test('Responder: handleMatch sends reply first and starts buzzer; skip/uncertain do not', async () => {
    buzzer.stop();
    const events = [];
    const fakeMonitor = {
      sendGroupMessage: async (_page, msg) => {
        events.push(`send:${msg}`);
      },
      navigateToChat: async () => {},
    };

    const origLog = logger.log;
    logger.log = (entry) => events.push(`log:${entry.action}`);

    try {
      await responder.handleMatch(
        {},
        fakeMonitor,
        { type: 'text', pickup: 'Warangal' },
        { responseMessage: 'TS24TA1786', selfChatName: '', enableBuzzer: true }
      );
      assert.strictEqual(events[0], 'send:TS24TA1786');
      assert.strictEqual(events[1], 'log:accepted');
      assert.strictEqual(buzzer.isActive(), true);
      buzzer.stop();

      // enableBuzzer: false should not start buzzer
      await responder.handleMatch(
        {},
        fakeMonitor,
        { type: 'text', pickup: 'Warangal' },
        { responseMessage: 'TS24TA1786', selfChatName: '', enableBuzzer: false }
      );
      assert.strictEqual(buzzer.isActive(), false);

      // handleSkip & handleUncertain should not start buzzer or send message
      responder.handleSkip({ type: 'text' });
      responder.handleUncertain({}, fakeMonitor, { type: 'image' }, { selfChatName: '' });
      assert.strictEqual(buzzer.isActive(), false);
    } finally {
      buzzer.stop();
      logger.log = origLog;
    }
  });

  // -------------------------------------------------------------------------
  // 6. Logger JSONL Integrity
  // -------------------------------------------------------------------------
  await test('Logger: appends valid JSONL with ISO timestamp', () => {
    const beforeSize = fs.existsSync(logger.LOG_FILE) ? fs.statSync(logger.LOG_FILE).size : 0;
    logger.log({ action: 'test_probe', pickup: 'Kazipet' });
    const content = fs.readFileSync(logger.LOG_FILE, 'utf8');
    const lines = content.trim().split('\n');
    const last = JSON.parse(lines[lines.length - 1]);
    assert.strictEqual(last.action, 'test_probe');
    assert.strictEqual(last.pickup, 'Kazipet');
    assert.ok(!Number.isNaN(Date.parse(last.timestamp)));

    // Restore original log file size so test runs don't pollute production logs
    fs.truncateSync(logger.LOG_FILE, beforeSize);
  });

  // -------------------------------------------------------------------------
  // 7. Health & Heartbeat Evaluation (Green / Yellow / Red)
  // -------------------------------------------------------------------------
  await test('Health: returns green, yellow (hurdles), and red (stalled/dead) accurately', () => {
    const now = Date.now();
    // Green
    let res = health.evaluateHealth({ now, lastPollOkAt: now - 100 });
    assert.strictEqual(res.status, 'green');
    assert.strictEqual(res.icon, '🟢');

    // Yellow: high CPU / disconnect / slow poll / poll errors
    res = health.evaluateHealth({ now, lastPollOkAt: now - 100, cpuPercent: 88 });
    assert.strictEqual(res.status, 'yellow');
    assert.strictEqual(res.icon, '🟡');

    res = health.evaluateHealth({ now, lastPollOkAt: now - 100, disconnected: true });
    assert.strictEqual(res.status, 'yellow');

    res = health.evaluateHealth({ now, lastPollOkAt: now - 100, lastPollDurationMs: 2000 });
    assert.strictEqual(res.status, 'yellow');

    // Red: stalled poll (>30s) when not paused, closed page, or 3+ failed reconnects
    res = health.evaluateHealth({ now, lastPollOkAt: now - 35000, paused: false });
    assert.strictEqual(res.status, 'red');
    assert.strictEqual(res.icon, '🔴');

    res = health.evaluateHealth({ now, lastPollOkAt: now - 35000, paused: true });
    assert.strictEqual(res.status, 'green');

    res = health.evaluateHealth({ now, pageClosed: true });
    assert.strictEqual(res.status, 'red');

    res = health.evaluateHealth({ now, lastPollOkAt: now, consecutiveReconnectFailures: 3 });
    assert.strictEqual(res.status, 'red');
  });

  // -------------------------------------------------------------------------
  // 8. Sender Filter & Multi-Candidate Image Fallback
  // -------------------------------------------------------------------------
  await test('Monitor: isSenderAllowed handles empty list, names, phone digits, and rejections', () => {
    assert.strictEqual(monitor.isSenderAllowed('Anyone', []), true);
    assert.strictEqual(monitor.isSenderAllowed('', []), true);
    assert.strictEqual(monitor.isSenderAllowed('GTi Admin', ['admin', '9876543210']), true);
    assert.strictEqual(monitor.isSenderAllowed('+91 98765 43210', ['9876543210']), true);
    assert.strictEqual(monitor.isSenderAllowed('Random Driver', ['admin', '9876543210']), false);
    assert.strictEqual(monitor.isSenderAllowed('', ['admin']), false);
  });

  await test('Monitor: extractImageCandidatesFromDOM returns ranked candidates and handles empty DOM', async () => {
    const fakePageWithImgs = {
      evaluate: async () => ['CANDIDATE_LARGE_MEDIA', 'CANDIDATE_SMALLER'],
    };
    const cands = await monitor.extractImageCandidatesFromDOM(fakePageWithImgs, 'msg1');
    assert.deepStrictEqual(cands, ['CANDIDATE_LARGE_MEDIA', 'CANDIDATE_SMALLER']);

    const emptyPage = { evaluate: async () => [] };
    const none = await monitor.extractImageCandidatesFromDOM(emptyPage, 'msg2');
    assert.deepStrictEqual(none, []);
  });

  // -------------------------------------------------------------------------
  // 9. Text-Only Duplicate Reply Suppression
  // -------------------------------------------------------------------------
  await test('Dedupe: same text sent 10x replies once; whitespace/expiry/different text handled', () => {
    const map = new Map();
    const t0 = 1_000_000;
    const windowMs = 300_000;
    const msg = '14-8-30/1, Charbowli, Girmajipet, Warangal, Telangana 506002, India';

    // 1st time -> reply (false = do not skip)
    assert.strictEqual(shouldSkipDuplicateText(msg, map, windowMs, t0), false);

    // 2nd through 10th time (including extra spaces/case) -> skip (true)
    for (let i = 2; i <= 10; i++) {
      const variant = i % 2 === 0 ? msg : `  ${msg.toUpperCase()}  `;
      assert.strictEqual(shouldSkipDuplicateText(variant, map, windowMs, t0 + i * 100), true);
    }

    // Different text within window -> allow (false)
    assert.strictEqual(
      shouldSkipDuplicateText('Kazipet Railway Station, Warangal', map, windowMs, t0 + 5000),
      false
    );

    // Same text after window expires -> allow again (false)
    assert.strictEqual(
      shouldSkipDuplicateText(msg, map, windowMs, t0 + windowMs + 1),
      false
    );
  });

  await test('FollowUpImage: triggers 0ms reply for up to 3 images within 60s, rejects 4th or expired', () => {
    const t0 = 2_000_000;
    const pending = { sender: 'Driver A', pickup: 'Warangal', timestamp: t0, remainingCount: 3 };
    for (let i = 1; i <= 3; i++) {
      assert.strictEqual(shouldInstantReplyFollowUpImage('', pending, 60000, t0 + i * 5000), true);
      pending.remainingCount--;
    }
    // 4th image within 60s -> false (falls back to normal OCR)
    assert.strictEqual(shouldInstantReplyFollowUpImage('', pending, 60000, t0 + 20000), false);
    // Expired after 60s even with remainingCount > 0 -> false
    const freshPending = { sender: 'Driver A', pickup: 'Warangal', timestamp: t0, remainingCount: 3 };
    assert.strictEqual(shouldInstantReplyFollowUpImage('Driver A', freshPending, 60000, t0 + 65000), false);
    assert.strictEqual(shouldInstantReplyFollowUpImage('Driver A', null, 60000, t0 + 1000), false);
  });

  await test('ImageDedupe: skips duplicate image hash or keyword within 2m, allows after expiry', () => {
    const map = new Map();
    const t0 = 3_000_000;
    const windowMs = 120_000;

    // 1st image -> reply (false = do not skip)
    assert.strictEqual(shouldSkipDuplicateImage('IMG_AAA', 'hanamkonda', map, windowMs, t0), false);
    // Exact same image bytes within 2m -> skip (true)
    assert.strictEqual(shouldSkipDuplicateImage('IMG_AAA', 'hanamkonda', map, windowMs, t0 + 10000), true);
    // Altered/different image bytes with SAME keyword within 2m -> skip (true)
    assert.strictEqual(shouldSkipDuplicateImage('IMG_BBB', 'hanamkonda', map, windowMs, t0 + 20000), true);
    // Different keyword & different image -> allow (false)
    assert.strictEqual(shouldSkipDuplicateImage('IMG_CCC', 'kazipet', map, windowMs, t0 + 30000), false);
    // Same keyword after 2m expires -> allow (false)
    assert.strictEqual(shouldSkipDuplicateImage('IMG_DDD', 'hanamkonda', map, windowMs, t0 + windowMs + 1), false);
    // When windowMs === 0 (disabled), identical image & keyword are never skipped
    assert.strictEqual(shouldSkipDuplicateImage('IMG_AAA', 'hanamkonda', map, 0, t0 + 10000), false);
  });

  await matcher.terminateOCR();

  console.log('\n' + '='.repeat(70));
  console.log(`PRODUCTION SUITE RESULTS: ${passed}/${passed + failed} passed, ${failed} failed.`);
  console.log('='.repeat(70));

  assert.strictEqual(failed, 0, `${failed} production test(s) failed`);
}

run().catch(async (err) => {
  console.error(err);
  // -------------------------------------------------------------------------
  // 7. Health & Heartbeat Evaluation (Green / Yellow / Red)
  // -------------------------------------------------------------------------
  await test('Health: returns green, yellow (hurdles), and red (stalled/dead) accurately', () => {
    const now = Date.now();
    // Green
    let res = health.evaluateHealth({ now, lastPollOkAt: now - 100 });
    assert.strictEqual(res.status, 'green');
    assert.strictEqual(res.icon, '🟢');

    // Yellow: high CPU / disconnect / slow poll / poll errors
    res = health.evaluateHealth({ now, lastPollOkAt: now - 100, cpuPercent: 88 });
    assert.strictEqual(res.status, 'yellow');
    assert.strictEqual(res.icon, '🟡');

    res = health.evaluateHealth({ now, lastPollOkAt: now - 100, disconnected: true });
    assert.strictEqual(res.status, 'yellow');

    res = health.evaluateHealth({ now, lastPollOkAt: now - 100, lastPollDurationMs: 2000 });
    assert.strictEqual(res.status, 'yellow');

    // Red: stalled poll (>30s) when not paused, closed page, or 3+ failed reconnects
    res = health.evaluateHealth({ now, lastPollOkAt: now - 35000, paused: false });
    assert.strictEqual(res.status, 'red');
    assert.strictEqual(res.icon, '🔴');

    res = health.evaluateHealth({ now, lastPollOkAt: now - 35000, paused: true });
    assert.strictEqual(res.status, 'green');

    res = health.evaluateHealth({ now, pageClosed: true });
    assert.strictEqual(res.status, 'red');

    res = health.evaluateHealth({ now, lastPollOkAt: now, consecutiveReconnectFailures: 3 });
    assert.strictEqual(res.status, 'red');
  });

  // -------------------------------------------------------------------------
  // 8. Sender Filter & Multi-Candidate Image Fallback
  // -------------------------------------------------------------------------
  await test('Monitor: isSenderAllowed handles empty list, names, phone digits, and rejections', () => {
    assert.strictEqual(monitor.isSenderAllowed('Anyone', []), true);
    assert.strictEqual(monitor.isSenderAllowed('', []), true);
    assert.strictEqual(monitor.isSenderAllowed('GTi Admin', ['admin', '9876543210']), true);
    assert.strictEqual(monitor.isSenderAllowed('+91 98765 43210', ['9876543210']), true);
    assert.strictEqual(monitor.isSenderAllowed('Random Driver', ['admin', '9876543210']), false);
    assert.strictEqual(monitor.isSenderAllowed('', ['admin']), false);
  });

  await test('Monitor: extractImageCandidatesFromDOM returns ranked candidates and handles empty DOM', async () => {
    const fakePageWithImgs = {
      evaluate: async () => ['CANDIDATE_LARGE_MEDIA', 'CANDIDATE_SMALLER'],
    };
    const cands = await monitor.extractImageCandidatesFromDOM(fakePageWithImgs, 'msg1');
    assert.deepStrictEqual(cands, ['CANDIDATE_LARGE_MEDIA', 'CANDIDATE_SMALLER']);

    const emptyPage = { evaluate: async () => [] };
    const none = await monitor.extractImageCandidatesFromDOM(emptyPage, 'msg2');
    assert.deepStrictEqual(none, []);
  });

  // -------------------------------------------------------------------------
  // 9. Text-Only Duplicate Reply Suppression
  // -------------------------------------------------------------------------
  await test('Dedupe: same text sent 10x replies once; whitespace/expiry/different text handled', () => {
    const map = new Map();
    const t0 = 1_000_000;
    const windowMs = 300_000;
    const msg = '14-8-30/1, Charbowli, Girmajipet, Warangal, Telangana 506002, India';

    // 1st time -> reply (false = do not skip)
    assert.strictEqual(shouldSkipDuplicateText(msg, map, windowMs, t0), false);

    // 2nd through 10th time (including extra spaces/case) -> skip (true)
    for (let i = 2; i <= 10; i++) {
      const variant = i % 2 === 0 ? msg : `  ${msg.toUpperCase()}  `;
      assert.strictEqual(shouldSkipDuplicateText(variant, map, windowMs, t0 + i * 100), true);
    }

    // Different text within window -> allow (false)
    assert.strictEqual(
      shouldSkipDuplicateText('Kazipet Railway Station, Warangal', map, windowMs, t0 + 5000),
      false
    );

    // Same text after window expires -> allow again (false)
    assert.strictEqual(
      shouldSkipDuplicateText(msg, map, windowMs, t0 + windowMs + 1),
      false
    );
  });

  await test('FollowUpImage: triggers 0ms reply for up to 3 images within 60s, rejects 4th or expired', () => {
    const t0 = 2_000_000;
    const pending = { sender: 'Driver A', pickup: 'Warangal', timestamp: t0, remainingCount: 3 };
    for (let i = 1; i <= 3; i++) {
      assert.strictEqual(shouldInstantReplyFollowUpImage('', pending, 60000, t0 + i * 5000), true);
      pending.remainingCount--;
    }
    // 4th image within 60s -> false (falls back to normal OCR)
    assert.strictEqual(shouldInstantReplyFollowUpImage('', pending, 60000, t0 + 20000), false);
    // Expired after 60s even with remainingCount > 0 -> false
    const freshPending = { sender: 'Driver A', pickup: 'Warangal', timestamp: t0, remainingCount: 3 };
    assert.strictEqual(shouldInstantReplyFollowUpImage('Driver A', freshPending, 60000, t0 + 65000), false);
    assert.strictEqual(shouldInstantReplyFollowUpImage('Driver A', null, 60000, t0 + 1000), false);
  });

  await test('ImageDedupe: skips duplicate image hash or keyword within 2m, allows after expiry', () => {
    const map = new Map();
    const t0 = 3_000_000;
    const windowMs = 120_000;

    // 1st image -> reply (false = do not skip)
    assert.strictEqual(shouldSkipDuplicateImage('IMG_AAA', 'hanamkonda', map, windowMs, t0), false);
    // Exact same image bytes within 2m -> skip (true)
    assert.strictEqual(shouldSkipDuplicateImage('IMG_AAA', 'hanamkonda', map, windowMs, t0 + 10000), true);
    // Altered/different image bytes with SAME keyword within 2m -> skip (true)
    assert.strictEqual(shouldSkipDuplicateImage('IMG_BBB', 'hanamkonda', map, windowMs, t0 + 20000), true);
    // Different keyword & different image -> allow (false)
    assert.strictEqual(shouldSkipDuplicateImage('IMG_CCC', 'kazipet', map, windowMs, t0 + 30000), false);
    // Same keyword after 2m expires -> allow (false)
    assert.strictEqual(shouldSkipDuplicateImage('IMG_DDD', 'hanamkonda', map, windowMs, t0 + windowMs + 1), false);
    // When windowMs === 0 (disabled), identical image & keyword are never skipped
    assert.strictEqual(shouldSkipDuplicateImage('IMG_AAA', 'hanamkonda', map, 0, t0 + 10000), false);
  });

  await matcher.terminateOCR();
  process.exit(1);
});
