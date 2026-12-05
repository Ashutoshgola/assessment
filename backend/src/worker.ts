import { runMigrations } from './db/migrate';
import { pool } from './db/pool';

const workerId = process.env.WORKER_ID ?? `worker-${process.pid}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  await runMigrations();
  console.log(`${workerId} started`);

  while (true) {
    await pool.query('SELECT 1');
    await sleep(1000);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});