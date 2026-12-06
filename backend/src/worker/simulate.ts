export type Simulation =
  | { kind: 'ok' }
  | { kind: 'fail_then_succeed'; n: number }
  | { kind: 'always_fail' }
  | { kind: 'slow'; seconds: number };

const MAX_SLOW_SECONDS = Number(process.env.MAX_SLOW_SECONDS ?? 600);

// Never throws. Unknown or malformed values fall back to ok.
export function parseSimulate(value: unknown): Simulation {
  if (typeof value !== 'string') return { kind: 'ok' };
  const v = value.trim();

  if (v === 'always_fail') return { kind: 'always_fail' };

  const fts = /^fail_then_succeed:(\d+)$/.exec(v);
  if (fts) return { kind: 'fail_then_succeed', n: Number(fts[1]) };

  const slow = /^slow:(\d+(?:\.\d+)?)$/.exec(v);
  if (slow) {
    return { kind: 'slow', seconds: Math.min(Number(slow[1]), MAX_SLOW_SECONDS) };
  }

  return { kind: 'ok' };
}