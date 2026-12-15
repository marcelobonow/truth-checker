// Modelos do backend OpenCode (BACKEND = 'opencode' em settings.js).
// Ids no formato `provider/model` de `opencode models` (ex.: opencode/big-pickle,
// opencode/minimax-m2.5-free, openrouter/qwen/qwen3-coder:free). null = padrão do CLI.

export const MODEL = {
  // O padrão de respostas web/full fica no models.db (/model-default).
  vision: null, // descrição de imagens (IMAGES em settings.js); null = mesmo do web
};

// Lista dinâmica via `opencode models` (ao iniciar e a cada MODEL_REFRESH_HOURS horas;
// 0 = só ao iniciar).
export const MODEL_REFRESH_HOURS = 6;

// Esconde do /model, /model-default e /model-list modelos com saída acima deste teto.
// Modelos gratuitos ou sem preço informado continuam visíveis.
export const MODEL_MAX_OUTPUT_USD = 10;

// Destaques no autocomplete (priorizando modelos gratuitos do OpenCode).
export const MODEL_CHOICES = [
  { model: 'opencode/big-pickle', effort: null, nome: 'Big Pickle (free)' },
  { model: 'opencode/minimax-m2.5-free', effort: null, nome: 'MiniMax M2.5 (free)' },
  { model: 'opencode/nemotron-3-super-free', effort: null, nome: 'Nemotron 3 Super (free)' },
  { model: 'opencode/trinity-large-preview-free', effort: null, nome: 'Trinity Large Preview (free)' },
];

// Esforço/variant por modo (ex.: 'low' | 'medium' | 'high'). null = padrão do modelo.
export const EFFORT = {
  web: 'low',
  full: 'low',
  vision: null,
};

// O OpenCode não expõe atualmente um limite de turnos equivalente a --max-turns.
export const WEB_MAX_TURNS = null;
