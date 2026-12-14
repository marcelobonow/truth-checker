// Builders de UI do Discord (embeds, botões e select) para as respostas dos
// comandos (/quota, /status, /metrics, /model-list, /user-model-list,
// /prompt-list, /tuc-help, /memoria e os demais comandos via noticeEmbed).
// Nenhum builder lança com entrada
// undefined/null/inválida: texto ausente vira embed mínimo válido e todo
// texto é truncado nos limites do Discord (título 256, description 4096,
// valor de field 1024, footer 2048, label/value de select 100).
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  StringSelectMenuBuilder,
} from 'discord.js';

export const UI_COLORS = Object.freeze({
  info: 0x5865f2,
  success: 0x57f287,
  warn: 0xfee75c,
  error: 0xed4245,
  quota: 0xeb459e,
});

const TITLE_MAX = 256;
const DESCRIPTION_MAX = 4096;
const FIELD_VALUE_MAX = 1024;
const FIELD_NAME_MAX = 256;
const FOOTER_MAX = 2048;
const OPTION_MAX = 100;
const PLACEHOLDER_MAX = 150;
const CUSTOM_ID_MAX = 100;

const usdFormat = new Intl.NumberFormat('pt-BR', {
  style: 'currency', currency: 'USD', maximumFractionDigits: 6,
});
const percentFormat = new Intl.NumberFormat('pt-BR', {
  style: 'percent', minimumFractionDigits: 2, maximumFractionDigits: 2,
});

const asObject = (value) => (value && typeof value === 'object' ? value : {});
const asArray = (value) => (Array.isArray(value) ? value : []);
const finiteOr = (value, fallback = 0) => (Number.isFinite(value) ? value : fallback);
const formatUsd = (value) => usdFormat.format(finiteOr(value));

function trunc(text, max) {
  const s = text == null ? '' : String(text);
  if (s.length <= max) return s;
  return max >= 3 ? `${s.slice(0, max - 3)}...` : s.slice(0, max);
}

// Valor de field a partir de qualquer entrada tolerada: string como está,
// número/boolean via String, array/objeto achatado em linhas "chave: valor".
function textValue(value) {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return value.map(textValue).filter(Boolean).join('\n');
  if (typeof value === 'object') {
    return Object.entries(value)
      .map(([key, val]) => {
        const text = textValue(val);
        return text ? `${key}: ${text}` : '';
      })
      .filter(Boolean)
      .join('\n');
  }
  return String(value);
}

function baseEmbed(title, color) {
  return new EmbedBuilder()
    .setTitle(trunc(title || ' ', TITLE_MAX))
    .setColor(color);
}

function setDescription(embed, text) {
  const description = trunc(text ?? '', DESCRIPTION_MAX);
  if (description) embed.setDescription(description);
  return embed;
}

function addField(embed, name, value, { inline = false } = {}) {
  const text = trunc(textValue(value), FIELD_VALUE_MAX);
  if (!text) return embed;
  embed.addFields({ name: trunc(name || 'Campo', FIELD_NAME_MAX) || 'Campo', value: text, inline });
  return embed;
}

function setFooter(embed, text) {
  const footer = trunc(text ?? '', FOOTER_MAX);
  if (footer) embed.setFooter({ text: footer });
  return embed;
}

function formatDuration(ms) {
  const totalSeconds = Math.round(Math.max(0, finiteOr(ms)) / 1000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const totalMinutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (totalMinutes < 60) return `${totalMinutes}m ${seconds}s`;
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours < 24) return `${hours}h ${minutes}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

function formatUtc(timestamp) {
  const date = new Date(timestamp);
  return Number.isNaN(date.getTime()) ? 'indisponível' : date.toISOString().slice(0, 19).replace('T', ' ');
}

function formatAggregate(value, records) {
  return records > 0 ? String(finiteOr(value)) : '—';
}

export function quotaEmbed(input = {}) {
  const { tier, spentUsd, limitUsd, isAdmin, activeModel } = asObject(input);
  const spent = finiteOr(spentUsd);
  const limit = finiteOr(limitUsd);
  const admin = Boolean(isAdmin);
  const embed = baseEmbed('Sua cota', UI_COLORS.quota);

  addField(embed, 'Categoria', admin ? 'Admin' : (textValue(tier) || '—'), { inline: true });
  const percent = !admin && limit > 0 ? ` (${percentFormat.format(spent / limit)} da cota mensal)` : '';
  addField(embed, 'Uso', `${formatUsd(spent)}${percent}`, { inline: true });
  addField(embed, 'Limite', admin ? 'Ilimitado' : formatUsd(limit), { inline: true });
  addField(embed, 'Livre', admin ? 'Ilimitado' : formatUsd(Math.max(0, limit - spent)), { inline: true });
  if (textValue(activeModel)) addField(embed, 'Modelo ativo', activeModel);
  return embed;
}

export function statusEmbed(input = {}) {
  const { info, maxMessages, maxContextTokens, queued, waiting, usageText } = asObject(input);
  const embed = baseEmbed('Status', UI_COLORS.info);
  setDescription(embed, 'Online.');

  if (!info || typeof info !== 'object') {
    addField(embed, 'Sessão', 'Nenhuma sessão ativa neste servidor.');
  } else {
    const limit = maxMessages > 0 ? `/${maxMessages}` : '';
    const k = (n) => `${Math.round(finiteOr(n) / 1000)}k`;
    const tokens = `${k(info.contextTokens ?? 0)}${maxContextTokens > 0 ? `/${k(maxContextTokens)}` : ''} tokens`;
    const idleMin = Number.isFinite(info.lastUsed) ? Math.floor((Date.now() - info.lastUsed) / 60_000) : null;
    addField(embed, 'Mensagens', `${finiteOr(info.messages)}${limit}`, { inline: true });
    addField(embed, 'Tokens', tokens, { inline: true });
    addField(embed, 'Inatividade', idleMin == null ? '—' : `inativa há ${idleMin}min`, { inline: true });
  }

  if (queued != null) {
    const fila = queued === 0
      ? 'vazia'
      : `${queued} ${queued === 1 ? 'geração' : 'gerações'} (1 em andamento)`;
    const espera = waiting > 0 ? `; ${waiting} ${waiting === 1 ? 'lote' : 'lotes'} esperando fechar` : '';
    addField(embed, 'Fila', `${fila}${espera}`);
  }
  if (textValue(usageText)) addField(embed, 'Uso do plano', usageText);
  return embed;
}

function metricsSummaryLines(summary) {
  if (summary == null) return [];
  if (typeof summary === 'string') return summary ? [summary] : [];
  if (typeof summary !== 'object') return [String(summary)];

  // Objeto completo de monitor.readMetrics(): mesmo cabeçalho do /metrics atual.
  if ('connection' in summary || 'weeklyDisconnections' in summary || 'longestDisconnection' in summary) {
    const lines = [];
    if ('connection' in summary) {
      lines.push(summary.connection
        ? `Discord: ${summary.connection.connected ? 'conectado' : 'desconectado'} · ping ${summary.connection.ping_ms == null ? 'indisponível' : `${Math.round(finiteOr(summary.connection.ping_ms))} ms`} · amostra ${formatUtc(summary.connection.sampled_at)}`
        : 'Discord: ainda sem amostras');
    }
    if ('weeklyDisconnections' in summary || 'longestDisconnection' in summary) {
      const longest = summary.longestDisconnection
        ? `${formatDuration(summary.longestDisconnection.duration_ms)} (${summary.longestDisconnection.local_day})`
        : 'nenhuma';
      lines.push(`Últimos 7 dias (${summary.timeZone ?? ''}) · ${finiteOr(summary.weeklyDisconnections)} desconexões · maior período contínuo: ${longest}`);
    }
    return lines;
  }

  // Resumo genérico { chave: valor primitivo }.
  return Object.entries(summary)
    .filter(([, value]) => value != null && typeof value !== 'object')
    .map(([key, value]) => `${key}: ${value}`);
}

function metricsDailyLines(daily) {
  const lines = [];
  for (const day of asArray(daily)) {
    if (day == null) continue;
    if (typeof day === 'string') {
      if (day) lines.push(day);
      continue;
    }
    if (typeof day !== 'object') {
      lines.push(String(day));
      continue;
    }
    const label = day.local_day ?? day.day ?? day.date;
    if (label == null) {
      const text = textValue(day);
      if (text) lines.push(text.replace(/\n/g, '; '));
      continue;
    }
    const parts = [String(label)];
    if (day.disconnections_count != null) parts.push(`${finiteOr(day.disconnections_count)} desconexões`);
    if (day.disconnected_ms_sum != null) parts.push(`indisponível ${formatDuration(day.disconnected_ms_sum)}`);
    if (day.max_contiguous_ms != null) parts.push(`maior trecho ${formatDuration(day.max_contiguous_ms)}`);
    lines.push(parts.join(' · '));
    if (day.input_tokens_sum != null || day.output_tokens_sum != null) {
      lines.push(`  tokens entrada/saída: ${formatAggregate(day.input_tokens_sum, day.input_token_records)}/${formatAggregate(day.output_tokens_sum, day.output_token_records)}`);
    }
    for (const model of asArray(day.models)) {
      if (!model || typeof model !== 'object') continue;
      const where = model.mode || model.backend ? ` (${model.mode ?? ''}/${model.backend ?? ''})` : '';
      lines.push(`  ${model.model ?? '—'}${where}: ${formatAggregate(model.input_tokens_sum, model.input_token_records)}/${formatAggregate(model.output_tokens_sum, model.output_token_records)} tokens entrada/saída`);
    }
  }
  return lines;
}

export function metricsEmbed(input = {}) {
  const { summary, daily } = asObject(input);
  const lines = metricsSummaryLines(summary);
  const dailyLines = metricsDailyLines(daily);
  if (dailyLines.length > 0) {
    if (lines.length > 0) lines.push('', 'Desconexões e tokens por dia (tokens entrada/saída):');
    else lines.push('Desconexões e tokens por dia (tokens entrada/saída):');
    lines.push(...dailyLines);
  }
  const embed = baseEmbed('Métricas', UI_COLORS.info);
  setDescription(embed, lines.join('\n') || 'Métricas indisponíveis no momento.');
  return embed;
}

function lineText(entry) {
  if (entry == null) return '';
  if (typeof entry === 'object') return textValue(entry.name ?? entry.model ?? entry.label ?? entry.value ?? '');
  return String(entry);
}

export function modelListEmbed(input = {}) {
  const { title, lines, footer } = asObject(input);
  const list = typeof lines === 'string'
    ? (lines ? [lines] : [])
    : asArray(lines).map(lineText).filter(Boolean);
  const embed = baseEmbed(textValue(title) || 'Modelos disponíveis', UI_COLORS.info);
  setDescription(embed, list.join('\n') || 'Nenhum modelo disponível.');
  setFooter(embed, footer);
  return embed;
}

export function userModelListEmbed(rows = []) {
  const list = asArray(rows).filter((row) => row && typeof row === 'object');
  const embed = baseEmbed('Quem saiu do modelo padrão', UI_COLORS.info);
  if (list.length === 0) {
    setDescription(embed, 'Ninguém escolheu um modelo: todos usam o padrão.');
    return embed;
  }
  setDescription(embed, list.map((row) => `- <@${row.userId ?? '—'}> → ${row.model ?? '—'}`).join('\n'));
  setFooter(embed, `${list.length} ${list.length === 1 ? 'usuário' : 'usuários'}`);
  return embed;
}

export function promptListEmbed(rows = []) {
  const list = asArray(rows).filter((row) => row && typeof row === 'object');
  const embed = baseEmbed('Prompts personalizados', UI_COLORS.info);
  if (list.length === 0) {
    setDescription(embed, 'Ninguém definiu um prompt personalizado.');
    return embed;
  }
  setDescription(embed, list.map((row) => `<@${row.userId ?? '—'}>:\n${textValue(row.prompt)}`).join('\n\n'));
  setFooter(embed, `${list.length} ${list.length === 1 ? 'prompt personalizado' : 'prompts personalizados'}`);
  return embed;
}

export function helpEmbed(commands = []) {
  const lines = asArray(commands)
    .filter((cmd) => cmd && typeof cmd === 'object' && cmd.name != null && String(cmd.name).replace(/^\/+/, ''))
    .map((cmd) => {
      const name = String(cmd.name).replace(/^\/+/, '');
      const description = textValue(cmd.description);
      return `\`/${name}\`` + (description ? ` · ${description}` : '');
    });
  const embed = baseEmbed('Ajuda', UI_COLORS.info);
  setDescription(embed, lines.join('\n') || 'Nenhum comando disponível.');
  return embed;
}

export function memoriaEmbed(input = {}) {
  const { userId, profile, prompt, model, linksCount } = asObject(input);
  const embed = baseEmbed('Memória', UI_COLORS.info);
  if (userId != null && String(userId)) addField(embed, 'Usuário', `<@${userId}>`);
  addField(embed, 'Perfil', profile);
  addField(embed, 'Prompt', prompt);
  addField(embed, 'Modelo', model);
  if (linksCount != null && linksCount !== '') {
    addField(embed, 'Links', typeof linksCount === 'number'
      ? `${linksCount} ${linksCount === 1 ? 'link' : 'links'}`
      : String(linksCount));
  }
  if (!embed.data.fields?.length) setDescription(embed, 'Nenhuma memória salva.');
  return embed;
}

// Embed de aviso/confirmação de um comando: sucesso (verde), erro (vermelho)
// ou informação (azul). `tone` aceita 'success'/'error'/'warn'/'info' e cai
// para info. `details` vira fields (chave: valor); strings longas são
// cortadas nos limites do Discord pelos helpers acima.
const TONE_COLORS = { success: UI_COLORS.success, error: UI_COLORS.error, warn: UI_COLORS.warn, info: UI_COLORS.info, quota: UI_COLORS.quota };

export function noticeEmbed(input = {}) {
  const { title, tone, description, details } = asObject(input);
  const color = TONE_COLORS[tone] ?? UI_COLORS.info;
  const embed = baseEmbed(textValue(title) || 'Aviso', color);
  setDescription(embed, textValue(description));
  if (details && typeof details === 'object' && !Array.isArray(details)) {
    for (const [key, value] of Object.entries(details)) addField(embed, key, value);
  }
  if (!embed.data.description && !embed.data.fields?.length) setDescription(embed, 'Sem detalhes.');
  return embed;
}

export function serversEmbed(guilds = []) {
  const list = asArray(guilds).filter((guild) => guild && typeof guild === 'object');
  const embed = baseEmbed('Servidores', UI_COLORS.info);
  if (list.length === 0) {
    setDescription(embed, 'O bot não está em nenhum servidor.');
    return embed;
  }
  setDescription(embed, list.map((guild) => `• ${textValue(guild.name) || '—'} — \`${guild.id ?? '—'}\``).join('\n'));
  setFooter(embed, `${list.length} ${list.length === 1 ? 'servidor' : 'servidores'}`);
  return embed;
}

export function quotaListEmbed(rows = [], { title = 'Cotas dos usuários' } = {}) {
  const list = asArray(rows).filter((row) => row && typeof row === 'object');
  const embed = baseEmbed(textValue(title) || 'Cotas dos usuários', UI_COLORS.quota);
  if (list.length === 0) {
    setDescription(embed, 'Nenhum usuário cadastrado.');
    return embed;
  }
  setDescription(embed, list.map((row) => {
    const user = row.userId != null && String(row.userId) ? `<@${row.userId}>` : '—';
    const tier = row.isAdmin ? '**Admin**' : `**${textValue(row.tier) || '—'}**`;
    const spent = formatUsd(row.spentUsd);
    const limit = row.isAdmin ? 'cota ilimitada' : `de ${formatUsd(row.limitUsd)}`;
    const free = row.isAdmin ? '' : ` · livre ${formatUsd(Math.max(0, finiteOr(row.limitUsd) - finiteOr(row.spentUsd)))}`;
    return `- ${user} · ${tier}\n  usado ${spent} ${limit}${free}`;
  }).join('\n'));
  setFooter(embed, `${list.length} ${list.length === 1 ? 'usuário' : 'usuários'}`);
  return embed;
}

export function idEmbed(input = {}) {
  const { kind, name, id } = asObject(input);
  const embed = baseEmbed(kind === 'role' ? 'ID do cargo' : 'ID do usuário', UI_COLORS.info);
  addField(embed, String(kind === 'role' ? 'Cargo' : 'Usuário'), textValue(name) || '—', { inline: true });
  addField(embed, 'ID', `\`${textValue(id) || '—'}\``, { inline: true });
  return embed;
}

export function settingsSavedEmbed(input = {}) {
  const { waitMessages, expressiveReactions } = asObject(input);
  const embed = baseEmbed('Configurações salvas', UI_COLORS.success);
  addField(embed, 'Esperar mais mensagens', waitMessages ? 'ligado' : 'desligado', { inline: true });
  addField(embed, 'Reagir com emoji', expressiveReactions ? 'ligado' : 'desligado', { inline: true });
  return embed;
}

export function memoryUpdatedEmbed(input = {}) {
  const { day, analyzed, users, userId } = asObject(input);
  const embed = baseEmbed('Análise de memória concluída', UI_COLORS.success);
  if (textValue(userId)) addField(embed, 'Usuário', `<@${userId}>`);
  addField(embed, 'Dia', textValue(day) || '—', { inline: true });
  addField(embed, 'Perfis atualizados', String(finiteOr(analyzed)), { inline: true });
  addField(embed, 'Pessoas capturadas', String(finiteOr(users)), { inline: true });
  return embed;
}

export function modelConfirmationEmbed(input = {}) {
  const { modelName, isDefault } = asObject(input);
  const embed = baseEmbed(isDefault ? 'Modelo padrão global' : 'Modelo definido', UI_COLORS.success);
  addField(embed, 'Modelo', `\`${textValue(modelName) || '—'}\``);
  if (isDefault) setDescription(embed, 'Vale para as próximas respostas em todos os servidores; escolhas individuais continuam valendo.');
  return embed;
}

export function cancelButton(customId = 'cancel-generation') {
  const id = typeof customId === 'string' && customId ? trunc(customId, CUSTOM_ID_MAX) : 'cancel-generation';
  return new ButtonBuilder()
    .setCustomId(id)
    .setLabel('Parar')
    .setEmoji('🛑')
    .setStyle(ButtonStyle.Danger);
}

export function stopButtonsRow(customId = 'cancel-generation') {
  return new ActionRowBuilder().addComponents(cancelButton(customId));
}

export function threadButton(customId = 'start-thread') {
  const id = typeof customId === 'string' && customId ? trunc(customId, CUSTOM_ID_MAX) : 'start-thread';
  return new ButtonBuilder()
    .setCustomId(id)
    .setLabel('Iniciar thread')
    .setEmoji('🧵')
    .setStyle(ButtonStyle.Secondary);
}

export function threadButtonsRow(customId = 'start-thread') {
  return new ActionRowBuilder().addComponents(threadButton(customId));
}

function normalizeOption(entry) {
  if (entry == null) return null;
  if (typeof entry === 'string' || typeof entry === 'number') {
    const value = String(entry);
    return value ? { label: trunc(value, OPTION_MAX), value: trunc(value, OPTION_MAX) } : null;
  }
  if (typeof entry !== 'object') return null;
  const model = entry.model ?? entry.value ?? entry.name ?? entry.label ?? entry.nome;
  if (model == null || String(model) === '') return null;
  const value = entry.value ?? (entry.effort ? `${model}:${entry.effort}` : String(model));
  const label = entry.label ?? entry.name ?? entry.nome ?? (entry.effort ? `${model} (${entry.effort})` : String(model));
  const option = { label: trunc(label, OPTION_MAX), value: trunc(value, OPTION_MAX) };
  if (!option.label || !option.value) return null;
  if (entry.description != null && String(entry.description)) {
    option.description = trunc(entry.description, OPTION_MAX);
  }
  return option;
}

export function modelSelectMenu(input = {}) {
  const { customId = 'choose-model', choices, placeholder } = asObject(input);
  const seen = new Set();
  const options = [];
  for (const entry of asArray(choices)) {
    const option = normalizeOption(entry);
    if (!option || seen.has(option.value)) continue;
    seen.add(option.value);
    options.push(option);
    if (options.length >= 25) break;
  }
  if (options.length === 0) return null;

  const id = typeof customId === 'string' && customId ? trunc(customId, CUSTOM_ID_MAX) : 'choose-model';
  const menu = new StringSelectMenuBuilder()
    .setCustomId(id)
    .addOptions(options);
  const text = trunc(textValue(placeholder) || 'Escolha um modelo', PLACEHOLDER_MAX);
  if (text) menu.setPlaceholder(text);
  return menu;
}

export function splitEmbedDescription(text, max = 4096) {
  const limit = Number.isFinite(max) ? Math.max(1, Math.floor(max)) : 4096;
  if (text == null) return [];
  const source = String(text);
  if (!source) return [];

  const chunks = [];
  let current = '';
  const flush = () => {
    if (current) chunks.push(current);
    current = '';
  };

  for (const rawLine of source.split('\n')) {
    let line = rawLine;
    while (line.length > limit) {
      const room = current ? limit - current.length - 1 : limit;
      if (room <= 0) {
        flush();
        continue;
      }
      const take = line.slice(0, room);
      current = current ? `${current}\n${take}` : take;
      flush();
      line = line.slice(room);
    }
    if (!current) current = line;
    else if (current.length + 1 + line.length <= limit) current = `${current}\n${line}`;
    else {
      flush();
      current = line;
    }
  }
  flush();
  return chunks;
}

export function threadNameFor(topic, authorName) {
  const clean = (value) => (value == null ? '' : String(value).replace(/\s+/g, ' ').trim());
  const parts = [clean(topic), clean(authorName)].filter(Boolean);
  const base = parts.join(' — ') || 'conversa';
  return trunc(`💬 ${base}`, 100);
}
