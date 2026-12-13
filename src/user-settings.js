import { DatabaseSync } from 'node:sqlite';

// Preferências de cada usuário (/settings). Sem linha no banco, vale o padrão.
export const DEFAULT_USER_SETTINGS = Object.freeze({ waitMessages: true, expressiveReactions: true });

export function createUserSettingsStore(filePath, { onError = console.error } = {}) {
  const db = new DatabaseSync(filePath);
  db.exec(`CREATE TABLE IF NOT EXISTS user_settings (
    user_id TEXT PRIMARY KEY,
    wait_messages INTEGER NOT NULL DEFAULT 1,
    expressive_reactions INTEGER NOT NULL DEFAULT 1
  )`);
  // Bancos antigos só têm wait_messages: a coluna nova entra sem perder dados.
  const columns = db.prepare('PRAGMA table_info(user_settings)').all().map((row) => row.name);
  if (!columns.includes('expressive_reactions')) {
    db.exec('ALTER TABLE user_settings ADD COLUMN expressive_reactions INTEGER NOT NULL DEFAULT 1');
  }
  const selectOne = db.prepare('SELECT wait_messages, expressive_reactions FROM user_settings WHERE user_id = ?');
  const upsertWait = db.prepare(`INSERT INTO user_settings (user_id, wait_messages) VALUES (?, ?)
    ON CONFLICT(user_id) DO UPDATE SET wait_messages = excluded.wait_messages`);
  const upsertReactions = db.prepare(`INSERT INTO user_settings (user_id, expressive_reactions) VALUES (?, ?)
    ON CONFLICT(user_id) DO UPDATE SET expressive_reactions = excluded.expressive_reactions`);
  const guard = (fn, fallback) => {
    try {
      return fn();
    } catch (err) {
      onError(`falha no user-settings.db: ${err.message}`);
      return fallback;
    }
  };

  return {
    get: (userId) => guard(() => {
      const row = selectOne.get(userId);
      return row
        ? { waitMessages: row.wait_messages === 1, expressiveReactions: row.expressive_reactions === 1 }
        : { ...DEFAULT_USER_SETTINGS };
    }, { ...DEFAULT_USER_SETTINGS }),
    setWaitMessages: (userId, enabled) => guard(() => {
      upsertWait.run(userId, enabled ? 1 : 0);
      return true;
    }, false),
    setExpressiveReactions: (userId, enabled) => guard(() => {
      upsertReactions.run(userId, enabled ? 1 : 0);
      return true;
    }, false),
    close: () => db.close(),
  };
}
