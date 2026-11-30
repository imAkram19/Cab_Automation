/**
 * Unit tests for src/matcher.js — pickup-only allowlist & text parsing.
 * Run: npm run test:matcher
 */

const assert = require('assert');
const {
  isInWarangalDistrict,
  matchTextMessage,
  extractPickupFromOCRText,
} = require('../src/matcher');

const ALLOWLIST = [
  'warangal',
  'hanamkonda',
  'kazipet',
  'subedari',
  'balasamudram',
  'fathimanagar',
];

const cases = [
  // Positive cases (pickup in Warangal district)
  {
    name: 'Text: Hanamkonda pickup -> MATCH',
    fn: () => matchTextMessage('Hanamkonda, Warangal, Telangana 506001, India\nMadhapur, Hyderabad', ALLOWLIST).match,
    expected: true,
  },
  {
    name: 'Text: Kazipet pickup -> MATCH',
    fn: () => matchTextMessage('Kazipet Railway Station, Telangana\nShamshabad Airport', ALLOWLIST).match,
    expected: true,
  },
  {
    name: 'Text: Subedari pickup -> MATCH',
    fn: () => matchTextMessage('Subedari, Telangana\nVijayawada, AP', ALLOWLIST).match,
    expected: true,
  },
  // Negative cases (must NOT false-positive!)
  {
    name: 'Text: Hyderabad pickup, Warangal DROP-OFF -> SKIP',
    fn: () => matchTextMessage('Madhapur, Hyderabad, Telangana 500081, India\nHanamkonda, Warangal, Telangana', ALLOWLIST).match,
    expected: false,
  },
  {
    name: 'Text: Single line Hyderabad to Warangal -> SKIP (first line is pickup? Wait: check behavior)',
    fn: () => isInWarangalDistrict('Plot No:451, Madhapur, Hyderabad, Telangana 500081, India', ALLOWLIST).match,
    expected: false,
  },
  {
    name: 'Text: Shamshabad pickup -> SKIP',
    fn: () => matchTextMessage('Shamshabad, Gollapalle Khurd, Telangana 500108, India\nKalaburagi, Karnataka', ALLOWLIST).match,
    expected: false,
  },
  {
    name: 'Text: Vijayawada pickup -> SKIP',
    fn: () => matchTextMessage('14-11-35, Achuta Ramaiah St, Hanumanpet, Vijayawada, AP\nVisakhapatnam', ALLOWLIST).match,
    expected: false,
  },
  {
    name: 'OCR text parser: tolerates "inda" typo on Sample 4',
    fn: () => {
      const sampleOcr = [
        'Reservation Request',
        '3,750.72, Sedan Intercity - 0% tax',
        'SMR Vinay Prangan, HUDA Techno Enclave, HITEC City, Hyderabad,',
        'Telangana s000al. nda , 2',
        'FC7P+GRC, Macherla Rural, Andhra Pradesh',
      ].join('\n');
      const pickup = extractPickupFromOCRText(sampleOcr);
      return Boolean(pickup) && pickup.toLowerCase().includes('hitec city');
    },
    expected: true,
  },
];

let passed = 0;
let failed = 0;

for (const tc of cases) {
  const actual = tc.fn();
  if (actual === tc.expected) {
    console.log(`✅ PASS: ${tc.name}`);
    passed++;
  } else {
    console.error(`❌ FAIL: ${tc.name} (expected ${tc.expected}, got ${actual})`);
    failed++;
  }
}

console.log(`\nResults: ${passed}/${cases.length} passed, ${failed} failed.`);
assert.strictEqual(failed, 0, `${failed} test(s) failed`);
