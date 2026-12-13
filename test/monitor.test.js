import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMonitor, MONITOR_RETENTION_MS } from '../src/monitor.js';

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

test('pruneOld: apaga dados brutos além de 2 semanas e preserva abertos e agregados', (t) => {
  const monitor = openMonitor(t);
  const now = at(20, 12).getTime();
  const old = now - MONITOR_RETENTION_MS - 24 * 60 * 60 * 1000;
  const recent = now - 60 * 1000;

  // Amostras: antiga sai, recente fica.
  monitor.sampleConnection({ sampledAt: old, connected: true, pingMs: 1 });
  monitor.sampleConnection({ sampledAt: recent, connected: true, pingMs: 2 });

  // Geração antiga sem vínculos sai; com token antigo fica até o token sair.
  const genOld = monitor.startGeneration({ startedAt: old, backend: 'claude', mode: 'web', model: 'm' });
  monitor.finishGeneration({ id: genOld, finishedAt: old + 1000, modelSucceeded: true, outcome: 'replied' });
  const genLinked = monitor.startGeneration({ startedAt: old, backend: 'claude', mode: 'web', model: 'm' });
  monitor.recordTokenUsage({ generationId: genLinked, sourceKey: 'k', measuredAt: old, model: 'm', inputTokens: 5 });
  monitor.finishGeneration({ id: genLinked, finishedAt: old + 1000, modelSucceeded: true, outcome: 'replied' });
  // Geração recente fica.
  const genRecent = monitor.startGeneration({ startedAt: recent, backend: 'claude', mode: 'web', model: 'm' });
  monitor.finishGeneration({ id: genRecent, finishedAt: recent + 1000, modelSucceeded: true, outcome: 'replied' });

  // Episódio antigo encerrado sai; o que está aberto (mesmo antigo) fica.
  const closedEpisode = monitor.startConnectionEpisode({ startedAt: old });
  monitor.finishConnectionEpisode({ endedAt: old + 5000 });
  const openEpisode = monitor.startConnectionEpisode({ startedAt: old });

  const result = monitor.pruneOld({ now });
  assert.ok(result);
  assert.ok(result.removed.samples >= 1, 'amostra antiga removida');
  assert.ok(result.removed.generations >= 1, 'geração antiga sem vínculos removida');
  assert.ok(result.removed.episodes >= 1, 'episódio encerrado antigo removido');

  // Segunda rodada: sem o token antigo segurando a geração vinculada, ela sai;
  // a recente e o episódio aberto permanecem.
  const again = monitor.pruneOld({ now });
  assert.ok(again);
  assert.equal(monitor.finishConnectionEpisode({ endedAt: now }), true, 'episódio aberto foi preservado');

  // Os agregados diários/horários não são tocados pela limpeza.
  const metrics = monitor.readMetrics({ now, days: 31 });
  assert.ok(metrics);
  const oldDay = metrics.daily.find((row) => row.local_day === localDay(old));
  assert.ok(oldDay, 'agregado do dia antigo preservado');
  assert.equal(oldDay.input_tokens_sum, 5);
});
