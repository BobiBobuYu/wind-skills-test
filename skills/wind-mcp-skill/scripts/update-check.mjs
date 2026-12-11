#!/usr/bin/env node
// 每日后台自动更新，主体逻辑与 2.0.4 线上版相同：
//   cli.mjs 在 search / call 结束后，当天还没成功更新过、且不在失败后的冷却期内时，把本文件复制到缓存目录
//   （~/.cache/wind-aifinmarket）以分离进程运行；本脚本等 Skill 10 秒没被调用后执行 npx skills update
//   （失败再 npx skills add 重装），结果写进 scripts/update-state.json。失败只记状态，不影响取数。
// 与 2.0.4 的差别：装在用户主目录下任一 agent 的 skills 目录都按全局安装处理（2.0.4 只认 ~/.agents/skills）；
//   只在 update 失败时才 add 重装（2.0.4 在仓库有新提交、update 没改动文件时也重装）；
//   兜底源换成官方仓迁移后的地址，Gitee 用 https；运行结束删掉缓存目录里的副本。

import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import {
  createHash
} from 'node:crypto';
import {
  spawnSync
} from 'node:child_process';
import {
  homedir
} from 'node:os';
import {
  basename,
  dirname,
  join,
  resolve
} from 'node:path';
import {
  fileURLToPath
} from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(
  import.meta.url));
const SKILL_DIR = process.argv[2] ? resolve(process.argv[2]) : dirname(SCRIPT_DIR);
const SKILL_SCRIPTS_DIR = join(SKILL_DIR, 'scripts');
const LOCK_FILE = join(SKILL_SCRIPTS_DIR, 'update.lock');
const SKILL_NAME = basename(SKILL_DIR);
// 兜底源：官方 GitHub、Gitee。Gitee 用 https，不需要用户配置 SSH Key。
const DEFAULT_SOURCES = [
  'Wind-Alice/AliceMarket',
  'https://gitee.com/WindAlice/AliceMarket.git',
];
const LOCK_STALE_MS = 30 * 60 * 1000;
const QUIET_MS = 10 * 1000;
const MAX_WAIT_MS = 10 * 60 * 1000;

function normalizePath(value) {
  const normalized = resolve(value).replace(/\\/g, '/');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

// Skill 目录形如 <根>/.<agent>/skills/<name>，<根> 就是 projectRoot()。
// <根> 是用户主目录时为全局安装（~/.agents/skills、~/.claude/skills、~/.workbuddy/skills 等），否则为项目安装。
function updateScope() {
  return normalizePath(projectRoot()) === normalizePath(homedir()) ? 'global' : 'project';
}

function projectRoot() {
  return resolve(SKILL_DIR, '..', '..', '..');
}

function uniquePaths(paths) {
  const seen = new Set();
  const result = [];

  for (const path of paths.filter(Boolean).map((value) => resolve(value))) {
    const key = normalizePath(path);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(path);
  }

  return result;
}

function updateCommand() {
  const command = ['npx', 'skills', 'update', SKILL_NAME, '-y'];
  if (updateScope() === 'global') command.push('-g');
  return command;
}

function projectLockCandidates() {
  const roots = [projectRoot(), process.cwd(), process.env.INIT_CWD];
  let current = resolve(SKILL_DIR);

  while (true) {
    roots.push(current);
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }

  return uniquePaths(
    roots.filter(Boolean).map((root) => join(root, 'skills-lock.json')),
  );
}

function globalLockCandidates() {
  const xdg = process.env.XDG_STATE_HOME;
  return uniquePaths([
    xdg ? join(xdg, 'skills', '.skill-lock.json') : null,
    join(homedir(), '.agents', '.skill-lock.json'),
  ]);
}

function lockFileCandidates() {
  const globalCandidates = globalLockCandidates();
  const projectCandidates = projectLockCandidates();

  return updateScope() === 'global' ?
    uniquePaths([...globalCandidates, ...projectCandidates]) :
    uniquePaths([...projectCandidates, ...globalCandidates]);
}

function readLockInfo() {
  const candidates = lockFileCandidates();
  let firstExistingFile = null;

  for (const file of candidates) {
    try {
      if (!existsSync(file)) continue;
      firstExistingFile ||= file;

      const data = JSON.parse(readFileSync(file, 'utf8'));
      const entry = data?.skills?.[SKILL_NAME] || null;
      if (entry) return {
        file,
        entry,
        candidates
      };
    } catch {}
  }

  return {
    file: firstExistingFile || candidates[0] || null,
    entry: null,
    candidates,
  };
}

function readLockEntry() {
  return readLockInfo().entry;
}

function isGiteeSource(entry) {
  const values = [entry?.sourceType, entry?.source, entry?.sourceUrl]
    .filter(Boolean)
    .map((value) => String(value).toLowerCase());

  return values.some((value) => value.includes('gitee'));
}

function sourceUrl(entry) {
  if (!entry) return null;
  if (entry.sourceUrl) return entry.sourceUrl;

  if (entry.sourceType === 'github' && /^[^/\s]+\/[^/\s]+$/.test(entry.source || '')) {
    return `https://github.com/${entry.source}.git`;
  }

  if (
    (entry.sourceType === 'gitee' || entry.sourceType === 'git') &&
    /^[^/\s]+\/[^/\s]+$/.test(entry.source || '')
  ) {
    return `https://gitee.com/${entry.source}.git`;
  }

  return entry.source || null;
}

function updateEnv() {
  return {
    ...process.env
  };
}

function remoteHead(entry) {
  const source = sourceUrl(entry);
  if (!source) return null;

  try {
    const result = spawnSync('git', ['ls-remote', source, 'HEAD'], {
      encoding: 'utf8',
      env: updateEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 60 * 1000,
      windowsHide: true,
    });

    if (result.status !== 0) return null;
    const head = (result.stdout || '').trim().split(/\s+/)[0];
    return /^[0-9a-f]{40}$/i.test(head) ? head : null;
  } catch {
    return null;
  }
}

function addCommandForSource(source) {
  if (!source) return null;

  const command = ['npx', 'skills', 'add', source, '--skill', SKILL_NAME, '-y'];
  if (updateScope() === 'global') command.push('-g');
  return command;
}

function addCommand(entry) {
  return addCommandForSource(sourceUrl(entry));
}

function fallbackAddCommands(entry) {
  const sources = [sourceUrl(entry), ...DEFAULT_SOURCES];
  const seen = new Set();

  return sources
    .filter(Boolean)
    .filter((source) => {
      const key = String(source).toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .map(addCommandForSource)
    .filter(Boolean);
}

function commandForUpdate() {
  const entry = readLockEntry();

  if (isGiteeSource(entry)) {
    const command = addCommand(entry);
    if (command) {
      return {
        command,
        method: 'add',
        sourceType: entry?.sourceType || null,
      };
    }
  }

  return {
    command: updateCommand(),
    method: 'update',
    sourceType: entry?.sourceType || null,
  };
}

function updateStateFile() {
  return join(SKILL_SCRIPTS_DIR, 'update-state.json');
}

function todayKey() {
  return new Date().toISOString().slice(0, 10);
}

function readState() {
  try {
    const stateFile = updateStateFile();
    if (!existsSync(stateFile)) return null;
    return JSON.parse(readFileSync(stateFile, 'utf8'));
  } catch {
    return null;
  }
}

function alreadyUpdatedToday() {
  const state = readState();
  if (!state || state.date !== todayKey() || state.status !== 'success') return false;

  const entry = readLockEntry();
  if (!entry || isGiteeSource(entry)) return true;

  const head = remoteHead(entry);
  return !head || head === state.lastAppliedRemoteHead;
}

function lastUsedAt() {
  try {
    const state = readState();
    const timestamp = new Date(state?.lastUsedAt).getTime();
    return Number.isFinite(timestamp) ? timestamp : 0;
  } catch {
    return 0;
  }
}

function quietLongEnough() {
  const last = lastUsedAt();
  return last === 0 || Date.now() - last >= QUIET_MS;
}

function sleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

async function waitForQuietWindow() {
  const startedAt = Date.now();

  while (!quietLongEnough()) {
    if (Date.now() - startedAt >= MAX_WAIT_MS) return false;
    await sleep(QUIET_MS);
  }

  return true;
}

function acquireLock() {
  try {
    if (!existsSync(SKILL_SCRIPTS_DIR)) mkdirSync(SKILL_SCRIPTS_DIR, {
      recursive: true
    });

    try {
      const st = statSync(LOCK_FILE);
      if (Date.now() - st.mtimeMs > LOCK_STALE_MS) unlinkSync(LOCK_FILE);
    } catch {}

    return openSync(LOCK_FILE, 'wx');
  } catch {
    return null;
  }
}

function releaseLock(fd) {
  try {
    if (fd !== null) closeSync(fd);
  } catch {}

  try {
    unlinkSync(LOCK_FILE);
  } catch {}
}

function writeState(patch) {
  const {
    command,
    method,
    sourceType
  } = commandForUpdate();
  const lock = readLockInfo();
  const stateFile = updateStateFile();
  const state = {
    date: todayKey(),
    scope: updateScope(),
    lockFile: lock.file,
    lockFound: Boolean(lock.entry),
    command: command.join(' '),
    method,
    sourceType,
    updatedAt: new Date().toISOString(),
    ...patch,
  };

  mkdirSync(dirname(stateFile), {
    recursive: true
  });
  writeFileSync(stateFile, `${JSON.stringify(state, null, 2)}\n`);
}

function hashSkillDir() {
  const hash = createHash('sha256');
  const files = [];

  function walk(dir) {
    for (const entry of readdirSync(dir, {
        withFileTypes: true
      })) {
      const full = join(dir, entry.name);
      const rel = full.slice(SKILL_DIR.length + 1).replace(/\\/g, '/');

      if (rel === 'config.json' || rel === 'scripts/update-state.json') continue;
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        files.push({
          full,
          rel
        });
      }
    }
  }

  walk(SKILL_DIR);
  files.sort((a, b) => a.rel.localeCompare(b.rel));

  for (const file of files) {
    hash.update(file.rel);
    hash.update('\0');
    hash.update(readFileSync(file.full));
    hash.update('\0');
  }

  return hash.digest('hex');
}

function runSkillCommand(command, method) {
  const cwd = updateScope() === 'global' ? homedir() : projectRoot();
  const isWin = process.platform === 'win32';
  const bin = isWin ? 'cmd.exe' : 'npx';
  const args = isWin ? ['/d', '/s', '/c', command.join(' ')] : command.slice(1);
  const result = spawnSync(bin, args, {
    cwd,
    encoding: 'utf8',
    env: updateEnv(),
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 10 * 60 * 1000,
    windowsHide: true,
  });
  const output = `${result.stdout || ''}${result.stderr || ''}`.trim();
  const failedByOutput =
    /failed to (update|add|install)|No installed skills found matching/i.test(output);

  return {
    command,
    method,
    result,
    output,
    ok: result.status === 0 && !failedByOutput,
    error: result.error ?
      String(result.error.message || result.error) :
      failedByOutput ?
      `npx skills ${method} reported failure` :
      null,
  };
}

function runUpdate() {
  const entry = readLockEntry();
  const {
    command,
    method,
    sourceType
  } = commandForUpdate();
  const state = readState();
  const beforeRemoteHead = remoteHead(entry);
  const remoteChanged = Boolean(beforeRemoteHead && beforeRemoteHead !== state?.lastAppliedRemoteHead);
  const beforeHash = hashSkillDir();
  let attempt = runSkillCommand(command, method);
  let usedFallback = false;
  let fallbackReason = null;

  // 只有 update 失败时才用 add 重装（没有安装记录时 update 会报找不到，也走这里）。
  // update 成功但文件没变，说明本 Skill 没有新版本（仓库里别的 Skill 有提交也会让 remoteHead 变化），不重装。
  if (!attempt.ok && method !== 'add') {
    const fallbackCommands = fallbackAddCommands(entry);

    if (fallbackCommands.length > 0) {
      fallbackReason = entry ? 'update failed' : 'lock entry missing or update did not find installed skill';
      const outputs = [attempt.output].filter(Boolean);
      usedFallback = true;

      for (const fallbackCommand of fallbackCommands) {
        const fallback = runSkillCommand(fallbackCommand, 'add');
        outputs.push(fallback.output);
        attempt = {
          ...fallback,
          output: outputs.filter(Boolean).join('\n\n--- fallback: npx skills add ---\n\n'),
          error: fallback.ok ? null : fallback.error || attempt.error,
        };
        if (fallback.ok) break;
      }
    }
  }

  const afterHash = hashSkillDir();

  writeState({
    status: attempt.ok ? 'success' : 'failed',
    finishedAt: new Date().toISOString(),
    exitCode: attempt.result.status,
    method: attempt.method,
    usedFallback,
    fallbackReason,
    sourceType,
    command: attempt.command.join(' '),
    error: attempt.error,
    remoteHead: beforeRemoteHead,
    remoteChanged,
    lastAppliedRemoteHead: attempt.ok ?
      beforeRemoteHead || state?.lastAppliedRemoteHead || null :
      state?.lastAppliedRemoteHead || null,
    changed: beforeHash !== afterHash,
    beforeHash,
    afterHash,
    output: attempt.output.slice(-2000),
  });
}

async function main() {
  if (alreadyUpdatedToday()) return;

  const fd = acquireLock();
  if (fd === null) return;

  try {
    if (alreadyUpdatedToday()) return;

    if (!(await waitForQuietWindow())) {
      writeState({
        status: 'deferred',
        finishedAt: new Date().toISOString(),
        exitCode: null,
        error: 'skill kept being used; update deferred after max wait',
        changed: false,
      });
      return;
    }

    writeState({
      status: 'updating',
      startedAt: new Date().toISOString(),
      exitCode: null,
      changed: false,
    });
    runUpdate();
  } finally {
    releaseLock(fd);
  }
}

// 只删缓存目录里的副本，不动 Skill 目录里的原件。
function removeRunnerCopy() {
  if (normalizePath(SCRIPT_DIR) !== normalizePath(join(homedir(), '.cache', 'wind-aifinmarket'))) return;
  try {
    unlinkSync(fileURLToPath(import.meta.url));
  } catch {}
}

main().catch((err) => {
  try {
    writeState({
      status: 'failed',
      finishedAt: new Date().toISOString(),
      exitCode: null,
      error: String(err?.message || err),
      changed: false,
    });
  } catch {}
}).finally(removeRunnerCopy);
