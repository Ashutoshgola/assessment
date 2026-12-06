import { runMigrations } from './db/migrate';
import {
  claimEvent,
  completeFailure,
  completeSuccess,
  extendLease,
  recoverExpired,
} from './worker/queue';
import { parseSimulate } from './worker/simulate';

const workerId = process.env.WORKER_ID ?? `worker-${process.pid}`;
const POLL_MS = Number(process.env.POLL_MS ?? 500);
const LEASE_SECONDS = Number(process.env.LEASE_SECONDS ?? 30);
const HEARTBEAT_MS = (LEASE_SECONDS * 1000) / 3;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function runBusinessLogic(ev: { payload: any; attemptNumber: number }) {
  const sim = parseSimulate(ev.payload?.data?.simulate);

  switch (sim.kind) {
    case 'always_fail':
      throw new Error('simulated: always_fail');
    case 'fail_then_succeed':
      if (ev.attemptNumber <= sim.n) {
        throw new Error(`simulated: fail_then_succeed:${sim.n} (attempt ${ev.attemptNumber})`);
      }
      return;
    case 'slow':
      await sleep(sim.seconds * 1000);
      return;
    case 'ok':
      return;
  }
}

async function main() {
  await runMigrations();
  console.log(`${workerId} started`);

  while (true) {
    try {
      await recoverExpired();

      const ev = await claimEvent(workerId);
      if (!ev) {
        await sleep(POLL_MS);
        continue;
      }

      console.log(`${workerId} claimed ${ev.eventId} (attempt ${ev.attemptNumber})`);

      // keep the lease alive while we work
      const heartbeat = setInterval(async () => {
        try {
          const stillMine = await extendLease(ev, workerId);
          if (!stillMine) console.log(`${workerId} lost the lease on ${ev.eventId}`);
        } catch (err) {
          console.error(`${workerId} heartbeat failed`, err);
        }
      }, HEARTBEAT_MS);

      let failure: string | null = null;
      try {
        await runBusinessLogic(ev);
      } catch (err: any) {
        failure = String(err?.message ?? err);
      } finally {
        clearInterval(heartbeat);
      }

      if (failure !== null) {
        const outcome = await completeFailure(ev, workerId, failure);
        console.log(`${workerId} ${ev.eventId} failed -> ${outcome}`);
        continue;
      }

      const ok = await completeSuccess(ev, workerId);
      console.log(
        ok
          ? `${workerId} finished ${ev.eventId}`
          : `${workerId} lost ownership of ${ev.eventId}, wrote nothing`,
      );
    } catch (err) {
      console.error(`${workerId} loop error`, err);
      await sleep(POLL_MS);
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});