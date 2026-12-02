/**
 * Matcher — Local OCR (Tesseract.js), Gemini fallback, text parsing,
 * and strict pickup-only allowlist matching.
 */

const Tesseract = require('tesseract.js');

let worker = null;

const WARMUP_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64'
);

/**
 * Initialize and warm up the Tesseract OCR worker.
 */
async function initOCR() {
  if (worker) return worker;
  worker = await Tesseract.createWorker('eng');
  // Pre-warm WASM/LSTM pipeline so the first real ride screenshot is fast
  await worker.recognize(WARMUP_PNG);
  return worker;
}

/**
 * Cleanly shut down the Tesseract worker.
 */
async function terminateOCR() {
  if (worker) {
    await worker.terminate();
    worker = null;
  }
}

/**
 * Parse width and height from a PNG or JPEG buffer (zero dependencies).
 * Returns null if format is unrecognized.
 * @param {Buffer} buf
 * @returns {{ width: number, height: number } | null}
 */
function getImageDimensions(buf) {
  if (!buf || buf.length < 24) return null;

  // PNG: 89 50 4E 47 0D 0A 1A 0A, IHDR at offset 16
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return {
      width: buf.readUInt32BE(16),
      height: buf.readUInt32BE(20),
    };
  }

  // JPEG: FF D8
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let offset = 2;
    while (offset + 4 < buf.length) {
      if (buf[offset] !== 0xff) break;
      const marker = buf[offset + 1];
      // SOF0..SOF3, SOF5..SOF7, SOF9..SOF11, SOF13..SOF15
      if (
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf)
      ) {
        if (offset + 8 < buf.length) {
          return {
            height: buf.readUInt16BE(offset + 5),
            width: buf.readUInt16BE(offset + 7),
          };
        }
        break;
      }
      const segmentLen = buf.readUInt16BE(offset + 2);
      if (segmentLen < 2) break;
      offset += 2 + segmentLen;
    }
  }

  return null;
}

/**
 * Extract the pickup address from raw OCR text of an Uber Reserve screenshot.
 * Only looks at the FIRST address block (before the drop-off address).
 * @param {string} ocrText
 * @returns {string | null}
 */
function extractPickupFromOCRText(ocrText) {
  if (!ocrText) return null;
  const lines = ocrText
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

  const isHeaderLine = (line) => {
    const l = line.toLowerCase();
    return (
      l.includes('reservation') ||
      l.includes('intercity') ||
      l.includes('uber') ||
      l.includes('cash') ||
      l.includes('round trip') ||
      l.includes('gmt') ||
      l.includes('tax') ||
      /^[\u20b9$₹¥%]?\s*\d[\d,]*\.\d{2}/.test(l) ||
      /^(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\s+\d/i.test(l)
    );
  };

  // End-of-address markers (tolerates minor OCR typos like "inda", "nda", "telangans")
  const isAddressEndLine = (line) => {
    const l = line.toLowerCase();
    return (
      /\bi?ndi?a\b/.test(l) ||
      /\b50\d{4}\b/.test(l) ||
      /\b5[123]\d{4}\b/.test(l) ||
      /\b(telangana|telangans|andhra pradesh|karnataka|maharashtra|tamil nadu)\b/.test(l)
    );
  };

  const endLineIndices = [];
  for (let i = 0; i < lines.length; i++) {
    if (isAddressEndLine(lines[i])) {
      endLineIndices.push(i);
    }
  }

  // On an Uber Reserve card, both pickup and drop-off have address-end lines.
  // If only 1 address block was read (e.g. pickup was highlighted/obscured),
  // return null so we fall back to Gemini instead of mistaking drop-off for pickup.
  const hasUberCardHeader = lines.some((l) =>
    /\b(uber|intercity|reservation)\b/i.test(l)
  );
  if (hasUberCardHeader && endLineIndices.length < 2) {
    return null;
  }

  if (endLineIndices.length > 0) {
    const i = endLineIndices[0];
    const addressLines = [lines[i]];
    for (let j = i - 1; j >= 0; j--) {
      if (isHeaderLine(lines[j])) break;
      // Stop if we hit a very short noise token above a blank-like gap or bullet
      addressLines.unshift(lines[j]);
      // Pickup addresses in Uber Reserve are 1–3 lines
      if (addressLines.length >= 3) break;
    }
    return addressLines.join(', ').replace(/\s+/g, ' ').trim();
  }

  return null;
}

/**
 * Run local Tesseract OCR on a base64-encoded image.
 * Crops to the left 62% of the image when dimensions are known so the
 * map widget on the right side does not pollute OCR text or confidence.
 * @param {string} imageBase64
 * @returns {Promise<{ confident: boolean, pickup: string | null, text: string, confidence: number }>}
 */
async function extractPickupFromImage(imageBase64) {
  if (!worker) {
    await initOCR();
  }

  const buffer = Buffer.from(imageBase64, 'base64');
  const dims = getImageDimensions(buffer);

  const recognizeOpts = {};
  if (dims && dims.width > 200 && dims.height > 100) {
    if (dims.width > dims.height) {
      // Landscape Uber Reserve card: skip top price bar, bottom distance bar, and right map
      recognizeOpts.rectangle = {
        top: Math.floor(dims.height * 0.10),
        left: 0,
        width: Math.floor(dims.width * 0.58),
        height: Math.floor(dims.height * 0.78),
      };
    } else {
      // Portrait screenshot: keep full height, crop out right map widget
      recognizeOpts.rectangle = {
        top: 0,
        left: 0,
        width: Math.floor(dims.width * 0.62),
        height: dims.height,
      };
    }
  }

  const { data } = await worker.recognize(buffer, recognizeOpts);
  const fullText = data.text || '';
  const confidence = data.confidence || 0;
  const pickup = extractPickupFromOCRText(fullText);

  return {
    confident: Boolean(pickup) && confidence >= 55,
    pickup,
    text: fullText,
    confidence,
  };
}

/**
 * Optional Gemini 2.0 Flash fallback when local OCR is uncertain.
 * Requires GEMINI_API_KEY in environment.
 * @param {string} imageBase64
 * @returns {Promise<{ confident: boolean, pickup?: string, error?: string }>}
 */
async function geminiExtractPickup(imageBase64) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey === 'your_gemini_api_key_here') {
    return { confident: false, error: 'No GEMINI_API_KEY configured' };
  }

  try {
    const response = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${apiKey}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [
            {
              parts: [
                {
                  text: 'This is an Uber Reserve screenshot. Reply with ONLY the pickup address (the first address marked with a filled circle). Nothing else.',
                },
                {
                  inlineData: {
                    mimeType: 'image/jpeg',
                    data: imageBase64,
                  },
                },
              ],
            },
          ],
          generationConfig: {
            maxOutputTokens: 80,
            temperature: 0,
          },
        }),
        signal: AbortSignal.timeout(5000),
      }
    );

    if (!response.ok) {
      return { confident: false, error: `HTTP ${response.status}` };
    }

    const data = await response.json();
    const pickup = data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
    if (!pickup) {
      return { confident: false, error: 'Empty Gemini response' };
    }
    return { confident: true, pickup };
  } catch (err) {
    return { confident: false, error: err.message };
  }
}

/**
 * Check if an extracted pickup address matches the configured allowlist.
 * Never checks drop-off or full message text.
 * @param {string} pickupAddress
 * @param {string[]} allowlist
 * @returns {{ match: boolean, keyword?: string }}
 */
function isInWarangalDistrict(pickupAddress, allowlist) {
  if (!pickupAddress || !Array.isArray(allowlist)) {
    return { match: false };
  }
  const lower = pickupAddress.toLowerCase();
  for (const keyword of allowlist) {
    const kw = keyword.trim().toLowerCase();
    if (kw && lower.includes(kw)) {
      return { match: true, keyword: kw };
    }
  }
  return { match: false };
}

/**
 * Match a plain-text ride message against the allowlist.
 * Strictly checks ONLY the first non-empty line (the pickup address)
 * so a destination like "Hyderabad to Warangal" is never matched.
 * @param {string} text
 * @param {string[]} allowlist
 * @returns {{ match: boolean, pickup?: string, keyword?: string, reason?: string }}
 */
function matchTextMessage(text, allowlist) {
  if (!text) return { match: false, reason: 'empty' };

  const lines = text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

  if (lines.length === 0) return { match: false, reason: 'empty' };

  const pickupLine = lines[0];
  const result = isInWarangalDistrict(pickupLine, allowlist);
  if (result.match) {
    return { match: true, pickup: pickupLine, keyword: result.keyword };
  }

  return { match: false, pickup: pickupLine };
}

module.exports = {
  initOCR,
  terminateOCR,
  getImageDimensions,
  extractPickupFromOCRText,
  extractPickupFromImage,
  geminiExtractPickup,
  isInWarangalDistrict,
  matchTextMessage,
};
