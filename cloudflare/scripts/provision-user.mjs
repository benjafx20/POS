import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { makePasswordHash as createPasswordHash } from '../src/passwords.js';

const ROLES = new Set(['Administrador', 'Vendedor']);

export async function makePasswordHash(password) {
  if (password.length < 8) throw new Error('La contraseña debe tener al menos 8 caracteres.');
  return createPasswordHash(password);
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    if (key === '--remote' || key === '--local') continue;
    if (!['--database', '--username', '--role'].includes(key) || !argv[i + 1] || argv[i + 1].startsWith('--')) {
      throw new Error('Uso: node scripts/provision-user.mjs --database <D1_NAME> --remote|--local --username <usuario> --role Administrador|Vendedor');
    }
    args[key.slice(2)] = argv[++i];
  }
  const modes = argv.filter((item) => item === '--remote' || item === '--local');
  if (modes.length !== 1) throw new Error('Elige exactamente uno: --remote o --local.');
  args.remote = modes[0] === '--remote';
  return args;
}

function readHidden(prompt) {
  const input = process.stdin;
  if (!input.isTTY || typeof input.setRawMode !== 'function') {
    throw new Error('Se requiere una terminal interactiva para capturar la contraseña sin mostrarla.');
  }
  return new Promise((resolve, reject) => {
    let value = '';
    const finish = (error) => {
      input.removeListener('data', onData);
      input.setRawMode(false);
      input.pause();
      process.stdout.write('\n');
      if (error) reject(error);
      else resolve(value);
    };
    const onData = (chunk) => {
      for (const char of chunk.toString()) {
        if (char === '\u0003') return finish(new Error('Cancelado.'));
        if (char === '\r' || char === '\n') return finish();
        if (char === '\u007f' || char === '\b') value = [...value].slice(0, -1).join('');
        else if (char >= ' ') value += char;
      }
    };
    process.stdout.write(prompt);
    input.setRawMode(true);
    input.resume();
    input.on('data', onData);
  });
}

const sqlString = (value) => `'${String(value).replaceAll("'", "''")}'`;

async function main(argv) {
  const args = parseArgs(argv);
  const username = args.username?.trim();
  if (!args.database || !username || username.length > 150) throw new Error('Database y usuario son obligatorios (máximo 150 caracteres).');
  if (!ROLES.has(args.role)) throw new Error('Rol inválido. Usa Administrador o Vendedor.');
  const password = await readHidden('Contraseña nueva (mínimo 12 caracteres): ');
  const confirmation = await readHidden('Repite la contraseña: ');
  if (password !== confirmation) throw new Error('Las contraseñas no coinciden.');
  const hash = await makePasswordHash(password);
  const command = `INSERT INTO users(username,password_hash,role,active) VALUES(${sqlString(username)},${sqlString(hash)},${sqlString(args.role)},1);`;
  const mode = args.remote ? '--remote' : '--local';
  const result = spawnSync('npx', ['--no-install', 'wrangler', 'd1', 'execute', args.database, mode, '--command', command], { stdio: 'inherit' });
  if (result.error) throw new Error(`No se pudo ejecutar Wrangler: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`Wrangler terminó con código ${result.status}. No se sobrescribieron usuarios existentes.`);
  console.log(`Usuario ${username} creado con rol ${args.role}.`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
