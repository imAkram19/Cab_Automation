/**
 * Cab Automation — Main Entry Point
 * Launches WhatsApp Web, monitors the configured group, matches pickup
 * locations in Warangal district, and auto-replies immediately.
 */

require('dotenv').config();

const crypto = require('crypto');
const monitor = require('./monitor');
const matcher = require('./matcher');
const responder = require('./responder');
const buzzer = require('./buzzer');
const health = require('./health');
const config = require('../config.json');

let lastReplyTime = 0;
let paused = false;
let stopHeartbeat = () => {};

/**
 * Deduplicate repeated text-only ride messages within windowMs.
 * Records the normalized text synchronously on first match so concurrent
 * duplicates in the same poll tick only send one reply.
 * @param {string} text
 * @param {Map<string, number>} recentTextMap
 * @param {number} windowMs
 * @param {number} [nowMs]
 * @returns {boolean} true if duplicate and should be skipped
 */
function shouldSkipDuplicateText(text, recentTextMap, windowMs, nowMs = Date.now()) {
  if (!text || windowMs <= 0) return false;
  const key = text.trim().toLowerCase().replace(/\s+/g, ' ');
  if (!key) return false;

  for (const [k, ts] of recentTextMap) {
    if (nowMs - ts >= windowMs) {
      recentTextMap.delete(k);
    }
  }

  const prev = recentTextMap.get(key);
  if (prev !== undefined && nowMs - prev < windowMs) {
    return true;
  }

  recentTextMap.set(key, nowMs);
  return false;
}

function isDuplicateImageHash(imageBase64, recentImageMap, windowMs, nowMs = Date.now()) {
  if (!imageBase64 || windowMs <= 0) return false;
  const hashKey = `hash:${crypto.createHash('sha256').update(imageBase64).digest('hex')}`;
  const prev = recentImageMap.get(hashKey);
  return prev !== undefined && nowMs - prev < windowMs;
}

/**
 * Deduplicate repeated image replies within windowMs using image hash
 * and/or matched keyword. Only called when an image matched!
 * @param {string | null} imageBase64
 * @param {string | null} keyword
 * @param {Map<string, number>} recentImageMap
 * @param {number} windowMs
 * @param {number} [nowMs]
 * @returns {boolean} true if duplicate and should be skipped
 */
function shouldSkipDuplicateImage(
  imageBase64,
  keyword,
  recentImageMap,
  windowMs,
  nowMs = Date.now()
) {
  if (windowMs <= 0) return false;

  for (const [k, ts] of recentImageMap) {
    if (nowMs - ts >= windowMs) {
      recentImageMap.delete(k);
    }
  }

  const hashKey = imageBase64
    ? `hash:${crypto.createHash('sha256').update(imageBase64).digest('hex')}`
    : null;
  const kwKey = keyword ? `kw:${keyword.trim().toLowerCase()}` : null;

  if (hashKey) {
    const prevHash = recentImageMap.get(hashKey);
    if (prevHash !== undefined && nowMs - prevHash < windowMs) return true;
  }
  if (kwKey) {
    const prevKw = recentImageMap.get(kwKey);
    if (prevKw !== undefined && nowMs - prevKw < windowMs) return true;
  }

  if (hashKey) recentImageMap.set(hashKey, nowMs);
  if (kwKey) recentImageMap.set(kwKey, nowMs);
  return false;
}

/**
 * Check if an incoming image immediately follows a matched text message
 * from the same sender within windowMs.
 * @param {string} sender
 * @param {{ sender: string, pickup: string, timestamp: number } | null} pendingMatch
 * @param {number} windowMs
 * @param {number} [nowMs]
 * @returns {boolean}
 */
function shouldInstantReplyFollowUpImage(sender, pendingMatch, windowMs, nowMs = Date.now()) {
  if (!pendingMatch || windowMs <= 0) return false;
  if (nowMs - pendingMatch.timestamp > windowMs) return false;
  if (pendingMatch.remainingCount !== undefined && pendingMatch.remainingCount <= 0) {
    return false;
  }
  return true;
}

function setupKeyboardControls() {
  if (!process.stdin.isTTY) return;
  process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdin.on('data', async (key) => {
    const raw = key.toString();
    const ch = raw.toLowerCase();
    if (ch === 'p') {
      paused = !paused;
      console.log(
        paused ? '\n⏸️  PAUSED — press P to resume' : '\n▶️  RESUMED — monitoring'
      );
    } else if (ch === 'b' || raw === ' ') {
      if (buzzer.stop()) {
        console.log('\n🔕 Buzzer stopped (monitoring still active)');
      }
    } else if (raw === '\u0003') {
      console.log('\n👋 Shutting down...');
      stopHeartbeat();
      buzzer.stop();
      await matcher.terminateOCR();
      process.exit(0);
    }
  });
}

async function main() {
  console.log('🚕 Cab Automation — Starting...\n');

  if (!config.groupName || config.groupName === 'YOUR_GROUP_NAME_HERE') {
    console.error('❌ Please set "groupName" in config.json before starting.');
    process.exit(1);
  }

  // 1. Warm up local OCR engine
  console.log('🔤 Initializing local OCR engine...');
  await matcher.initOCR();
  console.log('✅ OCR engine ready\n');

  // 2. Launch WhatsApp Web
  const { context, page } = await monitor.launchWhatsApp();
  console.log('⏳ Waiting for WhatsApp Web to load...');
  console.log('   (Scan the QR code with WhatsApp if this is the first run)\n');

  await monitor.waitForWhatsAppReady(page);
  console.log('✅ WhatsApp Web connected\n');

  // 3. Set up network image interception before opening the group
  const imageBuffer = monitor.setupImageInterception(page);

  // 4. Open target group
  await monitor.navigateToChat(page, config.groupName);
  console.log(`📱 Monitoring group: "${config.groupName}"`);
  console.log(`💬 Auto-reply text: "${config.responseMessage}"`);
  console.log(`⏱️  Cooldown: ${config.cooldownSeconds}s`);
  console.log(`📍 Allowlist: ${config.pickupAllowlist.join(', ')}\n`);

  setupKeyboardControls();
  console.log('Press P to pause/resume. Press B or Space to stop buzzer. Ctrl+C to exit.\n');
  console.log('🔍 Watching for incoming rides...\n');

  const recentTextReplies = new Map();
  const recentImageReplies = new Map();
  const textDedupeMs =
    (Number(config.textDedupeSeconds) > 0 ? Number(config.textDedupeSeconds) : 120) *
    1000;
  const imageDedupeMs =
    (config.imageDedupeSeconds !== undefined ? Number(config.imageDedupeSeconds) : 0) *
    1000;
  const followUpWindowMs =
    (Number(config.followUpImageWindowSeconds) > 0
      ? Number(config.followUpImageWindowSeconds)
      : 60) * 1000;
  const followUpMaxCount =
    Number(config.followUpImageMaxCount) > 0 ? Number(config.followUpImageMaxCount) : 3;
  let pendingTextMatch = null;

  // 5. Watch for new messages
  const handleIncomingMessage = async (msg) => {
    if (paused) return;
    if (!monitor.isSenderAllowed(msg.sender, config.allowedSenders)) return;

    // Optional cooldown check (disabled when cooldownSeconds <= 0)
    if (config.cooldownSeconds > 0 && lastReplyTime > 0) {
      const sinceLastReply = Date.now() - lastReplyTime;
      if (sinceLastReply < config.cooldownSeconds * 1000) {
        console.log('⏳ Cooldown active, skipping message');
        return;
      }
    }

    const startTime = Date.now();

    if (msg.hasImage) {
      // Fast-path: while the follow-up window after a matched text is active,
      // reply to every incoming image in 0ms without waiting for OCR, then log OCR in background.
      if (shouldInstantReplyFollowUpImage(msg.sender, pendingTextMatch, followUpWindowMs)) {
        const matchedTextInfo = pendingTextMatch;
        if (pendingTextMatch.remainingCount !== undefined) {
          pendingTextMatch.remainingCount--;
          if (pendingTextMatch.remainingCount <= 0) {
            pendingTextMatch = null;
          }
        }
        const elapsed = Date.now() - startTime;
        console.log(
          `⚡ Follow-up image after text match ("${matchedTextInfo.pickup}") — replying immediately! [${elapsed}ms]`
        );
        lastReplyTime = Date.now();
        await responder.handleMatch(
          page,
          monitor,
          {
            type: 'image_followup',
            pickup: matchedTextInfo.pickup,
            responseTimeMs: elapsed,
          },
          config
        );

        // Run OCR in the background only to log verification (never sends another reply)
        setImmediate(async () => {
          try {
            const bgCands = await monitor.extractImageCandidatesFromDOM(page, msg.dataId);
            if (bgCands.length > 0) {
              const bgOcr = await matcher.extractPickupFromImage(bgCands[0]);
              console.log(
                `   📝 Background OCR check: "${bgOcr.pickup || '(none)'}" (conf: ${bgOcr.confidence.toFixed(0)}%) — already replied`
              );
            }
          } catch {
            // Ignore background verification errors
          }
        });
        return;
      }

      console.log('🖼️  Image detected — extracting...');

      // Collect media-container DOM candidates first, then network buffer, then element screenshot
      const tRetrieve = Date.now();
      const candidates = await monitor.extractImageCandidatesFromDOM(page, msg.dataId);
      const intercepted = monitor.getLatestInterceptedImage(imageBuffer);
      if (intercepted && !candidates.includes(intercepted)) {
        candidates.push(intercepted);
      }

      let usedScreenshotFallback = false;
      if (candidates.length === 0) {
        const shot = await monitor.captureMediaScreenshot(page, msg.dataId);
        if (shot) candidates.push(shot);
        usedScreenshotFallback = true;
      }
      const retrieveMs = Date.now() - tRetrieve;

      if (candidates.length === 0) {
        console.log(`⚠️  Could not retrieve image [${retrieveMs}ms] — skipping`);
        responder.handleUncertain(
          page,
          monitor,
          { type: 'image', error: 'retrieval_failed', retrieveMs },
          config
        );
        return;
      }

      // Pre-OCR duplicate check by exact image hash (read-only; skips exact re-sends in ~1ms)
      if (isDuplicateImageHash(candidates[0], recentImageReplies, imageDedupeMs)) {
        console.log('⏭️  Duplicate image (exact re-send within 2m) — skipping');
        return;
      }

      // Try local OCR across candidates; if candidate #1 is an avatar/corrupt, fall back in ms
      const tOcr = Date.now();
      let ocrResult = { confident: false, pickup: null, confidence: 0 };
      let bestImage = candidates[0];

      for (let i = 0; i < candidates.length; i++) {
        const res = await matcher.extractPickupFromImage(candidates[i]);
        if (res.confident) {
          ocrResult = res;
          bestImage = candidates[i];
          break;
        }
        if (res.confidence > ocrResult.confidence) {
          ocrResult = res;
          bestImage = candidates[i];
        }
      }

      // Last-millisecond local fallback: only capture media-element screenshot if no candidate had >= 55% confidence
      if (!ocrResult.confident && !usedScreenshotFallback && ocrResult.confidence < 55) {
        const shot = await monitor.captureMediaScreenshot(page, msg.dataId);
        if (shot && !candidates.includes(shot)) {
          const shotRes = await matcher.extractPickupFromImage(shot);
          if (shotRes.confident || shotRes.confidence > ocrResult.confidence) {
            ocrResult = shotRes;
            bestImage = shot;
          }
        }
      }

      const ocrMs = Date.now() - tOcr;
      let pickup = ocrResult.pickup;
      let confident = ocrResult.confident;
      let source = 'ocr';

      if (confident) {
        console.log(
          `   📍 OCR pickup: "${pickup}" (conf: ${ocrResult.confidence.toFixed(0)}%, get: ${retrieveMs}ms, ocr: ${ocrMs}ms)`
        );
      } else if (config.useGeminiFallback && process.env.GEMINI_API_KEY) {
        console.log(
          `   🔄 OCR uncertain (conf: ${ocrResult.confidence.toFixed(0)}%, ocr: ${ocrMs}ms) — trying Gemini fallback...`
        );
        const geminiResult = await matcher.geminiExtractPickup(bestImage);
        if (geminiResult.confident) {
          pickup = geminiResult.pickup;
          confident = true;
          source = 'gemini';
          console.log(`   📍 Gemini pickup: "${pickup}"`);
        } else if (geminiResult.error) {
          console.log(`   ⚠️  Gemini fallback failed (${geminiResult.error})`);
        }
      } else {
        console.log(
          `   ⚠️  OCR uncertain (conf: ${ocrResult.confidence.toFixed(0)}%, get: ${retrieveMs}ms, ocr: ${ocrMs}ms)`
        );
      }

      if (!confident || !pickup) {
        const notifyNote = config.selfChatName
          ? ` & notifying ${config.selfChatName}`
          : '';
        console.log(`   ⚠️  Uncertain pickup — skipping${notifyNote}`);
        responder.handleUncertain(
          page,
          monitor,
          { type: 'image', ocrConfidence: ocrResult.confidence },
          config
        );
        return;
      }

      const match = matcher.isInWarangalDistrict(pickup, config.pickupAllowlist);
      const elapsed = Date.now() - startTime;

      if (match.match) {
        if (shouldSkipDuplicateImage(bestImage, match.keyword, recentImageReplies, imageDedupeMs)) {
          console.log(
            `⏭️  Duplicate image keyword ("${match.keyword}") within 2m — skipping`
          );
          return;
        }
        console.log(`   ✅ MATCH (${match.keyword}) — replying! [${elapsed}ms]`);
        lastReplyTime = Date.now();
        await responder.handleMatch(
          page,
          monitor,
          {
            type: 'image',
            source,
            pickup,
            keyword: match.keyword,
            ocrConfidence: ocrResult.confidence,
            responseTimeMs: elapsed,
          },
          config
        );
      } else {
        console.log(`   ⏭️  Skip — not in Warangal district [${elapsed}ms]`);
        responder.handleSkip({
          type: 'image',
          source,
          pickup,
          ocrConfidence: ocrResult.confidence,
          responseTimeMs: elapsed,
        });
      }
    } else if (msg.text && msg.text.trim()) {
      const result = matcher.matchTextMessage(msg.text, config.pickupAllowlist);
      const elapsed = Date.now() - startTime;

      if (result.match) {
        pendingTextMatch = {
          sender: msg.sender || '',
          pickup: result.pickup,
          timestamp: Date.now(),
          remainingCount: followUpMaxCount,
        };
        if (
          shouldSkipDuplicateText(
            result.keyword || result.pickup,
            recentTextReplies,
            textDedupeMs
          )
        ) {
          console.log(
            `⏭️  Duplicate text keyword ("${result.keyword}") within 2m — waiting for image`
          );
          return;
        }
        console.log(
          `👀 Text MATCH (${result.keyword}): "${result.pickup}" — waiting for image (no text reply sent) [${elapsed}ms]`
        );
      }
    }
  };

  let stopWatching = await monitor.watchForNewMessages(
    page,
    handleIncomingMessage,
    config.groupName
  );

  const reconnectState = { reconnecting: false, consecutiveFailures: 0 };
  const heartbeatIntervalMs =
    (Number(config.heartbeatIntervalSeconds) > 0
      ? Number(config.heartbeatIntervalSeconds)
      : 120) * 1000;

  stopHeartbeat = health.startHeartbeat({
    page,
    monitor,
    getPaused: () => paused,
    getReconnectState: () => reconnectState,
    intervalMs: heartbeatIntervalMs,
  });

  // 6. Periodic connection health check (every 30s)
  setInterval(async () => {
    const disconnected = await monitor.isDisconnected(page);
    if (disconnected) {
      reconnectState.reconnecting = true;
      console.warn('⚠️  WhatsApp Web appears disconnected — reloading...');
      try {
        stopWatching();
        await page.reload({ waitUntil: 'domcontentloaded' });
        await monitor.waitForWhatsAppReady(page);
        await monitor.navigateToChat(page, config.groupName);
        stopWatching = await monitor.watchForNewMessages(
          page,
          handleIncomingMessage,
          config.groupName
        );
        reconnectState.consecutiveFailures = 0;
        console.log('✅ Reconnected and back in group');
      } catch (err) {
        reconnectState.consecutiveFailures++;
        console.error('❌ Reconnect failed:', err.message);
      } finally {
        reconnectState.reconnecting = false;
      }
    } else {
      reconnectState.consecutiveFailures = 0;
    }
  }, 30000);

  // Keep process alive until closed
  context.on('close', async () => {
    stopWatching();
    stopHeartbeat();
    buzzer.stop();
    await matcher.terminateOCR();
    process.exit(0);
  });
}

if (require.main === module) {
  main().catch(async (err) => {
    console.error('Fatal error:', err);
    stopHeartbeat();
    buzzer.stop();
    await matcher.terminateOCR();
    process.exit(1);
  });
}

module.exports = {
  shouldSkipDuplicateText,
  shouldSkipDuplicateImage,
  shouldInstantReplyFollowUpImage,
};
