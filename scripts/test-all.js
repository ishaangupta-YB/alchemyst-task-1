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
const net = require('net');

const {
  UI_PORT,
  BACKEND_PORT,
  AGENT_SERVER_INTEGRATION_PORT,
} = require('./port-config');

const ROOT = process.cwd();

if (UI_PORT === BACKEND_PORT || UI_PORT === AGENT_SERVER_INTEGRATION_PORT || BACKEND_PORT === AGENT_SERVER_INTEGRATION_PORT) {
  console.error(
    '[test:all] FAIL: UI, backend, and agent-server integration ports must be distinct. ' +
      `Got UI=${UI_PORT}, backend=${BACKEND_PORT}, integration=${AGENT_SERVER_INTEGRATION_PORT}.`,
  );
  process.exit(1);
}

// Number of Jest tests and suites observed at the last green verification.
// These guards catch a whole suite or test file being silently skipped while
// still exiting 0, which would otherwise make test:all report PASS with less
// coverage than expected.
const EXPECTED_JEST_TEST_COUNT = 131;
const EXPECTED_JEST_SUITE_COUNT = 9;

// Integration assertions observed at the last green agent-server verification.
// This guard catches a whole integration flow being accidentally skipped or the
// results line format changing undetected.
const EXPECTED_AGENT_SERVER_PASSED = 29;

const steps = [
  ['npm', ['run', 'test:setsid-guard'], 'setsid guard regression test'],
  ['npm', ['run', 'test:redirect-guard'], 'redirect guard regression test'],
  ['npm', ['run', 'test:nohup-guard'], 'nohup guard regression test'],
  ['npm', ['test'], 'Jest unit tests'],
  ['npm', ['run', 'typecheck'], 'TypeScript project-wide type check'],
  ['npm', ['run', 'build:backend'], 'agent-server TypeScript build'],
  ['npm', ['run', 'test:agent-server'], 'agent-server integration test'],
  ['npm', ['run', 'build'], 'Next.js production build'],
  ['npm', ['run', 'test:smoke'], 'foreground smoke test'],
  ['npm', ['run', 'test:daemon'], 'background daemon regression test'],
  ['npm', ['run', 'test:stuck-recovery'], 'stuck-iteration recovery regression test'],
  ['npm', ['run', 'test:start-all-teardown'], 'foreground launcher child-teardown regression test'],
];

function assertAgentServerCount(label, output) {
  const match = output.match(/Results:\s+(\d+)\s+passed,\s+(\d+)\s+failed/);
  if (!match) {
    throw new Error(`${label}: could not find agent-server results line in output`);
  }
  const passed = parseInt(match[1], 10);
  const failed = parseInt(match[2], 10);
  if (failed > 0) {
    throw new Error(`${label}: ${failed} integration assertion(s) failed`);
  }
  if (passed !== EXPECTED_AGENT_SERVER_PASSED) {
    throw new Error(
      `${label}: expected exactly ${EXPECTED_AGENT_SERVER_PASSED} integration assertions to pass, ` +
        `but ${passed} passed; a test flow may have been skipped or a new assertion added without updating the baseline.`,
    );
  }
}

function assertTestCount(label, output) {
  const testMatch = output.match(/Tests:\s+(\d+)\s+passed,\s+(\d+)\s+total/);
  if (!testMatch) {
    throw new Error(`${label}: could not find Jest test count in output`);
  }
  const testsPassed = parseInt(testMatch[1], 10);
  const testsTotal = parseInt(testMatch[2], 10);
  if (testsPassed !== testsTotal) {
    throw new Error(`${label}: not all tests passed (${testsPassed}/${testsTotal})`);
  }
  if (testsTotal !== EXPECTED_JEST_TEST_COUNT) {
    throw new Error(
      `${label}: expected exactly ${EXPECTED_JEST_TEST_COUNT} tests, but ${testsTotal} ran; ` +
        'a test file may have been skipped or duplicated.',
    );
  }

  const suiteMatch = output.match(/Test Suites:\s+(\d+)\s+passed,\s+(\d+)\s+total/);
  if (!suiteMatch) {
    throw new Error(`${label}: could not find Jest suite count in output`);
  }
  const suitesPassed = parseInt(suiteMatch[1], 10);
  const suitesTotal = parseInt(suiteMatch[2], 10);
  if (suitesPassed !== suitesTotal) {
    throw new Error(`${label}: not all test suites passed (${suitesPassed}/${suitesTotal})`);
  }
  if (suitesTotal !== EXPECTED_JEST_SUITE_COUNT) {
    throw new Error(
      `${label}: expected exactly ${EXPECTED_JEST_SUITE_COUNT} test suites, but ${suitesTotal} ran; ` +
        'a suite file may have been skipped or duplicated.',
    );
  }
}

function isPortListening(port, timeoutMs = 1000) {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => resolve(false));
    socket.once('timeout', () => {
      socket.destroy();
      resolve(false);
    });
    socket.connect(port, '127.0.0.1');
  });
}

async function assertPortsFree() {
  const backend = await isPortListening(BACKEND_PORT);
  const ui = await isPortListening(UI_PORT);
  const integration = await isPortListening(AGENT_SERVER_INTEGRATION_PORT);
  if (backend || ui || integration) {
    throw new Error(
      `Ports are still in use after cleanup: backend=${backend} ui=${ui} agent-server-integration=${integration}`,
    );
  }
}

const STEP_TIMEOUT_MS = parseInt(process.env.TEST_ALL_STEP_TIMEOUT_MS || '600000', 10);

function cleanup() {
  console.log('\n[test:all] cleaning any existing or leftover background processes');
  // stop:all:bg handles the normal pidfile, legacy /tmp/startall.* files, and
  // kills any remaining listeners on the configured UI/backend/integration ports
  // via fuser. It exits 0 when nothing needs to be cleaned, so this is safe to run
  // as both pre/post flight.
  spawnSync('npm', ['run', 'stop:all:bg'], {
    cwd: ROOT,
    stdio: 'inherit',
    timeout: 60000,
  });
}

async function main() {
  let failedStep = null;
  let exitCode = 0;

  cleanup();
  await assertPortsFree();

  for (const [command, args, label] of steps) {
    console.log(`\n[test:all] running: ${label} (timeout ${STEP_TIMEOUT_MS}ms)`);

    const isJest = label === 'Jest unit tests';
    const isAgentServer = label === 'agent-server integration test';
    const shouldPipe = isJest || isAgentServer;
    const result = spawnSync(command, args, {
      cwd: ROOT,
      stdio: shouldPipe ? 'pipe' : 'inherit',
      timeout: STEP_TIMEOUT_MS,
      env:
        label === 'agent-server integration test'
          ? {
              ...process.env,
              AGENT_SERVER_TEST_PORT: String(AGENT_SERVER_INTEGRATION_PORT),
            }
          : process.env,
    });

    if (result.error && result.error.code === 'ETIMEDOUT') {
      failedStep = `${label} (timed out after ${STEP_TIMEOUT_MS}ms)`;
      exitCode = 124;
      break;
    }

    if (result.status !== 0 || result.error) {
      if (shouldPipe && result.stdout) process.stdout.write(result.stdout);
      if (shouldPipe && result.stderr) process.stderr.write(result.stderr);
      failedStep = label;
      exitCode = result.status ?? 1;
      break;
    }

    if (isJest) {
      const stdout = result.stdout ? result.stdout.toString() : '';
      const stderr = result.stderr ? result.stderr.toString() : '';
      process.stdout.write(stdout);
      process.stderr.write(stderr);
      try {
        assertTestCount(label, stdout + stderr);
      } catch (err) {
        failedStep = err.message;
        exitCode = 1;
        break;
      }
    }

    if (isAgentServer) {
      const stdout = result.stdout ? result.stdout.toString() : '';
      const stderr = result.stderr ? result.stderr.toString() : '';
      process.stdout.write(stdout);
      process.stderr.write(stderr);
      try {
        assertAgentServerCount(label, stdout + stderr);
      } catch (err) {
        failedStep = err.message;
        exitCode = 1;
        break;
      }
    }
  }

  cleanup();
  await assertPortsFree();

  if (failedStep) {
    console.error(`\n[test:all] FAIL: ${failedStep} exited with code ${exitCode}`);
  } else {
    console.log('\n[test:all] PASS: all verification steps completed successfully');
  }

  return exitCode;
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error('\n[test:all] FAIL:', err.message);
    process.exit(1);
  });
