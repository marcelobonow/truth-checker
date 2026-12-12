import { DatabaseSync } from 'node:sqlite';

// Preferências de cada usuário (/settings). Sem linha no banco, vale o padrão.
export const DEFAULT_USER_SETTINGS = Object.freeze({ waitMessages: true });

export function createUserSettingsStore(filePath, { onError = console.error } = {}) {
  const db = new DatabaseSync(filePath);
  db.exec(`CREATE TABLE IF NOT EXISTS user_settings (
    user_id TEXT PRIMARY KEY,
    wait_messages INTEGER NOT NULL DEFAULT 1
  )`);
  const selectOne = db.prepare('SELECT wait_messages FROM user_settings WHERE user_id = ?');
  const upsertWait = db.prepare(`INSERT INTO user_settings (user_id, wait_messages) VALUES (?, ?)
    ON CONFLICT(user_id) DO UPDATE SET wait_messages = excluded.wait_messages`);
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
      return row ? { waitMessages: row.wait_messages === 1 } : { ...DEFAULT_USER_SETTINGS };
    }, { ...DEFAULT_USER_SETTINGS }),
    setWaitMessages: (userId, enabled) => guard(() => {
      upsertWait.run(userId, enabled ? 1 : 0);
      return true;
    }, false),
    close: () => db.close(),
  };
}
