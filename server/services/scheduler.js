import { query } from '../db/pool.js';
import { runAgent } from '../agents/runner.js';

const DEFAULT_TICK_INTERVAL_MS = 20 * 60 * 1000; // Every 20 minutes
const DEFAULT_DISCOVER_INTERVAL_MS = 3 * 60 * 60 * 1000; // Every 3 hours
const DEFAULT_BOOT_DELAY_MS = 30 * 1000; // 30 seconds after server starts

async function defaultShouldRunDiscover(discoverIntervalMs) {
  try {
    const { rows } = await query(
      `SELECT started_at
       FROM agent_runs
       WHERE agent_key = 'lead_hunter' AND status IN ('success', 'running')
       ORDER BY started_at DESC
       LIMIT 1`
    );
    if (!rows[0]?.started_at) return true;
    const ageMs = Date.now() - new Date(rows[0].started_at).getTime();
    return ageMs >= discoverIntervalMs;
  } catch {
    return false;
  }
}

async function defaultShouldRunTick(minGapMs) {
  try {
    const { rows } = await query(
      `SELECT started_at
       FROM agent_runs
       WHERE agent_key = 'marketing' AND status IN ('success', 'running')
       ORDER BY started_at DESC
       LIMIT 1`
    );
    if (!rows[0]?.started_at) return true;
    const ageMs = Date.now() - new Date(rows[0].started_at).getTime();
    return ageMs >= minGapMs;
  } catch {
    return false;
  }
}

export function createAutonomousScheduler({
  tickIntervalMs = DEFAULT_TICK_INTERVAL_MS,
  discoverIntervalMs = DEFAULT_DISCOVER_INTERVAL_MS,
  bootDelayMs = DEFAULT_BOOT_DELAY_MS,
  shouldRunDiscover = null,
  shouldRunTick = null,
  runAgentFn = runAgent
} = {}) {
  let running = false;
  let bootTimer = null;
  let intervalTimer = null;

  const checkDiscover = shouldRunDiscover || (() => defaultShouldRunDiscover(discoverIntervalMs));
  const checkTick = shouldRunTick || (() => defaultShouldRunTick(Math.floor(tickIntervalMs * 0.75)));

  async function tickNow({ respectMinGap = false } = {}) {
    if (running) return { skipped: true, reason: 'already_running' };
    running = true;
    const results = {};
    try {
      const discoverDue = await checkDiscover();
      if (discoverDue) {
        results.lead_hunter = await runAgentFn('lead_hunter', {
          trigger: 'scheduler',
          actor: 'scheduler:auto',
          params: {}
        });
      }

      const tickDue = respectMinGap ? await checkTick() : true;
      if (tickDue) {
        const order = ['pricing', 'marketing', 'negotiation', 'closing', 'compliance'];
        for (const agent of order) {
          results[agent] = await runAgentFn(agent, {
            trigger: 'scheduler',
            actor: 'scheduler:auto',
            params: {}
          });
        }
      } else if (discoverDue && results.lead_hunter?.status === 'success') {
        // Newly discovered or email-backfilled leads should be enrolled and emailed right away
        results.marketing = await runAgentFn('marketing', {
          trigger: 'scheduler',
          actor: 'scheduler:auto',
          params: {}
        });
      }
      return { skipped: false, results };
    } catch (err) {
      console.error('[scheduler] Autonomous cycle error:', err.message);
      return { skipped: false, error: err.message, results };
    } finally {
      running = false;
    }
  }

  function start() {
    if (intervalTimer || bootTimer) return;
    bootTimer = setTimeout(() => {
      bootTimer = null;
      tickNow({ respectMinGap: true }).catch(() => {});
    }, bootDelayMs);
    bootTimer.unref?.();

    intervalTimer = setInterval(() => {
      tickNow({ respectMinGap: true }).catch(() => {});
    }, tickIntervalMs);
    intervalTimer.unref?.();
  }

  function stop() {
    if (bootTimer) {
      clearTimeout(bootTimer);
      bootTimer = null;
    }
    if (intervalTimer) {
      clearInterval(intervalTimer);
      intervalTimer = null;
    }
  }

  return { start, stop, tickNow };
}
