import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseUsage,
  formatUsage,
  fetchUsage,
  fetchCommandCodeUsage,
  formatCommandCodeUsage,
  clearCommandCodeUsageCache,
} from '../src/usage.js';

test('parseUsage pega a utilização das janelas de 5 h e 7 dias', () => {
  const data = { five_hour: { utilization: 49 }, seven_day: { utilization: 32 } };
  assert.deepEqual(parseUsage(data), { fiveHour: 49, sevenDay: 32 });
  assert.deepEqual(parseUsage({}), { fiveHour: null, sevenDay: null });
});

test('formatUsage mostra o usado, arredondado, "?" quando falta o dado', () => {
  assert.equal(formatUsage({ fiveHour: 49, sevenDay: 32 }), '49/32%');
  assert.equal(formatUsage({ fiveHour: 100, sevenDay: 0 }), '100/0%');
  assert.equal(formatUsage({ fiveHour: 49.6, sevenDay: null }), '50/?%');
});

test('fetchUsage manda o bearer e o header beta; erro HTTP vira exceção', async () => {
  const calls = [];
  const fetchFn = async (url, opts) => {
    calls.push({ url, opts });
    return { ok: true, json: async () => ({ five_hour: { utilization: 10 }, seven_day: { utilization: 20 } }) };
  };
  assert.deepEqual(await fetchUsage({ token: 'tok', fetchFn }), { fiveHour: 10, sevenDay: 20 });
  assert.equal(calls[0].opts.headers.Authorization, 'Bearer tok');
  assert.equal(calls[0].opts.headers['anthropic-beta'], 'oauth-2025-04-20');

  const failing = async () => ({ ok: false, status: 401 });
  await assert.rejects(fetchUsage({ token: 'tok', fetchFn: failing }), /401/);
});

test('parseUsage(null) não lança e devolve nulls', () => {
  assert.deepEqual(parseUsage(null), { fiveHour: null, sevenDay: null });
});

test('fetchUsage passa um signal de AbortSignal para o fetch', async () => {
  let captured;
  const fetchFn = async (url, opts) => {
    captured = opts;
    return { ok: true, json: async () => ({}) };
  };
  await fetchUsage({ token: 'tok', fetchFn });
  assert.ok(captured?.signal instanceof AbortSignal);
});

test('fetchCommandCodeUsage: campos null viram null, não 0', async () => {
  clearCommandCodeUsageCache();
  const payloads = {
    '/alpha/whoami?limits=1': { org: { id: 'org-1' } },
    '/alpha/billing/credits?orgId=org-1': {
      credits: { monthlyCredits: null, planId: 'individual-pro' },
      windowLimits: { fiveHour: null, weekly: null },
    },
    '/alpha/billing/subscriptions?orgId=org-1': { data: { planId: 'individual-pro', currentPeriodStart: null, currentPeriodEnd: null } },
  };
  const fetchFn = async (url) => {
    const suffix = url.replace('https://api.commandcode.ai', '');
    if (suffix.startsWith('/alpha/usage/summary')) {
      return { ok: true, json: async () => ({ totalTokens: null, totalCount: null }) };
    }
    return { ok: true, json: async () => payloads[suffix] };
  };
  const usage = await fetchCommandCodeUsage({ apiKey: 'k', fetchFn, now: 0 });
  assert.equal(usage.monthly.remaining, null);
  assert.equal(usage.monthly.used, null);
  assert.equal(usage.monthly.cap, 30);
  assert.equal(usage.monthlyTokens, null);
  assert.equal(usage.monthlyRequests, null);
  assert.equal(
    formatCommandCodeUsage(usage),
    'Uso: 5h ?; semana ?; mês ?; tokens no mês ?; requests no mês ?.',
  );
  clearCommandCodeUsageCache();
});

test('formatCommandCodeUsage com used=null mostra "?" e não "0%"', () => {
  const usage = {
    fiveHour: { used: null, cap: 10 },
    weekly: { used: null, cap: 20 },
    monthly: { used: null, cap: 30, remaining: null },
    monthlyTokens: null,
    monthlyRequests: null,
  };
  const output = formatCommandCodeUsage(usage);
  assert.equal(output, 'Uso: 5h ?; semana ?; mês ?; tokens no mês ?; requests no mês ?.');
  assert.ok(!output.includes('0%'));
});
