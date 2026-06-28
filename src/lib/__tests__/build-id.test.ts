import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { isProductionBuildFresh } from 'scripts/build-id';

const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
};

function runGit(cwd: string, args: string[]) {
  execFileSync('git', args, { cwd, env: gitEnv });
}

function initRepo(cwd: string) {
  runGit(cwd, ['init', '--initial-branch=master']);
  runGit(cwd, ['config', 'user.email', 'test@example.com']);
  runGit(cwd, ['config', 'user.name', 'Test']);
}

function commit(cwd: string, message: string) {
  runGit(cwd, ['add', '-A']);
  runGit(cwd, ['commit', '-m', message]);
}

function headSha(cwd: string) {
  return execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd,
    env: gitEnv,
    encoding: 'utf8',
  }).trim();
}

function seedBuildInputs(cwd: string, srcContent: string) {
  mkdirSync(join(cwd, 'src'), { recursive: true });
  writeFileSync(join(cwd, 'src', 'index.ts'), srcContent);
  writeFileSync(join(cwd, 'package.json'), '{}');
  writeFileSync(join(cwd, 'next.config.mjs'), '');
  writeFileSync(join(cwd, 'tsconfig.json'), '{}');
  writeFileSync(join(cwd, 'server.js'), '');
  mkdirSync(join(cwd, 'scripts'), { recursive: true });
  writeFileSync(join(cwd, 'scripts', 'build-id.js'), '');
}

describe('isProductionBuildFresh', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'build-id-test-'));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('treats a build id that matches HEAD as fresh', () => {
    initRepo(tempDir);
    seedBuildInputs(tempDir, 'export const a = 1;');
    commit(tempDir, 'init');

    expect(isProductionBuildFresh(headSha(tempDir), undefined, tempDir)).toBe(true);
  });

  it('rejects a missing build id', () => {
    initRepo(tempDir);
    seedBuildInputs(tempDir, 'export const a = 1;');
    commit(tempDir, 'init');

    expect(isProductionBuildFresh('', undefined, tempDir)).toBe(false);
    expect(isProductionBuildFresh(null as unknown as string, undefined, tempDir)).toBe(false);
  });

  it('rejects an invalid build id', () => {
    initRepo(tempDir);
    seedBuildInputs(tempDir, 'export const a = 1;');
    commit(tempDir, 'init');

    expect(isProductionBuildFresh('deadbeefdeadbeefdeadbeefdeadbeefdeadbeef', undefined, tempDir)).toBe(false);
  });

  it('rejects a build id that is not an ancestor of HEAD', () => {
    initRepo(tempDir);
    seedBuildInputs(tempDir, 'export const a = 1;');
    commit(tempDir, 'init');

    runGit(tempDir, ['checkout', '--orphan', 'orphan']);
    seedBuildInputs(tempDir, 'export const a = 2;');
    commit(tempDir, 'orphan commit');
    const orphanSha = headSha(tempDir);

    runGit(tempDir, ['checkout', 'master']);

    expect(isProductionBuildFresh(orphanSha, undefined, tempDir)).toBe(false);
  });

  it('treats an ancestor build id as fresh when only non-build files changed', () => {
    initRepo(tempDir);
    seedBuildInputs(tempDir, 'export const a = 1;');
    commit(tempDir, 'init');
    const oldSha = headSha(tempDir);

    writeFileSync(join(tempDir, 'README.md'), 'docs only');
    commit(tempDir, 'docs only');

    expect(isProductionBuildFresh(oldSha, undefined, tempDir)).toBe(true);
  });

  it('treats an ancestor build id as stale when build-relevant source changed', () => {
    initRepo(tempDir);
    seedBuildInputs(tempDir, 'export const a = 1;');
    commit(tempDir, 'init');
    const oldSha = headSha(tempDir);

    seedBuildInputs(tempDir, 'export const a = 2;');
    commit(tempDir, 'source change');

    expect(isProductionBuildFresh(oldSha, undefined, tempDir)).toBe(false);
  });
});
