const WEB_TOOLS = new Set(['WebSearch', 'web_search', 'websearch', 'WebFetch', 'web_fetch', 'webfetch']);
const toolNameOf = (name) => WEB_TOOLS.has(name) ? name : null;

export function createBackendMetricHandler({ monitor, generationId, backendName, fallbackModel = null }) {
  const attemptSequences = new Map();
  const sourceByCallId = new Map();
  const queuedSources = new Map();
  const tokenEventsByAttempt = new Map();

  const next = (attempt) => {
    const value = (attemptSequences.get(attempt) ?? 0) + 1;
    attemptSequences.set(attempt, value);
    return value;
  };
  const startTool = (name, callId, attempt, model) => {
    const toolName = toolNameOf(name);
    if (!toolName) return;
    const ordinal = next(attempt);
    const identity = callId == null ? `event-${ordinal}` : String(callId);
    const sourceKey = `${backendName}:${attempt}:tool:${identity}`;
    if (!monitor.startTool({ generationId, sourceKey, model: model ?? fallbackModel, toolName, startedAt: Date.now() })) return;
    if (callId != null) sourceByCallId.set(`${attempt}:${callId}`, { sourceKey, toolName });
    const queueKey = `${attempt}:${toolName}`;
    const queue = queuedSources.get(queueKey) ?? [];
    queue.push(sourceKey);
    queuedSources.set(queueKey, queue);
  };
  const finishTool = (name, callId, attempt, outcome) => {
    const call = callId == null ? null : sourceByCallId.get(`${attempt}:${callId}`);
    const toolName = toolNameOf(name) ?? call?.toolName;
    if (!toolName) return;
    let sourceKey = call?.sourceKey;
    if (!sourceKey) {
      const queue = queuedSources.get(`${attempt}:${toolName}`) ?? [];
      sourceKey = queue.shift() ?? null;
    }
    if (!sourceKey) return;
    if (callId != null) sourceByCallId.delete(`${attempt}:${callId}`);
    const queue = queuedSources.get(`${attempt}:${toolName}`) ?? [];
    const index = queue.indexOf(sourceKey);
    if (index >= 0) queue.splice(index, 1);
    monitor.finishTool({ generationId, sourceKey, finishedAt: Date.now(), outcome });
  };
  const recordUsage = (usage, model, attempt) => {
    if (!usage || typeof usage !== 'object') return;
    const inputTokens = usage.inputTokens ?? usage.input_tokens;
    const outputTokens = usage.outputTokens ?? usage.output_tokens;
    const cacheReadInputTokens = usage.cacheReadTokens ?? usage.cache_read_input_tokens ?? usage.cached_input_tokens;
    const cacheCreationInputTokens = usage.cacheWriteTokens ?? usage.cache_creation_input_tokens ?? usage.cache_write_input_tokens;
    if ([inputTokens, outputTokens, cacheReadInputTokens, cacheCreationInputTokens].every((value) => value == null)) return;
    const ordinal = next(attempt);
    tokenEventsByAttempt.set(attempt, (tokenEventsByAttempt.get(attempt) ?? 0) + 1);
    monitor.recordTokenUsage({
      generationId,
      sourceKey: `${backendName}:${attempt}:request:${ordinal}`,
      measuredAt: Date.now(),
      model: model ?? usage.model ?? fallbackModel,
      inputTokens: inputTokens == null
        ? (cacheReadInputTokens == null && cacheCreationInputTokens == null ? null : Number(cacheReadInputTokens ?? 0) + Number(cacheCreationInputTokens ?? 0))
        : Number(inputTokens),
      outputTokens: outputTokens == null ? null : Number(outputTokens),
      cacheReadInputTokens: cacheReadInputTokens == null ? null : Number(cacheReadInputTokens),
      cacheCreationInputTokens: cacheCreationInputTokens == null ? null : Number(cacheCreationInputTokens),
    });
  };

  const handler = (event, { attempt = 1 } = {}) => {
    if (!generationId || !event) return;
    if (backendName === 'commandcode') {
      if (event.type === 'acp_update' && event.update) {
        const u = event.update;
        if (u.sessionUpdate === 'usage_update' && u.usage) recordUsage(u.usage, u.model, attempt);
        if (u.sessionUpdate === 'tool_call') startTool(u.name ?? u.title, u.toolCallId, attempt, u.model);
        if (u.sessionUpdate === 'tool_call_update' && (u.status === 'completed' || u.status === 'failed' || u.status === 'error')) {
          finishTool(u.name ?? u.title, u.toolCallId, attempt, u.status === 'completed' ? 'success' : 'failure');
        }
        return;
      }
      const item = event.event;
      if (event.type !== 'event' || !item) return;
      if (item.type === 'model_request_end') recordUsage(item.usage, item.model, attempt);
      const callId = item.toolCallId ?? item.toolUseId ?? item.callId ?? item.toolId ?? item.id;
      if (item.type === 'tool_queued') startTool(item.toolName, callId, attempt, item.model);
      if (item.type === 'tool_completed') finishTool(item.toolName, callId, attempt, item.isError || item.error ? 'failure' : 'success');
      if (item.type === 'tool_denied') finishTool(item.toolName, callId, attempt, 'failure');
      return;
    }

    if (backendName === 'opencode') {
      // Modo CLI (`opencode run --format json`)
      if (event.type === 'step_finish' && event.part?.tokens) {
        const t = event.part.tokens;
        recordUsage({
          inputTokens: [t.input, t.cache?.read, t.cache?.write].some((v) => v != null)
            ? Number(t.input ?? 0) + Number(t.cache?.read ?? 0) + Number(t.cache?.write ?? 0)
            : null,
          outputTokens: t.output ?? null,
          cacheReadTokens: t.cache?.read ?? null,
          cacheWriteTokens: t.cache?.write ?? null,
        }, event.part.model, attempt);
        return;
      }
      if (event.type === 'tool_use') {
        const toolName = event.part?.tool ?? event.tool;
        const callId = event.part?.callID ?? event.part?.id;
        const status = event.part?.state?.status;
        if (status === 'completed' || status === 'error') {
          startTool(toolName, callId, attempt, event.part?.model);
          finishTool(toolName, callId, attempt, status === 'error' ? 'failure' : 'success');
        } else {
          startTool(toolName, callId, attempt, event.part?.model);
        }
        return;
      }
      // Modo ACP (`session/update`)
      if (event.type === 'acp_update' && event.update) {
        const u = event.update;
        if (u.sessionUpdate === 'usage_update' && u.usage) recordUsage(u.usage, u.model, attempt);
        if (u.sessionUpdate === 'tool_call') startTool(u.name ?? u.title, u.toolCallId, attempt, u.model);
        if (u.sessionUpdate === 'tool_call_update' && (u.status === 'completed' || u.status === 'failed' || u.status === 'error')) {
          finishTool(u.name ?? u.title, u.toolCallId, attempt, u.status === 'completed' ? 'success' : 'failure');
        }
      }
      return;
    }

    if (backendName === 'codex') {
      if (event.type === 'turn.completed') recordUsage(event.usage, event.model, attempt);
      const item = event.item;
      if (!item) return;
      if (event.type === 'item.started' && item.type === 'web_search') startTool('web_search', item.id, attempt, event.model);
      if (event.type === 'item.completed' && item.type === 'web_search') finishTool('web_search', item.id, attempt, item.status === 'failed' ? 'failure' : 'success');
      return;
    }

    if (event.type === 'assistant') {
      const message = event.message ?? {};
      for (const block of message.content ?? []) {
        if (block.type === 'tool_use') startTool(block.name, block.id, attempt, message.model);
      }
    } else if (event.type === 'user') {
      const message = event.message ?? {};
      for (const block of message.content ?? []) {
        if (block.type === 'tool_result') finishTool(block.name ?? block.tool_name, block.tool_use_id, attempt, block.is_error ? 'failure' : 'success');
      }
    }
  };
  handler.hasTokenEvents = (attempt = undefined) => attempt == null
    ? [...tokenEventsByAttempt.values()].some((count) => count > 0)
    : (tokenEventsByAttempt.get(attempt) ?? 0) > 0;
  return handler;
}
