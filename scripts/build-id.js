// @ts-check
/**
 * Helpers for deciding whether the production Next.js bundle in `.next` is
 * stale relative to the current source tree.
 *
 * The build id written by `postbuild` is the git commit SHA at the moment the
 * bundle was created. Because `npm run start` rebuilds automatically via its
 * `prestart` script, the bundle is usually fresh enough. However, when someone
 * runs `NODE_ENV=production node server.js` directly, we want to refuse a
 * bundle that is truly stale (built from a commit whose source files are no
 * longer current) while avoiding false positives for commits that only touched
 * docs, tests, scripts, or iteration notes.
 *
 * "Fresh" means: the BUILD_ID is a valid git commit that is part of the current
 * branch history, and none of the files that actually affect the bundle have
 * changed since that commit.
 */
const { execFileSync } = require('child_process');

/** Paths that affect the Next.js production bundle and the custom server. */
const BUILD_INPUT_PATHS = [
  'src',
  'package.json',
  'next.config.mjs',
  'tsconfig.json',
  'server.js',
  'scripts/build-id.js',
];

function getGitHead(cwd = process.cwd()) {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd,
      timeout: 5000,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return null;
  }
}

/**
 * @param {string} sha
 * @param {string} [cwd]
 * @returns {boolean}
 */
function isValidCommit(sha, cwd = process.cwd()) {
  try {
    execFileSync('git', ['cat-file', '-t', sha], {
      cwd,
      timeout: 5000,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * @param {string} buildId
 * @param {string} head
 * @param {string} [cwd]
 * @returns {boolean}
 */
function isAncestor(buildId, head, cwd = process.cwd()) {
  if (buildId === head) return true;
  try {
    execFileSync('git', ['merge-base', '--is-ancestor', buildId, head], {
      cwd,
      timeout: 5000,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * @param {string} buildId
 * @param {string} head
 * @param {string} [cwd]
 * @returns {boolean}
 */
function hasSourceChangedSince(buildId, head, cwd = process.cwd()) {
  try {
    execFileSync(
      'git',
      ['diff', '--quiet', buildId, head, '--', ...BUILD_INPUT_PATHS],
      { cwd, timeout: 5000, stdio: ['pipe', 'pipe', 'ignore'] },
    );
    return false;
  } catch {
    return true;
  }
}

/**
 * Returns true if the given BUILD_ID represents a bundle that is still valid
 * for the current source tree. Returns false when the bundle is missing, from
 * an unrelated commit, or when build-relevant source files have changed since
 * the bundle was produced.
 *
 * @param {string | null | undefined} buildId
 * @param {string | null | undefined} currentHead
 * @param {string} cwd
 */
function isProductionBuildFresh(buildId, currentHead, cwd = process.cwd()) {
  const head = currentHead ?? getGitHead(cwd);
  if (!buildId) return false;
  if (!head) return true;
  if (buildId === head) return true;
  if (!isValidCommit(buildId, cwd)) return false;
  if (!isAncestor(buildId, head, cwd)) return false;
  return !hasSourceChangedSince(buildId, head, cwd);
}

module.exports = {
  BUILD_INPUT_PATHS,
  getGitHead,
  isProductionBuildFresh,
};
