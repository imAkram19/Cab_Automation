/**
 * Buzzer — Independent, non-blocking 5s-on / 2s-off alarm loop on Windows.
 * Runs asynchronously via a background PowerShell process so it never blocks
 * WhatsApp message monitoring or replying, and can be stopped instantaneously.
 */

const { spawn } = require('child_process');

const ON_DURATION_MS = 5000;
const OFF_DURATION_MS = 2000;

let active = false;
let currentChild = null;
let silenceTimer = null;
let loopRunning = false;

/**
 * Play a 5-second pulsing alarm tone using PowerShell [console]::Beep.
 * Resolves when the 5-second burst finishes or when killed early via stop().
 * @returns {Promise<void>}
 */
function playFiveSecondBurst() {
  return new Promise((resolve) => {
    if (!active) return resolve();

    // On non-Windows platforms, fall back to terminal bell pulses
    if (process.platform !== 'win32') {
      let ticks = 0;
      const bellInterval = setInterval(() => {
        if (!active || ticks >= 10) {
          clearInterval(bellInterval);
          return resolve();
        }
        process.stdout.write('\x07');
        ticks++;
      }, 500);
      return;
    }

    // Pulsing 1200 Hz alarm for ~5s (10 x 400ms beep + 100ms gap)
    const psScript =
      'for ($i = 0; $i -lt 10; $i++) { [console]::Beep(1200, 400); Start-Sleep -Milliseconds 100 }';

    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', psScript],
      { stdio: 'ignore', windowsHide: true }
    );

    currentChild = child;

    const finish = () => {
      if (currentChild === child) {
        currentChild = null;
      }
      resolve();
    };

    child.once('exit', finish);
    child.once('error', finish);
  });
}

/**
 * Wait for the 2-second silent interval (cancellable via stop()).
 * @returns {Promise<void>}
 */
function waitSilence() {
  return new Promise((resolve) => {
    if (!active) return resolve();
    silenceTimer = setTimeout(() => {
      silenceTimer = null;
      resolve();
    }, OFF_DURATION_MS);
  });
}

async function runLoop() {
  if (loopRunning) return;
  loopRunning = true;
  try {
    while (active) {
      await playFiveSecondBurst();
      if (!active) break;
      await waitSilence();
    }
  } finally {
    loopRunning = false;
  }
}

/**
 * Start the repeating 5s-on / 2s-off buzzer (idempotent, non-blocking).
 */
function start() {
  if (active) return;
  active = true;
  console.log('🔔 Buzzer ON (5s on / 2s off) — press B or Space to stop');
  runLoop().catch((err) => {
    console.error('Buzzer error:', err.message);
    active = false;
  });
}

/**
 * Stop the buzzer immediately, killing any active sound process and timer.
 * @returns {boolean} true if the buzzer was active and stopped
 */
function stop() {
  const wasActive = active;
  active = false;

  if (silenceTimer) {
    clearTimeout(silenceTimer);
    silenceTimer = null;
  }

  if (currentChild) {
    try {
      currentChild.kill('SIGKILL');
    } catch {
      try {
        currentChild.kill();
      } catch {
        // Ignore if already exited
      }
    }
    currentChild = null;
  }

  return wasActive;
}

/**
 * Check whether the buzzer is currently active.
 * @returns {boolean}
 */
function isActive() {
  return active;
}

module.exports = {
  start,
  stop,
  isActive,
  ON_DURATION_MS,
  OFF_DURATION_MS,
};
