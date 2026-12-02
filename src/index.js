/**
 * Cab Automation — Main Entry Point
 * Launches WhatsApp Web, monitors the configured group, matches pickup
 * locations in Warangal district, and auto-replies immediately.
 */

require('dotenv').config();

const monitor = require('./monitor');
const matcher = require('./matcher');
const responder = require('./responder');
const config = require('../config.json');

let lastReplyTime = 0;
let paused = false;

function setupKeyboardControls() {
  if (!process.stdin.isTTY) return;
  process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdin.on('data', async (key) => {
    const ch = key.toString().toLowerCase();
    if (ch === 'p') {
      paused = !paused;
      console.log(
        paused ? '\n⏸️  PAUSED — press P to resume' : '\n▶️  RESUMED — monitoring'
      );
    } else if (key.toString() === '\u0003') {
      console.log('\n👋 Shutting down...');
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
  console.log('Press P to pause/resume. Ctrl+C to exit.\n');
  console.log('🔍 Watching for incoming rides...\n');

  // 5. Watch for new messages (event-driven via MutationObserver)
  const handleIncomingMessage = async (msg) => {
    if (paused) return;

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
      console.log('🖼️  Image detected — extracting...');

      // Try network buffer first, then DOM blob fallback
      const tRetrieve = Date.now();
      let imageBase64 = monitor.getLatestInterceptedImage(imageBuffer);
      if (!imageBase64) {
        imageBase64 = await monitor.extractImageFromDOM(page, msg.dataId);
      }
      const retrieveMs = Date.now() - tRetrieve;

      if (!imageBase64) {
        console.log(`⚠️  Could not retrieve image [${retrieveMs}ms] — skipping`);
        responder.handleUncertain(
          page,
          monitor,
          { type: 'image', error: 'retrieval_failed', retrieveMs },
          config
        );
        return;
      }

      // Local OCR first
      const tOcr = Date.now();
      const ocrResult = await matcher.extractPickupFromImage(imageBase64);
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
        const geminiResult = await matcher.geminiExtractPickup(imageBase64);
        if (geminiResult.confident) {
          pickup = geminiResult.pickup;
          confident = true;
          source = 'gemini';
          console.log(`   📍 Gemini pickup: "${pickup}"`);
        }
      } else {
        console.log(
          `   ⚠️  OCR uncertain (conf: ${ocrResult.confidence.toFixed(0)}%, get: ${retrieveMs}ms, ocr: ${ocrMs}ms)`
        );
      }

      if (!confident || !pickup) {
        console.log('   ⚠️  Uncertain pickup — skipping & notifying father');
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
        console.log(
          `💬 Text MATCH (${result.keyword}): "${result.pickup}" — replying! [${elapsed}ms]`
        );
        lastReplyTime = Date.now();
        await responder.handleMatch(
          page,
          monitor,
          {
            type: 'text',
            pickup: result.pickup,
            keyword: result.keyword,
            responseTimeMs: elapsed,
          },
          config
        );
      }
    }
  };

  let stopWatching = await monitor.watchForNewMessages(
    page,
    handleIncomingMessage,
    config.groupName
  );

  // 6. Periodic connection health check (every 30s)
  setInterval(async () => {
    const disconnected = await monitor.isDisconnected(page);
    if (disconnected) {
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
        console.log('✅ Reconnected and back in group');
      } catch (err) {
        console.error('❌ Reconnect failed:', err.message);
      }
    }
  }, 30000);

  // Keep process alive until closed
  context.on('close', async () => {
    stopWatching();
    await matcher.terminateOCR();
    process.exit(0);
  });
}

main().catch(async (err) => {
  console.error('Fatal error:', err);
  await matcher.terminateOCR();
  process.exit(1);
});
