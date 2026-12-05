import { runMigrations } from './db/migrate';
import { claimEvent, completeSuccess } from './worker/queue';

const workerId = process.env.WORKER_ID ?? `worker-${process.pid}`;
const POLL_MS = Number(process.env.POLL_MS ?? 500);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  await runMigrations();
  console.log(`${workerId} started`);

  while (true) {
    try {
      const ev = await claimEvent(workerId);
      if (!ev) {
        await sleep(POLL_MS);
        continue;
      }

      console.log(`${workerId} claimed ${ev.eventId} (attempt ${ev.attemptNumber})`);

      // Phase 3 adds the simulate behaviour here.
      // For now every event just succeeds.
      const ok = await completeSuccess(ev, workerId);
      console.log(
        ok
          ? `${workerId} finished ${ev.eventId}`
          : `${workerId} lost ownership of ${ev.eventId}, wrote nothing`,
      );
    } catch (err) {
      // Temporary: Phase 3 replaces this with proper retry handling.
      console.error(`${workerId} error`, err);
      await sleep(POLL_MS);
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});