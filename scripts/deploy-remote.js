// Dispara o deploy no servidor Linux por SSH (npm run deploy). O servidor roda
// ~/deploy_bot.sh (cópia de scripts/deploy_bot.sh), que puxa o git e reinicia o pm2.
// Variáveis lidas do .env (carregado pelo --env-file-if-exists do npm script):
//   SSH_IP (192.168.18.79), SSH_USER (marcelo), SSH_KEY_LOCATION (vazio),
//   SSH_DEPLOY_SCRIPT (/home/marcelo/deploy_bot.sh) e, repassadas ao script,
//   BOT_REPO_DIR, BOT_BRANCH, BOT_PM2_APP.
import { spawn } from 'node:child_process';

const env = (key) => process.env[key]?.trim() || '';
const sshIp = env('SSH_IP') || '192.168.18.79';
const sshUser = env('SSH_USER') || 'marcelo';
const sshKeyLocation = env('SSH_KEY_LOCATION');
const deployScript = env('SSH_DEPLOY_SCRIPT') || '/home/marcelo/deploy_bot.sh';

const shellQuote = (value) => `'${value.replace(/'/g, "'\\''")}'`;
const envPrefix = ['BOT_REPO_DIR', 'BOT_BRANCH', 'BOT_PM2_APP']
  .filter((key) => env(key))
  .map((key) => `${key}=${shellQuote(env(key))}`)
  .join(' ');
const remoteCommand = `${envPrefix ? `${envPrefix} ` : ''}bash ${shellQuote(deployScript)}`;

const sshArgs = [...(sshKeyLocation ? ['-i', sshKeyLocation] : []), `${sshUser}@${sshIp}`, remoteCommand];
const child = spawn('ssh', sshArgs, { stdio: 'inherit' });
child.on('error', (err) => {
  console.error(`não consegui executar o ssh: ${err.message}`);
  process.exit(1);
});
child.on('exit', (code) => process.exit(code ?? 1));
