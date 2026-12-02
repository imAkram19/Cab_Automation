/**
 * Responder — Sends the group reply FIRST, then handles self-chat
 * notification and JSONL logging off the critical path.
 */

const logger = require('./logger');
const buzzer = require('./buzzer');

/**
 * Send the auto-reply in the group immediately, then notify and log.
 * @param {import('playwright').Page} page
 * @param {{ sendGroupMessage: Function, navigateToChat: Function }} monitor
 * @param {object} rideDetails
 * @param {object} config
 */
async function handleMatch(page, monitor, rideDetails, config) {
  // CRITICAL PATH: reply in the currently open group chat immediately
  await monitor.sendGroupMessage(page, config.responseMessage);

  // Trigger non-blocking repeating buzzer until user turns it off
  if (config.enableBuzzer !== false) {
    buzzer.start();
  }

  // NON-CRITICAL: log immediately (fast sync append), notify asynchronously
  logger.log({
    ...rideDetails,
    action: 'accepted',
  });

  if (config.selfChatName) {
    setImmediate(async () => {
      try {
        await monitor.navigateToChat(page, config.selfChatName);
        await monitor.sendGroupMessage(page, '🚕 Ride accepted!');
        await monitor.navigateToChat(page, config.groupName);
      } catch (err) {
        console.error('Notification failed (non-critical):', err.message);
        try {
          await monitor.navigateToChat(page, config.groupName);
        } catch {
          // Ignore recovery failure
        }
      }
    });
  }
}

/**
 * Log a skipped ride (not in Warangal district).
 * @param {object} rideDetails
 */
function handleSkip(rideDetails) {
  logger.log({
    ...rideDetails,
    action: 'skipped',
  });
}

/**
 * Log an uncertain ride and notify father to check the group manually.
 * Never guesses or auto-replies on uncertain reads.
 * @param {import('playwright').Page} page
 * @param {{ sendGroupMessage: Function, navigateToChat: Function }} monitor
 * @param {object} rideDetails
 * @param {object} config
 */
function handleUncertain(page, monitor, rideDetails, config) {
  logger.log({
    ...rideDetails,
    action: 'uncertain',
  });

  if (config.selfChatName) {
    setImmediate(async () => {
      try {
        await monitor.navigateToChat(page, config.selfChatName);
        await monitor.sendGroupMessage(
          page,
          '⚠️ Uncertain ride detected — check the group'
        );
        await monitor.navigateToChat(page, config.groupName);
      } catch (err) {
        console.error('Notification failed (non-critical):', err.message);
        try {
          await monitor.navigateToChat(page, config.groupName);
        } catch {
          // Ignore recovery failure
        }
      }
    });
  }
}

module.exports = {
  handleMatch,
  handleSkip,
  handleUncertain,
};
