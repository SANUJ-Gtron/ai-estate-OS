import test from 'node:test';
import assert from 'node:assert/strict';
import {
  pickNextDiscoveryTarget,
  inspectWebsite,
  computeLeadScore,
  resetLeadHunterState
} from '../server/agents/leadHunter.js';
import { buildOutreachStatusFilter } from '../server/services/compliance.js';
import { isValidEmailAddress } from '../server/services/channels.js';
import { createAutonomousScheduler } from '../server/services/scheduler.js';

const realFetch = globalThis.fetch;

test.afterEach(() => {
  globalThis.fetch = realFetch;
  resetLeadHunterState();
});

test('pickNextDiscoveryTarget rotates away from already-scanned Mumbai and skips excluded countries', () => {
  const first = pickNextDiscoveryTarget(['IN:mumbai'], ['CA']);
  assert.notEqual(`${first.country}:${first.city.toLowerCase()}`, 'IN:mumbai');
  assert.notEqual(first.country, 'CA');

  // If multiple cities were scanned recently, picks an unscanned one first
  const second = pickNextDiscoveryTarget(['IN:mumbai', `${first.country}:${first.city.toLowerCase()}`], ['CA']);
  assert.notEqual(`${second.country}:${second.city.toLowerCase()}`, 'IN:mumbai');
  assert.notEqual(`${second.country}:${second.city.toLowerCase()}`, `${first.country}:${first.city.toLowerCase()}`);
});

test('inspectWebsite follows same-origin /contact link when homepage has no email', async () => {
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    if (String(url).endsWith('/contact-us')) {
      return new Response('<html><body>Contact our brokerage at sales@skylinebrokers.com</body></html>', { status: 200 });
    }
    return new Response(
      '<html><body><h1>Skyline Brokers</h1><a href="/contact-us">Contact Us</a><p>Property villa apartment</p></body></html>',
      { status: 200 }
    );
  };

  // example.com resolves to a real public IP via DNS so assertSafePublicUrl passes
  const audit = await inspectWebsite('https://example.com');
  assert.equal(audit.reachable, true);
  assert.equal(audit.extractedEmail, 'sales@skylinebrokers.com');
  assert.equal(calls.length, 2);
});

test('buildOutreachStatusFilter excludes dry-run simulated rows in LIVE mode so real emails send', () => {
  assert.deepEqual(buildOutreachStatusFilter('live'), ['sent']);
  assert.deepEqual(buildOutreachStatusFilter('dry_run'), ['sent', 'simulated']);
});

test('computeLeadScore gives leads with an email at least 55 when website or gap is present', () => {
  const score = computeLeadScore({
    email: 'owner@agency.in',
    phone: '',
    website: '',
    mxValid: null,
    techGaps: ['no_website'],
    sizeSignal: null
  });
  assert.ok(score >= 55, `Expected email lead score >= 55 so it auto-enrolls, got ${score}`);
});

test('isValidEmailAddress validates clean addresses and rejects malformed scraped text', () => {
  assert.equal(isValidEmailAddress('sales@skyline.in'), true);
  assert.equal(isValidEmailAddress('  INFO@Broker.co.uk  '), true);
  assert.equal(isValidEmailAddress('not-an-email'), false);
  assert.equal(isValidEmailAddress('a@b,c@d.com'), false);
  assert.equal(isValidEmailAddress(''), false);
});

test('createAutonomousScheduler executes due pipeline & discovery runs without overlapping concurrent ticks', async () => {
  const executed = [];
  let releaseFirst;
  const firstGate = new Promise((r) => { releaseFirst = r; });

  const scheduler = createAutonomousScheduler({
    tickIntervalMs: 60000,
    discoverIntervalMs: 120000,
    bootDelayMs: 5,
    shouldRunDiscover: async () => true,
    runAgentFn: async (agentKey, opts) => {
      executed.push({ agentKey, trigger: opts.trigger });
      if (executed.length === 1) await firstGate;
      return { status: 'success' };
    }
  });

  // Trigger two overlapping tickNow() calls — second must be skipped while first is in flight
  const p1 = scheduler.tickNow();
  const p2 = scheduler.tickNow();
  const skippedResult = await p2;
  assert.equal(skippedResult.skipped, true);

  releaseFirst();
  const doneResult = await p1;
  assert.equal(doneResult.skipped, false);
  assert.deepEqual(
    executed.map((e) => e.agentKey),
    ['lead_hunter', 'pricing', 'marketing', 'negotiation', 'closing', 'compliance']
  );
  scheduler.stop();
});

test('createAutonomousScheduler still runs marketing immediately after lead_hunter discovers leads even if tick min-gap is active', async () => {
  const executed = [];
  const scheduler = createAutonomousScheduler({
    tickIntervalMs: 60000,
    discoverIntervalMs: 120000,
    bootDelayMs: 5,
    shouldRunDiscover: async () => true,
    shouldRunTick: async () => false,
    runAgentFn: async (agentKey) => {
      executed.push(agentKey);
      return { status: 'success', output: { inserted: 5 } };
    }
  });

  await scheduler.tickNow({ respectMinGap: true });
  assert.deepEqual(executed, ['lead_hunter', 'marketing']);
  scheduler.stop();
});
