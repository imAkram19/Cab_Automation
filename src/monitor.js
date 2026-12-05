/**
 * Monitor — WhatsApp Web browser automation via Playwright.
 * Handles persistent login, group navigation, event-driven message detection,
 * network-level image interception (with DOM fallback), and sending messages.
 */

const path = require('path');
const { chromium } = require('playwright');

const AUTH_DIR = path.join(__dirname, '..', 'auth', 'session');

/**
 * Launch Chromium with a persistent profile so WhatsApp Web login survives restarts.
 */
async function launchWhatsApp() {
  const context = await chromium.launchPersistentContext(AUTH_DIR, {
    headless: false,
    viewport: { width: 1280, height: 800 },
    args: [
      '--disable-blink-features=AutomationControlled',
      '--disable-background-timer-throttling',
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      '--disable-features=CalculateNativeWinOcclusion',
    ],
  });

  const page = context.pages()[0] || (await context.newPage());
  await page.goto('https://web.whatsapp.com', { waitUntil: 'domcontentloaded' });
  return { context, page };
}

const SEARCH_SELECTORS = [
  'div[contenteditable="true"][data-tab="3"]',
  'div[role="textbox"][aria-label*="Search"]',
  'div[contenteditable="true"][aria-label*="Search"]',
  'input[aria-label*="Search"]',
  '[aria-label="Search input textbox"]',
];

const COMPOSER_SELECTORS = [
  'footer div[contenteditable="true"][data-tab="10"]',
  'footer div[contenteditable="true"][role="textbox"]',
  'footer div[contenteditable="true"]',
];

/**
 * Wait for any selector from a list to become visible.
 * @param {import('playwright').Page} page
 * @param {string[]} selectors
 * @param {number} timeout
 */
async function waitForAnySelector(page, selectors, timeout = 10000) {
  const combined = selectors.join(', ');
  return page.waitForSelector(combined, { state: 'visible', timeout });
}

/**
 * Wait until WhatsApp Web's main UI (sidebar / chat list) is loaded.
 * Allows up to 2 minutes on first run for QR code scanning.
 * @param {import('playwright').Page} page
 */
async function waitForWhatsAppReady(page) {
  await waitForAnySelector(
    page,
    ['#pane-side', 'div[aria-label="Chat list"]', ...SEARCH_SELECTORS],
    120000
  );
}

/**
 * Navigate to a specific WhatsApp chat or group by exact title.
 * @param {import('playwright').Page} page
 * @param {string} chatName
 */
async function navigateToChat(page, chatName) {
  // Fast path: if chat is already visible in the sidebar, click it directly
  const visibleChat = await page.$(`span[title="${chatName}"]`);
  if (visibleChat && (await visibleChat.isVisible())) {
    await visibleChat.click();
    await waitForAnySelector(page, COMPOSER_SELECTORS, 10000);
    return;
  }

  const search = await waitForAnySelector(page, SEARCH_SELECTORS, 10000);
  await search.click();
  await page.keyboard.press('Control+A');
  await page.keyboard.press('Backspace');
  await search.fill(chatName);

  const chatEntry = await page.waitForSelector(`span[title="${chatName}"]`, {
    state: 'visible',
    timeout: 10000,
  });
  await chatEntry.click();

  // Wait for message composer in the opened chat
  await waitForAnySelector(page, COMPOSER_SELECTORS, 10000);
}

/**
 * Send a text message in the currently open WhatsApp chat.
 * @param {import('playwright').Page} page
 * @param {string} text
 */
async function sendGroupMessage(page, text) {
  const input =
    (await page.$(COMPOSER_SELECTORS.join(', '))) ||
    (await waitForAnySelector(page, COMPOSER_SELECTORS, 3000));
  await input.click();
  await page.keyboard.insertText(text);
  await page.keyboard.press('Enter');

  // Verify composer cleared; if Enter didn't submit, click the Send button
  const stillHasText = await input.evaluate((el) => (el.innerText || '').trim().length > 0).catch(() => false);
  if (stillHasText) {
    const sendBtn = await page.$('button[aria-label="Send"], span[data-icon="send"]');
    if (sendBtn) await sendBtn.click();
  }
}

/**
 * Intercept full-resolution image responses at the network level so we don't
 * have to click thumbnails or disrupt the chat UI.
 * @param {import('playwright').Page} page
 * @returns {Map<string, { base64: string, timestamp: number }>}
 */
function setupImageInterception(page) {
  const imageBuffer = new Map();

  page.on('response', async (response) => {
    try {
      const url = response.url();
      const contentType = response.headers()['content-type'] || '';
      if (
        (url.includes('mmg.whatsapp.net') || url.includes('media')) &&
        !url.includes('pps.whatsapp.net') &&
        contentType.startsWith('image/') &&
        response.status() === 200
      ) {
        const buffer = await response.body();
        // Skip small avatars/thumbnails (< 25KB) so they never pollute ride screenshot buffer
        if (buffer && buffer.length > 25000) {
          imageBuffer.set(url, {
            base64: buffer.toString('base64'),
            timestamp: Date.now(),
          });

          // Evict entries older than 60 seconds
          const now = Date.now();
          for (const [key, val] of imageBuffer) {
            if (now - val.timestamp > 60000) {
              imageBuffer.delete(key);
            }
          }
        }
      }
    } catch {
      // Ignore transient response-body errors
    }
  });

  return imageBuffer;
}

/**
 * Pop the most recently intercepted image from the buffer (if within maxAgeMs).
 * @param {Map<string, { base64: string, timestamp: number }>} imageBuffer
 * @param {number} maxAgeMs
 * @returns {string | null}
 */
function getLatestInterceptedImage(imageBuffer, maxAgeMs = 15000) {
  let latestKey = null;
  let latestTime = 0;
  const now = Date.now();

  for (const [key, val] of imageBuffer) {
    if (now - val.timestamp <= maxAgeMs && val.timestamp > latestTime) {
      latestTime = val.timestamp;
      latestKey = key;
    }
  }

  if (!latestKey) return null;
  const entry = imageBuffer.get(latestKey);
  imageBuffer.delete(latestKey);
  return entry.base64;
}

/**
 * Fallback: extract image bytes directly from the DOM's decrypted blob: <img>
 * inside a message using an offscreen canvas (instant, no fetch hang).
 * Waits briefly if WhatsApp is still decrypting the full-res blob image.
 * @param {import('playwright').Page} page
 * @param {string} dataId
 * @returns {Promise<string | null>}
 */
/**
 * Extract up to 3 candidate image base64 strings from a message's DOM,
 * targeting chat media containers and excluding profile avatars/icons.
 * Waits briefly if WhatsApp is still decrypting the full-res blob image.
 * @param {import('playwright').Page} page
 * @param {string} dataId
 * @returns {Promise<string[]>}
 */
async function extractImageCandidatesFromDOM(page, dataId) {
  try {
    // Poll briefly (up to ~2s) for the full-res blob: image to finish decrypting.
    // Prefer >= 300px wide media-container images first; fall back to >= 150px after 1.2s.
    for (let attempt = 0; attempt < 65; attempt++) {
      const minWidth = attempt < 40 ? 300 : 150;
      const candidates = await page.evaluate(
        ({ id, minW }) => {
          const msgEl = document.querySelector(`[data-id="${CSS.escape(id)}"]`);
          if (!msgEl) return [];

          const isAvatar = (im) => {
            const src = im.getAttribute('src') || '';
            if (src.includes('pps.whatsapp.net')) return true;
            if (im.closest('[data-testid="default-user"], [data-testid="avatar"]')) return true;
            // Small square icons/avatars
            if (im.naturalWidth <= 120 && im.naturalHeight <= 120) return true;
            return false;
          };

          const mediaImgs = Array.from(
            msgEl.querySelectorAll(
              'div[aria-label*="Open picture"] img[src^="blob:"], div[role="button"] img[src^="blob:"], img[src^="blob:"], img[src^="data:image"]'
            )
          );

          const seenEls = new Set();
          const ranked = [];
          for (const im of mediaImgs) {
            if (seenEls.has(im)) continue;
            seenEls.add(im);
            if (!im.complete || im.naturalWidth < minW || isAvatar(im)) continue;
            const inMediaContainer = Boolean(
              im.closest('div[aria-label*="Open picture"], div[role="button"]')
            );
            ranked.push({
              im,
              score: (inMediaContainer ? 1e9 : 0) + im.naturalWidth * im.naturalHeight,
            });
          }

          if (ranked.length === 0) return [];
          ranked.sort((a, b) => b.score - a.score);

          const out = [];
          const seenB64 = new Set();
          for (const item of ranked.slice(0, 3)) {
            try {
              const canvas = document.createElement('canvas');
              canvas.width = item.im.naturalWidth;
              canvas.height = item.im.naturalHeight;
              const ctx = canvas.getContext('2d');
              ctx.drawImage(item.im, 0, 0);
              const dataUrl = canvas.toDataURL('image/jpeg', 0.92);
              const b64 = dataUrl.split(',')[1];
              if (b64 && !seenB64.has(b64)) {
                seenB64.add(b64);
                out.push(b64);
              }
            } catch {
              // Ignore tainted/unreadable canvas
            }
          }
          return out;
        },
        { id: dataId, minW: minWidth }
      );

      if (candidates.length > 0) return candidates;
      await new Promise((r) => setTimeout(r, 30));
    }
    return [];
  } catch {
    return [];
  }
}

/**
 * Backwards-compatible helper returning the best DOM image candidate.
 * @param {import('playwright').Page} page
 * @param {string} dataId
 * @returns {Promise<string | null>}
 */
async function extractImageFromDOM(page, dataId) {
  const candidates = await extractImageCandidatesFromDOM(page, dataId);
  return candidates[0] || null;
}

/**
 * Fast fallback: capture the rendered media element directly via Playwright screenshot.
 * Useful if canvas extraction fails or returns an unreadable blob.
 * @param {import('playwright').Page} page
 * @param {string} dataId
 * @returns {Promise<string | null>}
 */
async function captureMediaScreenshot(page, dataId) {
  try {
    const escapedId = dataId.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    const mediaLoc = page
      .locator(
        `[data-id="${escapedId}"] div[aria-label*="Open picture"], [data-id="${escapedId}"] div[role="button"]:has(img[src^="blob:"])`
      )
      .first();
    if ((await mediaLoc.count()) === 0) return null;
    const buf = await mediaLoc.screenshot({ type: 'jpeg', quality: 90, timeout: 1000 });
    return buf ? buf.toString('base64') : null;
  } catch {
    return null;
  }
}

/**
 * Check if a message sender matches the configured allowedSenders list.
 * Empty/missing allowedSenders allows all senders.
 * @param {string} sender
 * @param {string[]} allowedSenders
 * @returns {boolean}
 */
function isSenderAllowed(sender, allowedSenders) {
  if (!Array.isArray(allowedSenders) || allowedSenders.length === 0) {
    return true;
  }
  const normalizedList = allowedSenders
    .map((s) => String(s || '').trim())
    .filter(Boolean);
  if (normalizedList.length === 0) return true;
  if (!sender) return false;

  const senderLower = sender.toLowerCase();
  const senderDigits = sender.replace(/\D/g, '');

  for (const allowed of normalizedList) {
    const allowedLower = allowed.toLowerCase();
    if (senderLower.includes(allowedLower)) return true;

    const allowedDigits = allowed.replace(/\D/g, '');
    if (
      allowedDigits.length >= 7 &&
      senderDigits.length >= 7 &&
      (senderDigits.endsWith(allowedDigits) || allowedDigits.endsWith(senderDigits))
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Parse a time string ("11:35 pm", "23:35") into a local timestamp (ms) relative to nowMs.
 * @param {string} timeStr
 * @param {number} nowMs
 * @returns {number | null}
 */
function parseTimeStringToMs(timeStr, nowMs) {
  if (!timeStr) return null;
  const m = timeStr.trim().match(/^(\d{1,2}):(\d{2})(?:\s*([ap]m))?$/i);
  if (!m) return null;

  let hours = parseInt(m[1], 10);
  const minutes = parseInt(m[2], 10);
  const meridiem = m[3] ? m[3].toLowerCase() : null;

  if (meridiem === 'pm' && hours < 12) hours += 12;
  if (meridiem === 'am' && hours === 12) hours = 0;
  if (hours > 23 || minutes > 59) return null;

  const d = new Date(nowMs);
  d.setHours(hours, minutes, 0, 0);
  // If parsed time is > 5 minutes in the future, it belongs to yesterday (midnight wrap)
  if (d.getTime() > nowMs + 5 * 60 * 1000) {
    d.setDate(d.getDate() - 1);
  }
  return d.getTime();
}

/**
 * Determine whether a detected message is an older/unread message from before
 * monitoring started (grace window: 90 seconds before watchStartTime).
 * @param {{ prePlainText?: string, timeText?: string }} msg
 * @param {number} watchStartTime
 * @param {number} [nowMs]
 * @returns {boolean}
 */
function isHistoricalMessage(msg, watchStartTime, nowMs = Date.now()) {
  const graceMs = 90 * 1000;

  if (msg.prePlainText) {
    // Format: "[23:35, 30/11/2026] Sender: " or "[11:35 PM, 11/30/2026] Sender: "
    const match = msg.prePlainText.match(/^\[([^,\]]+),\s*([^\]]+)\]/);
    if (match) {
      const timePart = match[1].trim();
      const datePart = match[2].trim();
      const dateNums = datePart.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})$/);
      const timeMs = parseTimeStringToMs(timePart, nowMs);

      if (dateNums && timeMs !== null) {
        const a = parseInt(dateNums[1], 10);
        const b = parseInt(dateNums[2], 10);
        let year = parseInt(dateNums[3], 10);
        if (year < 100) year += 2000;

        const nowDate = new Date(nowMs);
        const todayDay = nowDate.getDate();
        const todayMonth = nowDate.getMonth() + 1;
        const todayYear = nowDate.getFullYear();

        const isToday =
          year === todayYear &&
          ((a === todayDay && b === todayMonth) || (a === todayMonth && b === todayDay));

        if (!isToday) return true;
        return timeMs < watchStartTime - graceMs;
      }
    }
  }

  if (msg.timeText) {
    const timeMs = parseTimeStringToMs(msg.timeText, nowMs);
    if (timeMs !== null && timeMs < watchStartTime - graceMs) {
      return true;
    }
  }

  return false;
}

/**
 * Wait for WhatsApp Web's initial chat history & unread messages to finish
 * rendering/syncing, and scroll to the bottom so unread messages are loaded.
 * @param {import('playwright').Page} page
 */
async function waitForChatToSettle(page) {
  // If WhatsApp opened at the "X UNREAD MESSAGES" divider, click "Scroll to bottom"
  try {
    const scrollBtn = await page.$(
      'div[aria-label="Scroll to bottom"], button[aria-label="Scroll to bottom"]'
    );
    if (scrollBtn && (await scrollBtn.isVisible())) {
      await scrollBtn.click();
      await new Promise((r) => setTimeout(r, 500));
    }
  } catch {
    // Ignore if scroll button is not present
  }

  let lastCount = -1;
  let stableChecks = 0;
  const maxWaitMs = 6000;
  const pollMs = 400;
  const start = Date.now();

  while (Date.now() - start < maxWaitMs) {
    const count = await page.evaluate(
      () => document.querySelectorAll('#main [data-id]').length
    );
    if (count === lastCount && count > 0) {
      stableChecks++;
      if (stableChecks >= 4) break; // Stable for ~1.6s
    } else {
      lastCount = count;
      stableChecks = 0;
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
}

const monitorHealth = {
  lastPollOkAt: Date.now(),
  lastPollDurationMs: 0,
  consecutivePollErrors: 0,
  inExpectedChat: true,
};

function getMonitorHealth() {
  return { ...monitorHealth };
}

/**
 * Poll the active chat for new incoming messages at the bottom of #main.
 * Ignores outgoing messages (our own replies), historical/unread messages,
 * and deduplicates by data-id.
 * @param {import('playwright').Page} page
 * @param {(msg: { dataId: string, hasImage: boolean, text: string }) => Promise<void>} onMessage
 * @param {string} [expectedChatName]
 * @returns {Promise<() => void>} stop function
 */
async function watchForNewMessages(page, onMessage, expectedChatName = '') {
  const seenIds = new Set();

  // Wait for initial chat history & unread messages to finish syncing/rendering
  await waitForChatToSettle(page);

  // Seed all existing messages so we NEVER reply to chat history on start/reload
  const initialIds = await page.evaluate(() => {
    return Array.from(document.querySelectorAll('#main [data-id]'))
      .map((el) => el.getAttribute('data-id'))
      .filter(Boolean);
  });
  for (const id of initialIds) seenIds.add(id);

  const watchStartTime = Date.now();
  monitorHealth.lastPollOkAt = Date.now();
  monitorHealth.consecutivePollErrors = 0;

  let processing = false;
  const intervalId = setInterval(async () => {
    if (processing) return;
    processing = true;
    const pollStart = Date.now();
    try {
      const scan = await page.evaluate(
        ({ knownIds, chatName }) => {
          const mainEl = document.querySelector('#main');
          if (!mainEl) return { inExpectedChat: false, messages: [] };

          if (chatName) {
            const header = mainEl.querySelector('header');
            if (header) {
              const hasExactTitle = Array.from(header.querySelectorAll('[title]')).some(
                (el) => el.getAttribute('title') === chatName
              );
              const headerText = header.innerText || '';
              if (!hasExactTitle && !headerText.includes(chatName)) {
                return { inExpectedChat: false, messages: [] };
              }
            }
          }

          const knownSet = new Set(knownIds);
          const allMsgs = Array.from(mainEl.querySelectorAll('[data-id]'));
          const tailStart = Math.max(0, allMsgs.length - 15);
          const results = [];

          const getTimeText = (msgEl) => {
            const spans = Array.from(msgEl.querySelectorAll('span'));
            for (let i = spans.length - 1; i >= 0; i--) {
              const t = (spans[i].innerText || '').trim();
              if (/^\d{1,2}:\d{2}(?:\s*[ap]m)?$/i.test(t)) {
                return t;
              }
            }
            return '';
          };

          for (let idx = tailStart; idx < allMsgs.length; idx++) {
            const msgEl = allMsgs[idx];
            const dataId = msgEl.getAttribute('data-id');
            if (!dataId || knownSet.has(dataId)) continue;

            // Skip outgoing messages (sent by us)
            if (dataId.startsWith('true_') || msgEl.classList.contains('message-out')) {
              continue;
            }

            const hasImage = Array.from(
              msgEl.querySelectorAll('img[src^="blob:"], img[src^="data:image"]')
            ).some((im) => {
              const w = im.naturalWidth || im.clientWidth || 0;
              return w === 0 || w >= 100;
            });
            const textEl = msgEl.querySelector('span.selectable-text');
            const text = textEl ? textEl.innerText : '';

            // Don't return empty shell nodes before their img/text child renders
            if (!hasImage && (!text || !text.trim())) continue;

            let insertedAboveSeen = false;
            for (let j = idx + 1; j < allMsgs.length; j++) {
              const nextId = allMsgs[j].getAttribute('data-id');
              if (nextId && knownSet.has(nextId)) {
                insertedAboveSeen = true;
                break;
              }
            }

            const prePlainEl = msgEl.querySelector('[data-pre-plain-text]');
            const prePlainText = prePlainEl
              ? prePlainEl.getAttribute('data-pre-plain-text') || ''
              : '';
            let sender = '';
            if (prePlainText) {
              const sm = prePlainText.match(/^\[[^\]]+\]\s*([^:]+):/);
              if (sm) sender = sm[1].trim();
            }
            if (!sender) {
              const authorEl = msgEl.querySelector('span[dir="auto"][aria-label]');
              if (authorEl) sender = (authorEl.innerText || '').trim();
            }
            const timeText = getTimeText(msgEl);

            results.push({
              dataId,
              hasImage,
              text,
              sender,
              prePlainText,
              timeText,
              insertedAboveSeen,
            });
          }

          return { inExpectedChat: true, messages: results };
        },
        { knownIds: Array.from(seenIds), chatName: expectedChatName }
      );

      monitorHealth.lastPollOkAt = Date.now();
      monitorHealth.lastPollDurationMs = monitorHealth.lastPollOkAt - pollStart;
      monitorHealth.consecutivePollErrors = 0;
      monitorHealth.inExpectedChat = scan.inExpectedChat;

      for (const msg of scan.messages) {
        if (!msg.dataId || seenIds.has(msg.dataId)) continue;
        seenIds.add(msg.dataId);

        if (msg.insertedAboveSeen || isHistoricalMessage(msg, watchStartTime)) {
          continue;
        }

        // Process concurrently so slow OCR/Gemini calls never block fast text matches
        Promise.resolve(onMessage(msg)).catch((err) => {
          console.error('Message handler error:', err.message);
        });
      }
    } catch {
      monitorHealth.consecutivePollErrors++;
    } finally {
      processing = false;
    }
  }, 50);

  return () => clearInterval(intervalId);
}

/**
 * Check if WhatsApp Web shows a disconnection banner.
 * @param {import('playwright').Page} page
 * @returns {Promise<boolean>} true if disconnected
 */
async function isDisconnected(page) {
  try {
    return await page.evaluate(() => {
      const bodyText = document.body?.innerText || '';
      return (
        bodyText.includes('Phone not connected') ||
        bodyText.includes('Computer not connected') ||
        bodyText.includes('Trying to reach phone')
      );
    });
  } catch {
    return true;
  }
}

module.exports = {
  launchWhatsApp,
  waitForWhatsAppReady,
  navigateToChat,
  sendGroupMessage,
  setupImageInterception,
  getLatestInterceptedImage,
  extractImageFromDOM,
  extractImageCandidatesFromDOM,
  captureMediaScreenshot,
  isSenderAllowed,
  watchForNewMessages,
  isDisconnected,
  isHistoricalMessage,
  getMonitorHealth,
};
