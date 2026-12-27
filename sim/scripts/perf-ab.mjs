// A/B frame times of two builds of the sim (e.g. main in another worktree vs this branch),
// each served by its own `pnpm dev`, measured alternately so a busy, shared GPU or CPU
// weighs on both alike. Runs scripts/perf.mjs against each port in turn, --rounds times,
// and prints the median of every number per build, with the spread across rounds.
//   node scripts/perf-ab.mjs --a 5204 --b 5203 [--rounds 3] [--label-a main] [--label-b branch]
//        -- <perf.mjs arguments, e.g. --uncapped --route drone --seconds 20>
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const split = process.argv.indexOf('--');
const own = process.argv.slice(2, split < 0 ? undefined : split);
const perfArgs = split < 0 ? [] : process.argv.slice(split + 1);
const arg = (name, fallback) => (own.includes(name) ? own[own.indexOf(name) + 1] : fallback);
const builds = [
  { label: arg('--label-a', 'A'), port: arg('--a', '5204') },
  { label: arg('--label-b', 'B'), port: arg('--b', '5203') },
];
const rounds = Number(arg('--rounds', 3));
const dir = mkdtempSync(join(tmpdir(), 'perf-ab-'));
const perf = new URL('./perf.mjs', import.meta.url).pathname;

const results = builds.map(() => []);
for (let r = 0; r < rounds; r++) {
  // Alternate which goes first, so neither always gets the quieter half of a round.
  const order = r % 2 ? [1, 0] : [0, 1];
  for (const i of order) {
    const out = join(dir, `${i}-${r}.json`);
    execFileSync('node', [perf, ...perfArgs, '--json', out], {
      env: { ...process.env, SIM_PORT: builds[i].port },
      stdio: ['ignore', 'inherit', 'inherit'],
    });
    results[i].push(...JSON.parse(readFileSync(out, 'utf8')));
  }
}

const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
const fields = [
  ['fps', (r) => r.fps],
  ['mean', (r) => r.interval.mean],
  ['p50', (r) => r.interval.p50],
  ['p95', (r) => r.interval.p95],
  ['p99', (r) => r.interval.p99],
  ['max', (r) => r.interval.max],
  ['>33ms %', (r) => (100 * r.over33) / r.frames],
  ['>50ms %', (r) => (100 * r.over50) / r.frames],
  ['cpu', (r) => r.cpu.mean],
];
const names = [...new Set(results.flat().map((r) => r.name))];
console.log(`\nMedians over ${rounds} rounds (min-max in brackets); frame times in ms`);
for (const name of names) {
  console.log(`\n${name}`);
  console.log(`  ${''.padEnd(9)}${builds.map((b) => b.label.padStart(22)).join('')}`);
  for (const [field, get] of fields) {
    const cells = results.map((rs) => {
      const xs = rs.filter((r) => r.name === name).map(get);
      return `${median(xs).toFixed(1)} (${Math.min(...xs).toFixed(0)}-${Math.max(...xs).toFixed(0)})`;
    });
    console.log(`  ${field.padEnd(9)}${cells.map((c) => c.padStart(22)).join('')}`);
  }
}
