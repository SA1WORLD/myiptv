'use strict';

const { spawn } = require('node:child_process');
const { open, unlink } = require('node:fs/promises');
const { Pool } = require('pg');

function run(command, args, options) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { ...options, windowsHide: true });
    child.on('error', reject);
    child.on('exit', code => code === 0 ? resolve() : reject(new Error(command + ' failed')));
  });
}

async function backup(filename, url) {
  const file = await open(filename, 'wx', 0o600);
  try {
    await run('pg_dump', ['--format=custom', '--no-owner', '--no-acl'], {
      env: pgEnvironment(url),
      stdio: ['ignore', file.fd, 'ignore']
    });
    await file.sync();
    await file.close();
    await run('pg_restore', ['--list', filename], { stdio: 'ignore' });
  } catch (error) {
    await file.close();
    await unlink(filename);
    throw error;
  }
}

async function restore(filename, url) {
  const db = new Pool({ connectionString: url });
  try {
    const { rows: [target] } = await db.query(`
      SELECT EXISTS (
        SELECT FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname='public' AND c.relkind IN ('r','p','v','m','S','f')
      ) AS occupied
    `);
    if (target.occupied) throw new Error('Restore requires a new empty PostgreSQL database');
  } finally {
    await db.end();
  }
  await run('pg_restore', ['--dbname', decodeURIComponent(new URL(url).pathname.slice(1)), '--single-transaction',
    '--exit-on-error', '--no-owner', '--no-acl', filename], {
    env: pgEnvironment(url),
    stdio: 'ignore'
  });
}

function pgEnvironment(value) {
  const url = new URL(value);
  const env = {
    ...process.env,
    PGHOST: url.hostname.replace(/^\[|\]$/g, ''),
    PGPORT: url.port || '5432',
    PGDATABASE: decodeURIComponent(url.pathname.slice(1)),
    PGUSER: decodeURIComponent(url.username),
    PGPASSWORD: decodeURIComponent(url.password)
  };
  const sslmode = url.searchParams.get('sslmode');
  if (sslmode) env.PGSSLMODE = sslmode;
  return env;
}

async function main() {
  const [action, filename] = process.argv.slice(2);
  if (!filename) throw new Error('Usage: database-backup.js backup|restore <archive.dump>');
  if (action === 'backup' && process.env.DATABASE_URL) {
    await backup(filename, process.env.DATABASE_URL);
  } else if (action === 'restore' && process.env.RESTORE_DATABASE_URL) {
    await restore(filename, process.env.RESTORE_DATABASE_URL);
  } else {
    throw new Error('Set DATABASE_URL for backup or RESTORE_DATABASE_URL for restore');
  }
  console.log(action + ' completed');
}

main().catch(error => {
  console.error(error.code || error.message);
  process.exitCode = 1;
});
