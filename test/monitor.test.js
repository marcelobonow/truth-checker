import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMonitor } from '../src/monitor.js';

// Helpers em horário local: os timestamps cruzam meias-noites locais em
// qualquer fuso do processo (nada de offsets UTC fixos).
const at = (day, hour = 0, minute = 0) => new Date(2026, 0, day, hour, minute, 0, 0);
const localDay = (timestamp) => {
  const date = new Date(timestamp);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
};
const dayLength = (day) => {
  const [year, month, date] = day.split('-').map(Number);
  return new Date(year, month - 1, date + 1).getTime() - new Date(year, month - 1, date).getTime();
};

function openMonitor(t) {
  const monitor = createMonitor(':memory:', { onError: () => {} });
  t.after(() => monitor.close());
  return monitor;
}

test('BUG-04: queda multi-dia não carimba o episódio inteiro em cada dia', (t) => {
  const monitor = openMonitor(t);
  const startedAt = at(15, 12).getTime();
  const endedAt = at(17, 12).getTime();

  const episodeId = monitor.startConnectionEpisode({ startedAt });
  assert.ok(episodeId > 0);
  assert.equal(monitor.advanceConnectionEpisode({ observedAt: endedAt }), true);

  const metrics = monitor.readMetrics({ now: endedAt, days: 7 });
  assert.ok(metrics);
  const byDay = new Map(metrics.daily.map((row) => [row.local_day, row]));

  // Quanto do episódio cai em cada dia local (segmentos entre meias-noites).
  const expected = new Map([
    [localDay(startedAt), at(16).getTime() - startedAt],
    [localDay(at(16).getTime()), at(17).getTime() - at(16).getTime()],
    [localDay(at(17).getTime()), endedAt - at(17).getTime()],
  ]);

  let totalDisconnected = 0;
  for (const [day, segmentMs] of expected) {
    const row = byDay.get(day);
    assert.ok(row, `dia ${day} ausente das métricas`);
    assert.equal(row.disconnected_ms_sum, segmentMs, `disconnected_ms_sum de ${day}`);
    // Regressão do BUG-04: nada de ~72h repetido em cada dia.
    assert.equal(row.max_episode_ms, segmentMs, `max_episode_ms de ${day}`);
    assert.ok(row.max_episode_ms <= segmentMs, `max_episode_ms de ${day} passa o segmento`);
    assert.ok(row.max_episode_ms <= dayLength(day), `max_episode_ms de ${day} passa o dia`);
    totalDisconnected += row.disconnected_ms_sum;
  }

  // O total desconectado é preservado (a soma não muda com a correção).
  assert.equal(totalDisconnected, endedAt - startedAt);
  assert.equal(metrics.weeklyDisconnections, 1);
  assert.equal(metrics.longestDisconnection.local_day, localDay(at(16).getTime()));
  assert.equal(metrics.longestDisconnection.duration_ms, expected.get(localDay(at(16).getTime())));
});

test('BUG-04: avanços parciais acumulam max_episode_ms por dia do episódio', (t) => {
  const monitor = openMonitor(t);
  const startedAt = at(15, 12).getTime();

  assert.ok(monitor.startConnectionEpisode({ startedAt }) > 0);
  // Avanços incrementais dentro do mesmo dia e cruzando a virada.
  assert.equal(monitor.advanceConnectionEpisode({ observedAt: at(15, 18).getTime() }), true);
  assert.equal(monitor.advanceConnectionEpisode({ observedAt: at(16, 6).getTime() }), true);
  assert.equal(monitor.finishConnectionEpisode({ endedAt: at(17, 12).getTime() }), true);

  const endedAt = at(17, 12).getTime();
  const metrics = monitor.readMetrics({ now: endedAt, days: 7 });
  assert.ok(metrics);
  const byDay = new Map(metrics.daily.map((row) => [row.local_day, row]));

  const expected = new Map([
    [localDay(startedAt), at(16).getTime() - startedAt],
    [localDay(at(16).getTime()), at(17).getTime() - at(16).getTime()],
    [localDay(at(17).getTime()), endedAt - at(17).getTime()],
  ]);
  let totalDisconnected = 0;
  for (const [day, segmentMs] of expected) {
    const row = byDay.get(day);
    assert.ok(row, `dia ${day} ausente das métricas`);
    assert.equal(row.disconnected_ms_sum, segmentMs, `disconnected_ms_sum de ${day}`);
    assert.equal(row.max_episode_ms, segmentMs, `max_episode_ms de ${day}`);
    assert.ok(row.max_episode_ms <= dayLength(day), `max_episode_ms de ${day} passa o dia`);
    totalDisconnected += row.disconnected_ms_sum;
  }
  assert.equal(totalDisconnected, endedAt - startedAt);
  assert.ok(metrics.longestDisconnection.duration_ms <= 24 * 60 * 60 * 1000);
});
