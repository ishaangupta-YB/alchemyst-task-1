// @ts-check
/**
 * Single-command full verification suite.
 *
 * Runs unit tests, the agent-server TypeScript build, the Next.js build,
 * foreground smoke, and background daemon regression sequentially. This makes
 * it easy to confirm that a change has not regressed any of the
 * launch/verification paths that were hardened while unsticking the previous
 * run.
 */
const { spawnSync } = require('child_process');

const ROOT = process.cwd();

const steps = [
  ['npm', ['run', 'test:setsid-guard'], 'setsid guard regression test'],
  ['npm', ['run', 'test:redirect-guard'], 'redirect guard regression test'],
  ['npm', ['run', 'test:nohup-guard'], 'nohup guard regression test'],
  ['npm', ['test'], 'Jest unit tests'],
  ['npm', ['run', 'build:backend'], 'agent-server TypeScript build'],
  ['npm', ['run', 'build'], 'Next.js production build'],
  ['npm', ['run', 'test:smoke'], 'foreground smoke test'],
  ['npm', ['run', 'test:daemon'], 'background daemon regression test'],
  ['npm', ['run', 'test:stuck-recovery'], 'stuck-iteration recovery regression test'],
  ['npm', ['run', 'test:start-all-teardown'], 'foreground launcher child-teardown regression test'],
];

const STEP_TIMEOUT_MS = parseInt(process.env.TEST_ALL_STEP_TIMEOUT_MS || '600000', 10);

function cleanup() {
  console.log('\n[test:all] cleaning any existing or leftover background processes');
  // stop:all:bg handles the normal pidfile, legacy /tmp/startall.* files, and
  // kills any remaining listeners on ports 3000/4747 via fuser. It exits 0 when
  // nothing needs to be cleaned, so this is safe to run as both pre/post flight.
  spawnSync('npm', ['run', 'stop:all:bg'], {
    cwd: ROOT,
    stdio: 'inherit',
    timeout: 60000,
  });
}

let failedStep = null;
let exitCode = 0;

cleanup();

for (const [command, args, label] of steps) {
  console.log(`\n[test:all] running: ${label} (timeout ${STEP_TIMEOUT_MS}ms)`);
  const result = spawnSync(command, args, {
    cwd: ROOT,
    stdio: 'inherit',
    timeout: STEP_TIMEOUT_MS,
  });

  if (result.error && result.error.code === 'ETIMEDOUT') {
    failedStep = `${label} (timed out after ${STEP_TIMEOUT_MS}ms)`;
    exitCode = 124;
    break;
  }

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
