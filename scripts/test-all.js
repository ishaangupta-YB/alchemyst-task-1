// @ts-check
/**
 * Single-command full verification suite.
 *
 * Runs unit tests, build, foreground smoke, and background daemon regression
 * sequentially. This makes it easy to confirm that a change has not regressed
 * any of the launch/verification paths that were hardened while unsticking the
 * previous run.
 */
const { spawnSync } = require('child_process');

const ROOT = process.cwd();

const steps = [
  ['npm', ['test'], 'Jest unit tests'],
  ['npm', ['run', 'build'], 'Next.js production build'],
  ['npm', ['run', 'test:smoke'], 'foreground smoke test'],
  ['npm', ['run', 'test:daemon'], 'background daemon regression test'],
  ['npm', ['run', 'test:stuck-recovery'], 'stuck-iteration recovery regression test'],
];

for (const [command, args, label] of steps) {
  console.log(`\n[test:all] running: ${label}`);
  const result = spawnSync(command, args, {
    cwd: ROOT,
    stdio: 'inherit',
  });

  if (result.status !== 0) {
    console.error(`\n[test:all] FAIL: ${label} exited with code ${result.status ?? 'unknown'}`);
    process.exit(result.status ?? 1);
  }
}

console.log('\n[test:all] PASS: all verification steps completed successfully');
