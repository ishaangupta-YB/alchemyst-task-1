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

function cleanup() {
  console.log('\n[test:all] cleaning any existing or leftover background processes');
  // stop:all:bg handles the normal pidfile, legacy /tmp/startall.* files, and
  // kills any remaining listeners on ports 3000/4747 via fuser. It exits 0 when
  // nothing needs to be cleaned, so this is safe to run as both pre/post flight.
  spawnSync('npm', ['run', 'stop:all:bg'], {
    cwd: ROOT,
    stdio: 'inherit',
  });
}

let failedStep = null;
let exitCode = 0;

cleanup();

for (const [command, args, label] of steps) {
  console.log(`\n[test:all] running: ${label}`);
  const result = spawnSync(command, args, {
    cwd: ROOT,
    stdio: 'inherit',
  });

  if (result.status !== 0 || result.error) {
    failedStep = label;
    exitCode = result.status ?? 1;
    break;
  }
}

cleanup();

if (failedStep) {
  console.error(`\n[test:all] FAIL: ${failedStep} exited with code ${exitCode}`);
} else {
  console.log('\n[test:all] PASS: all verification steps completed successfully');
}

process.exit(exitCode);
