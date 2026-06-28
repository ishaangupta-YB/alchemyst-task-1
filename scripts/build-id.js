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

function getGitHead() {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], {
      timeout: 5000,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return null;
  }
}

function isValidCommit(sha) {
  try {
    execFileSync('git', ['cat-file', '-t', sha], {
      timeout: 5000,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    return true;
  } catch {
    return false;
  }
}

function isAncestor(buildId, head) {
  if (buildId === head) return true;
  try {
    execFileSync('git', ['merge-base', '--is-ancestor', buildId, head], {
      timeout: 5000,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    return true;
  } catch {
    return false;
  }
}

function hasSourceChangedSince(buildId, head) {
  try {
    execFileSync(
      'git',
      ['diff', '--quiet', buildId, head, '--', ...BUILD_INPUT_PATHS],
      { timeout: 5000, stdio: ['pipe', 'pipe', 'ignore'] },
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
 */
function isProductionBuildFresh(buildId, currentHead = getGitHead()) {
  if (!buildId) return false;
  if (!currentHead) return true;
  if (buildId === currentHead) return true;
  if (!isValidCommit(buildId)) return false;
  if (!isAncestor(buildId, currentHead)) return false;
  return !hasSourceChangedSince(buildId, currentHead);
}

module.exports = {
  BUILD_INPUT_PATHS,
  getGitHead,
  isProductionBuildFresh,
};
