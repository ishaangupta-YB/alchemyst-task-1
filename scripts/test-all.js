// @ts-check
/**
 * Single-command full verification suite.
 *
 * Runs unit tests, the agent-server TypeScript build, the Next.js build,
 * foreground smoke, and background daemon regressions. Build and integration
 * steps that do not contend for the same ports are run concurrently so the
 * suite completes within the default ~120s shell timeout.
 */
const { spawn, spawnSync } = require('child_process');
const net = require('net');

const {
  UI_PORT,
  BACKEND_PORT,
  AGENT_SERVER_INTEGRATION_PORT,
  AGENT_SERVER_CONTROLLER_CHAOS_PORT,
} = require('./port-config');

// Use faster mock-agent streaming/tool delays during verification so lifecycle
// tests that exercise the full stack (smoke, daemon, stuck-recovery, teardown)
// do not dominate the suite runtime. These values only affect the mock backend;
// production defaults apply when the env vars are not set.
process.env.AGENT_SERVER_TOKEN_DELAY_MS = process.env.AGENT_SERVER_TOKEN_DELAY_MS || '5';
process.env.AGENT_SERVER_TOOL_EXEC_DELAY_MS = process.env.AGENT_SERVER_TOOL_EXEC_DELAY_MS || '50';
process.env.AGENT_SERVER_TOOL_RESUME_DELAY_MS = process.env.AGENT_SERVER_TOOL_RESUME_DELAY_MS || '50';

const ROOT = process.cwd();

const ALL_PORTS = [UI_PORT, BACKEND_PORT, AGENT_SERVER_INTEGRATION_PORT, AGENT_SERVER_CONTROLLER_CHAOS_PORT];
if (new Set(ALL_PORTS).size !== ALL_PORTS.length) {
  console.error(
    '[test:all] FAIL: UI, backend, agent-server integration and controller-chaos ports must be distinct. ' +
      `Got UI=${UI_PORT}, backend=${BACKEND_PORT}, integration=${AGENT_SERVER_INTEGRATION_PORT}, controller-chaos=${AGENT_SERVER_CONTROLLER_CHAOS_PORT}.`,
  );
  process.exit(1);
}

// Number of Jest tests and suites observed at the last green verification.
// These guards catch a whole suite or test file being silently skipped while
// still exiting 0, which would otherwise make test:all report PASS with less
// coverage than expected.
const EXPECTED_JEST_TEST_COUNT = 132;
const EXPECTED_JEST_SUITE_COUNT = 9;

// Integration assertions observed at the last green agent-server verification.
// This guard catches a whole integration flow being accidentally skipped or the
// results line format changing undetected.
const EXPECTED_AGENT_SERVER_PASSED = 30;

const STEP_TIMEOUT_MS = parseInt(process.env.TEST_ALL_STEP_TIMEOUT_MS || '600000', 10);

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
  const controllerChaos = await isPortListening(AGENT_SERVER_CONTROLLER_CHAOS_PORT);
  if (backend || ui || integration || controllerChaos) {
    throw new Error(
      `Ports are still in use after cleanup: backend=${backend} ui=${ui} agent-server-integration=${integration} controller-chaos=${controllerChaos}`,
    );
  }
}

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

/**
 * Format a duration in milliseconds as a human-readable string.
 *
 * @param {number} ms
 * @returns {string}
 */
function formatDuration(ms) {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

/**
 * Run a single verification step.
 *
 * @param {string} command
 * @param {string[]} args
 * @param {string} label
 * @param {{ env?: NodeJS.ProcessEnv, capture?: boolean, stream?: boolean }} [options]
 * @returns {Promise<{ stdout: string, stderr: string }>}
 */
function runStep(command, args, label, options = {}) {
  return new Promise((resolve, reject) => {
    const { env = process.env, capture = false, stream = false } = options;
    const stdio = capture || stream ? 'pipe' : 'inherit';
    const startedAt = Date.now();
    console.log(`[test:all] running: ${label} (timeout ${STEP_TIMEOUT_MS}ms)`);

    const child = spawn(command, args, {
      cwd: ROOT,
      stdio,
      env,
    });

    let stdout = '';
    let stderr = '';

    if (child.stdout) {
      child.stdout.on('data', (data) => {
        stdout += data.toString();
        if (stream) process.stdout.write(data);
      });
    }

    if (child.stderr) {
      child.stderr.on('data', (data) => {
        stderr += data.toString();
        if (stream) process.stderr.write(data);
      });
    }

    const timer = setTimeout(() => {
      const elapsed = Date.now() - startedAt;
      child.kill('SIGTERM');
      reject(new Error(`${label} timed out after ${formatDuration(STEP_TIMEOUT_MS)} (${formatDuration(elapsed)} elapsed)`));
    }, STEP_TIMEOUT_MS);

    child.on('exit', (code) => {
      clearTimeout(timer);
      const elapsed = Date.now() - startedAt;
      if (code === 0) {
        console.log(`[test:all] finished: ${label} in ${formatDuration(elapsed)}`);
        resolve({ stdout, stderr });
      } else {
        if (capture && !stream) {
          process.stdout.write(stdout);
          process.stderr.write(stderr);
        }
        reject(new Error(`${label} exited with code ${code} after ${formatDuration(elapsed)}`));
      }
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      const elapsed = Date.now() - startedAt;
      reject(new Error(`${label} failed to start after ${formatDuration(elapsed)}: ${err.message}`));
    });
  });
}

async function main() {
  const suiteStartedAt = Date.now();
  let failedStep = null;
  let exitCode = 0;

  try {
    cleanup();
    await assertPortsFree();

    await runStep('npm', ['run', 'test:setsid-guard'], 'setsid guard regression test');
    await runStep('npm', ['run', 'test:redirect-guard'], 'redirect guard regression test');
    await runStep('npm', ['run', 'test:nohup-guard'], 'nohup guard regression test');

    const jestResult = await runStep('npm', ['test'], 'Jest unit tests', {
      capture: true,
      stream: true,
    });
    assertTestCount('Jest unit tests', jestResult.stdout + jestResult.stderr);

    // Type-checking and the agent-server build are independent; run them
    // concurrently to avoid serialising their wall-clock time.
    await Promise.all([
      runStep('npm', ['run', 'typecheck'], 'TypeScript project-wide type check'),
      runStep('npm', ['run', 'build:backend'], 'agent-server TypeScript build'),
    ]);

    // The agent-server integration, chaos and controller-chaos tests need the
    // backend build, but not the Next.js build. Run all four in parallel to
    // stay within the default shell timeout; the chaos tests use distinct ports.
    const CHAOS_PORT = 4749;
    const [agentResult, chaosResult, controllerChaosResult] = await Promise.all([
      runStep('npm', ['run', 'test:agent-server'], 'agent-server integration test', {
        env: {
          ...process.env,
          AGENT_SERVER_TEST_PORT: String(AGENT_SERVER_INTEGRATION_PORT),
          AGENT_SERVER_HEARTBEAT_INTERVAL_MS: '500',
          AGENT_SERVER_PONG_TIMEOUT_MS: '500',
        },
        capture: true,
        stream: true,
      }),
      runStep('npm', ['run', 'test:agent-server:chaos'], 'agent-server chaos regression test', {
        env: {
          ...process.env,
          AGENT_SERVER_CHAOS_PORT: String(CHAOS_PORT),
          AGENT_SERVER_CHAOS_TRIALS: '2',
          AGENT_SERVER_CHAOS_TRIAL_MS: '6000',
          AGENT_SERVER_HEARTBEAT_INTERVAL_MS: '1500',
          AGENT_SERVER_PONG_TIMEOUT_MS: '1000',
          AGENT_SERVER_TOKEN_DELAY_MS: '5',
          AGENT_SERVER_TOOL_EXEC_DELAY_MS: '50',
          AGENT_SERVER_TOOL_RESUME_DELAY_MS: '50',
        },
        capture: true,
        stream: true,
      }),
      runStep('npm', ['run', 'test:controller:chaos'], 'controller chaos integration test', {
        env: {
          ...process.env,
          AGENT_SERVER_CONTROLLER_CHAOS_PORT: String(AGENT_SERVER_CONTROLLER_CHAOS_PORT),
          AGENT_SERVER_CONTROLLER_CHAOS_TRIALS: '2',
          AGENT_SERVER_HEARTBEAT_INTERVAL_MS: '1500',
          AGENT_SERVER_PONG_TIMEOUT_MS: '1000',
          AGENT_SERVER_TOKEN_DELAY_MS: '5',
          AGENT_SERVER_TOOL_EXEC_DELAY_MS: '50',
          AGENT_SERVER_TOOL_RESUME_DELAY_MS: '50',
        },
        capture: true,
        stream: true,
      }),
      runStep('npm', ['run', 'build'], 'Next.js production build', { stream: true }),
    ]);
    assertAgentServerCount(
      'agent-server integration test',
      agentResult.stdout + agentResult.stderr,
    );
    if (!(chaosResult.stdout + chaosResult.stderr).includes('passed with zero violations')) {
      throw new Error(
        'agent-server chaos regression test did not report zero violations',
      );
    }
    if (
      !(controllerChaosResult.stdout + controllerChaosResult.stderr).includes('violation-free')
    ) {
      throw new Error(
        'controller chaos integration test did not report a violation-free run',
      );
    }

    // Lifecycle tests manage the same ports and must stay serial.
    await runStep('npm', ['run', 'test:smoke'], 'foreground smoke test');
    await runStep('npm', ['run', 'test:daemon'], 'background daemon regression test');
    await runStep(
      'npm',
      ['run', 'test:stuck-recovery'],
      'stuck-iteration recovery regression test',
    );
    await runStep(
      'npm',
      ['run', 'test:start-all-teardown'],
      'foreground launcher child-teardown regression test',
    );
  } catch (err) {
    failedStep = /** @type {Error} */ (err).message;
    exitCode = 1;
  }

  cleanup();
  await assertPortsFree();

  const totalElapsed = Date.now() - suiteStartedAt;
  if (failedStep) {
    console.error(`\n[test:all] FAIL: ${failedStep} (total elapsed ${formatDuration(totalElapsed)})`);
  } else {
    console.log(`\n[test:all] PASS: all verification steps completed successfully in ${formatDuration(totalElapsed)}`);
  }

  return exitCode;
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error('\n[test:all] FAIL:', err.message);
    process.exit(1);
  });
