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
    args: ['--disable-blink-features=AutomationControlled'],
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
  const input = await waitForAnySelector(page, COMPOSER_SELECTORS, 3000);
  await input.click();
  await input.fill(text);
  await page.keyboard.press('Enter');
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
        contentType.startsWith('image/') &&
        response.status() === 200
      ) {
        const buffer = await response.body();
        if (buffer && buffer.length > 2000) {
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
async function extractImageFromDOM(page, dataId) {
  try {
    // Poll briefly (up to 2s) for the full-res blob: image to finish decrypting
    for (let attempt = 0; attempt < 20; attempt++) {
      const base64 = await page.evaluate((id) => {
        const msgEl = document.querySelector(`[data-id="${CSS.escape(id)}"]`);
        if (!msgEl) return null;

        // Prefer blob: images (decrypted full/preview image) with real dimensions
        const imgs = Array.from(msgEl.querySelectorAll('img[src^="blob:"]'));
        const target = imgs.find((im) => im.complete && im.naturalWidth >= 150);
        if (!target) return null;

        const canvas = document.createElement('canvas');
        canvas.width = target.naturalWidth;
        canvas.height = target.naturalHeight;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(target, 0, 0);
        const dataUrl = canvas.toDataURL('image/jpeg', 0.92);
        return dataUrl.split(',')[1] || null;
      }, dataId);

      if (base64) return base64;
      await new Promise((r) => setTimeout(r, 100));
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Inject a MutationObserver into the active chat to detect incoming messages.
 * Ignores outgoing messages (our own replies) and deduplicates by data-id.
 * @param {import('playwright').Page} page
 * @param {(msg: { dataId: string, hasImage: boolean, text: string }) => Promise<void>} onMessage
 * @returns {() => void} stop function
 */
async function watchForNewMessages(page, onMessage) {
  const seenIds = new Set();

  // Wait briefly for WhatsApp Web to finish rendering initial chat history
  await new Promise((r) => setTimeout(r, 1500));

  // Seed all existing messages so we NEVER reply to chat history on start/reload
  const initialIds = await page.evaluate(() => {
    return Array.from(document.querySelectorAll('#main [data-id]'))
      .map((el) => el.getAttribute('data-id'))
      .filter(Boolean);
  });
  for (const id of initialIds) seenIds.add(id);

  await page.evaluate(() => {
    window.__cabQueue = [];
    if (window.__cabObserver) {
      window.__cabObserver.disconnect();
    }

    const chatContainer =
      document.querySelector('#main div[role="application"]') ||
      document.querySelector('#main');

    if (!chatContainer) return;

    const extractFromNode = (root) => {
      const candidates = [];
      if (root.getAttribute && root.getAttribute('data-id')) {
        candidates.push(root);
      }
      if (root.querySelectorAll) {
        candidates.push(...root.querySelectorAll('[data-id]'));
      }

      for (const msgEl of candidates) {
        const dataId = msgEl.getAttribute('data-id');
        if (!dataId) continue;
        // Skip outgoing messages (sent by us)
        if (dataId.startsWith('true_') || msgEl.classList.contains('message-out')) {
          continue;
        }
        const hasImage = Boolean(
          msgEl.querySelector('img[src^="blob:"], img[src^="data:image"]')
        );
        const textEl = msgEl.querySelector('span.selectable-text');
        const text = textEl ? textEl.innerText : '';
        window.__cabQueue.push({ dataId, hasImage, text });
      }
    };

    const observer = new MutationObserver((mutations) => {
      for (const m of mutations) {
        for (const node of m.addedNodes) {
          if (node.nodeType === 1) {
            extractFromNode(node);
          }
        }
      }
    });

    observer.observe(chatContainer, { childList: true, subtree: true });
    window.__cabObserver = observer;
  });

  let processing = false;
  const intervalId = setInterval(async () => {
    if (processing) return;
    processing = true;
    try {
      const queued = await page.evaluate(() => {
        if (!window.__cabQueue || window.__cabQueue.length === 0) return [];
        return window.__cabQueue.splice(0);
      });

      for (const msg of queued) {
        if (!msg.dataId || seenIds.has(msg.dataId)) continue;
        // Don't mark empty shell nodes as seen before their img/text child renders
        if (!msg.hasImage && (!msg.text || !msg.text.trim())) continue;
        seenIds.add(msg.dataId);
        await onMessage(msg);
      }
    } catch {
      // Page may be navigating or temporarily unavailable
    } finally {
      processing = false;
    }
  }, 250);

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
  watchForNewMessages,
  isDisconnected,
};
