/**
 * Append-only JSONL logger for detected rides and actions.
 */

const fs = require('fs');
const path = require('path');

const LOG_DIR = path.join(__dirname, '..', 'logs');
const LOG_FILE = path.join(LOG_DIR, 'rides.jsonl');

/**
 * Append a single ride event object as a JSON line to logs/rides.jsonl.
 * @param {object} entry
 */
function log(entry) {
  if (!fs.existsSync(LOG_DIR)) {
    fs.mkdirSync(LOG_DIR, { recursive: true });
  }
  const record = {
    timestamp: new Date().toISOString(),
    ...entry,
  };
  fs.appendFileSync(LOG_FILE, JSON.stringify(record) + '\n', 'utf8');
}

module.exports = {
  log,
  LOG_FILE,
};
