/**
 * OCR Test — Uses production src/matcher.js (with left-side rectangle crop)
 * on all 6 sample Uber Reserve images.
 *
 * Usage: npm run test:ocr
 */

const path = require('path');
const fs = require('fs');
const {
  initOCR,
  terminateOCR,
  extractPickupFromImage,
  isInWarangalDistrict,
} = require('../src/matcher');

const SAMPLE_DIR = path.join(
  'C:', 'Users', 'Iamaz', '.gemini', 'antigravity', 'brain',
  '17c20d20-e019-4aca-8e3b-054bd30e5ff0', '.user_uploaded'
);

const SAMPLES = [
  { file: 'media_1796050799295_15da903a.jpg', city: 'Hyderabad (Nallakunta)', shouldMatch: false },
  { file: 'media_1796050819443_59da79bd.jpg', city: 'Hyderabad (Madhapur)', shouldMatch: false },
  { file: 'media_1796050828555_aa32cf50.jpg', city: 'Poranki (AP)', shouldMatch: false },
  { file: 'media_1796050849842_a98ba372.jpg', city: 'Hyderabad (HITEC City)', shouldMatch: false },
  { file: 'media_1796050863783_631737ee.jpg', city: 'Vijayawada (AP)', shouldMatch: false },
  { file: 'media_1796050877255_cbd365f3.jpg', city: 'Shamshabad (Telangana)', shouldMatch: false },
];

const ALLOWLIST = [
  'warangal', 'hanamkonda', 'kazipet', 'subedari', 'balasamudram', 'fathimanagar'
];

async function main() {
  console.log('='.repeat(70));
  console.log('PRODUCTION OCR TEST — Left-crop + src/matcher.js');
  console.log('='.repeat(70));

  await initOCR();
  let passed = 0;
  let failed = 0;

  for (const s of SAMPLES) {
    const filePath = path.join(SAMPLE_DIR, s.file);
    if (!fs.existsSync(filePath)) {
      console.log(`❌ Missing: ${s.file}`);
      failed++;
      continue;
    }

    const base64 = fs.readFileSync(filePath).toString('base64');
    const start = Date.now();
    const res = await extractPickupFromImage(base64);
    const elapsed = Date.now() - start;

    const match = res.pickup ? isInWarangalDistrict(res.pickup, ALLOWLIST).match : false;
    const ok = match === s.shouldMatch && Boolean(res.pickup);

    console.log(`\n--- ${s.file} (${s.city}) ---`);
    console.log(`Time: ${elapsed}ms | Confidence: ${res.confidence.toFixed(1)}% | Confident: ${res.confident}`);
    console.log(`Pickup: ${res.pickup || '(none)'}`);
    console.log(ok ? `✅ PASS` : `❌ FAIL`);

    if (ok) passed++;
    else failed++;
  }

  await terminateOCR();
  console.log('\n' + '='.repeat(70));
  console.log(`RESULTS: ${passed}/${SAMPLES.length} extracted & classified accurately`);
  console.log('='.repeat(70));
}

main().catch(console.error);
