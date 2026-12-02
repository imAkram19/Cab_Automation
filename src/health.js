/**
 * Health & Heartbeat — Periodic terminal status indicator (🟢 / 🟡 / 🔴)
 * Reports whether the monitor is live, experiencing network/CPU hurdles,
 * or internally stalled/dead and needing a restart.
 */

const os = require('os');
const { monitorEventLoopDelay } = require('perf_hooks');

const ICONS = {
  green: '🟢',
  yellow: '🟡',
  red: '🔴',
};

/**
 * Pure health evaluation from runtime signals.
 * @param {object} signals
 * @returns {{ status: 'green'|'yellow'|'red', icon: string, label: string, reason: string }}
 */
function evaluateHealth(signals) {
  const {
    pageClosed = false,
    paused = false,
    disconnected = false,
    reconnecting = false,
    consecutiveReconnectFailures = 0,
    lastPollOkAt = Date.now(),
    lastPollDurationMs = 0,
    consecutivePollErrors = 0,
    inExpectedChat = true,
    cpuPercent = 0,
    eventLoopLagMs = 0,
    now = Date.now(),
  } = signals;

  const stallMs = now - lastPollOkAt;

  // 🔴 RED: Internally dead — needs user restart
  const redReasons = [];
  if (pageClosed) redReasons.push('browser/page closed');
  if (consecutiveReconnectFailures >= 3) {
    redReasons.push(`reconnect failed ${consecutiveReconnectFailures}x`);
  }
  if (!paused && stallMs > 30000) {
    redReasons.push(`monitor stalled (${Math.round(stallMs / 1000)}s without poll)`);
  }

  if (redReasons.length > 0) {
    return {
      status: 'red',
      icon: ICONS.red,
      label: 'DEAD',
      reason: `${redReasons.join(' | ')} — please restart!`,
    };
  }

  // 🟡 YELLOW: Degraded / hurdle — network, CPU, lag, or transient error
  const yellowReasons = [];
  if (disconnected) yellowReasons.push('WhatsApp disconnected');
  if (reconnecting) yellowReasons.push('reconnecting');
  if (cpuPercent >= 80) yellowReasons.push(`high CPU (${cpuPercent}%)`);
  if (eventLoopLagMs >= 500) yellowReasons.push(`event-loop lag (${Math.round(eventLoopLagMs)}ms)`);
  if (lastPollDurationMs >= 1500) yellowReasons.push(`slow browser poll (${lastPollDurationMs}ms)`);
  if (consecutivePollErrors >= 2) yellowReasons.push(`poll errors (${consecutivePollErrors}x)`);
  if (!inExpectedChat) yellowReasons.push('target group not active');

  if (yellowReasons.length > 0) {
    return {
      status: 'yellow',
      icon: ICONS.yellow,
      label: 'WARNING',
      reason: yellowReasons.join(' | '),
    };
  }

  // 🟢 GREEN: Healthy & live
  return {
    status: 'green',
    icon: ICONS.green,
    label: paused ? 'PAUSED' : 'LIVE',
    reason: paused ? 'Monitoring paused (press P to resume)' : 'Still watching for rides',
  };
}

function formatTime(ms) {
  return new Date(ms).toLocaleTimeString('en-GB', { hour12: false });
}

function setTerminalTitle(result) {
  if (!process.stdout.isTTY) return;
  const titleText =
    result.status === 'red'
      ? `${result.icon} Cab Automation — RESTART NEEDED`
      : `${result.icon} Cab Automation — ${result.label}`;
  process.stdout.write(`\x1b]0;${titleText}\x07`);
}

/**
 * Start periodic terminal heartbeat + background health checks.
 * Checks every 15s for state transitions (🟡/🔴) and prints a full heartbeat
 * every `intervalMs` (default 120s).
 * @param {object} opts
 * @returns {() => void} stop function
 */
function startHeartbeat({
  page,
  monitor,
  getPaused,
  getReconnectState,
  intervalMs = 120000,
}) {
  const checkIntervalMs = 15000;
  let lastPrintAt = Date.now();
  let lastStatus = 'green';

  let lastCpuUsage = process.cpuUsage();
  let lastCpuTime = Date.now();
  const cpuCount = Math.max(1, os.cpus().length);

  const loopDelay = monitorEventLoopDelay({ resolution: 20 });
  loopDelay.enable();

  const timer = setInterval(async () => {
    try {
      const now = Date.now();

      // Compute process CPU % over elapsed wall time
      const cpuDelta = process.cpuUsage(lastCpuUsage);
      const elapsedMs = Math.max(1, now - lastCpuTime);
      lastCpuUsage = process.cpuUsage();
      lastCpuTime = now;
      const totalCpuMs = (cpuDelta.user + cpuDelta.system) / 1000;
      const cpuPercent = Math.min(100, Math.round((totalCpuMs / (elapsedMs * cpuCount)) * 100));

      const eventLoopLagMs = Math.round(loopDelay.mean / 1e6);
      loopDelay.reset();

      const pageClosed = !page || page.isClosed();
      const disconnected = pageClosed ? true : await monitor.isDisconnected(page);
      const monHealth = monitor.getMonitorHealth();
      const reconnectState = getReconnectState ? getReconnectState() : {};

      const result = evaluateHealth({
        pageClosed,
        paused: Boolean(getPaused && getPaused()),
        disconnected,
        reconnecting: Boolean(reconnectState.reconnecting),
        consecutiveReconnectFailures: reconnectState.consecutiveFailures || 0,
        lastPollOkAt: monHealth.lastPollOkAt,
        lastPollDurationMs: monHealth.lastPollDurationMs,
        consecutivePollErrors: monHealth.consecutivePollErrors,
        inExpectedChat: monHealth.inExpectedChat,
        cpuPercent,
        eventLoopLagMs,
        now,
      });

      setTerminalTitle(result);

      const statusChanged = result.status !== lastStatus;
      const intervalElapsed = now - lastPrintAt >= intervalMs;

      if (statusChanged || intervalElapsed) {
        lastStatus = result.status;
        lastPrintAt = now;
        const ramMb = Math.round(process.memoryUsage().rss / (1024 * 1024));
        const metrics = `poll: ${monHealth.lastPollDurationMs}ms, CPU: ${cpuPercent}%, RAM: ${ramMb}MB`;
        console.log(
          `[${formatTime(now)}] ${result.icon} ${result.label} — ${result.reason} (${metrics})`
        );
      }
    } catch {
      // Never let heartbeat crash the main monitor
    }
  }, checkIntervalMs);

  return () => {
    clearInterval(timer);
    loopDelay.disable();
  };
}

module.exports = {
  evaluateHealth,
  startHeartbeat,
};
