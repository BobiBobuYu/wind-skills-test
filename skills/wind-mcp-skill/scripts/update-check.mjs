#!/usr/bin/env node
// 每日后台自动更新。cli.mjs 在 search / call 结束后，当天还没成功更新过、且不在失败后的冷却期内时，
// 把本文件复制到缓存目录（~/.cache/wind-aifinmarket）以分离进程运行；本脚本等 Skill 10 秒没被调用后：
//   1. 执行 npx skills update：按安装记录更新，装回原来的 agent 目录。
//   2. update 没做成（报失败、找不到本 Skill、或「cannot be checked automatically」，如本地文件夹来源）时，
//      依次用安装记录的来源、官方 GitHub、官方 Gitee（https）：让 npx skills add --copy 把包下载到临时目录，
//      检查完整后覆盖到本 Skill 所在目录（保留 config.json 和运行时文件，删掉新版没有的文件）。
//      不直接 npx skills add 到用户目录：它会按当前运行的 agent 选目录，可能装到别处，原目录仍是旧版。
// 结果写进 scripts/update-state.json，只记实际发生的事：命令是否成功、Skill 文件是否变化。失败不影响取数。
// 全局 / 项目：Skill 目录往上三级是用户主目录即全局安装（~/.agents/skills、~/.claude/skills、~/.workbuddy/skills 等）。
// 锁文件创建后即关闭，不持有句柄（Windows 上持有句柄时安装器删目录会让它卡在等待删除，读它报 EPERM）。

import {
  closeSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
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
  homedir,
  tmpdir
} from 'node:os';
import {
  basename,
  dirname,
  isAbsolute,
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

// 安装记录里的来源地址。本地文件夹来源在项目安装记录里是相对路径，按安装记录所在目录解析。
function sourceUrl(entry, lockFile) {
  if (!entry) return null;
  if (entry.sourceUrl) return entry.sourceUrl;

  if (entry.sourceType === 'github' && /^[^/\s]+\/[^/\s]+$/.test(entry.source || '')) {
    return `https://github.com/${entry.source}.git`;
  }

  if ((entry.sourceType === 'gitee' || entry.sourceType === 'git') && /^[^/\s]+\/[^/\s]+$/.test(entry.source || '')) {
    return `https://gitee.com/${entry.source}.git`;
  }

  if (entry.sourceType === 'local' && entry.source && !isAbsolute(entry.source) && lockFile) {
    return resolve(dirname(lockFile), entry.source);
  }

  return entry.source || null;
}

// 兜底下载用的来源：安装记录的来源（有的话）在前，官方 GitHub、Gitee 在后，去重。
function fallbackSources(lock) {
  const seen = new Set();
  return [sourceUrl(lock.entry, lock.file), ...DEFAULT_SOURCES].filter((source) => {
    if (!source) return false;
    const key = String(source).toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// 只下载：在临时目录里按项目安装、只装给 universal（.agents/skills）、复制而不是软链。
function downloadCommand(source) {
  return ['npx', 'skills', 'add', source, '--skill', SKILL_NAME, '-y', '--copy', '-a', 'universal'];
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

// 每天最多成功更新一次（UTC 日期）。cli.mjs 启动前已判断过，这里在拿到锁后再判断一次，防止并行启动的副本重复执行。
function alreadyUpdatedToday() {
  const state = readState();
  return Boolean(state && state.date === todayKey() && state.status === 'success');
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

    // 只用「文件存在」当锁，创建后马上关闭：一直开着的话，Windows 上安装器删除 Skill 目录时这个文件会卡在
    // 「等待删除」状态，之后再读它报 EPERM。
    closeSync(openSync(LOCK_FILE, 'wx'));
    return true;
  } catch {
    return false;
  }
}

// 安装器重装时锁文件已随旧目录删除，这里删不到也没关系。
function releaseLock() {
  try {
    unlinkSync(LOCK_FILE);
  } catch {}
}

function writeState(patch) {
  const lock = readLockInfo();
  const stateFile = updateStateFile();
  const state = {
    date: todayKey(),
    scope: updateScope(),
    lockFile: lock.file,
    lockFound: Boolean(lock.entry),
    sourceType: lock.entry?.sourceType || null,
    updatedAt: new Date().toISOString(),
    ...patch,
  };

  mkdirSync(dirname(stateFile), {
    recursive: true
  });
  writeFileSync(stateFile, `${JSON.stringify(state, null, 2)}\n`);
}

// 只比较 Skill 自身的文件；运行中产生的文件不算。
const RUNTIME_FILES = new Set(['config.json', 'scripts/update-state.json', 'scripts/update.lock']);

// 读目录失败（权限、文件正被删除等）时返回 null，状态里 changed 记为 null，不因此把更新记成失败。
function safeHashSkillDir() {
  try {
    return hashSkillDir();
  } catch {
    return null;
  }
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

      if (RUNTIME_FILES.has(rel)) continue;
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

// Windows 经 cmd.exe 执行时把命令拼成一行：含空格或引号的参数（如带空格的本地路径）用双引号包起来。
function quoteForCmd(arg) {
  return /[\s"]/.test(arg) ? `"${arg.replace(/"/g, '\\"')}"` : arg;
}

// npx skills 退出码 0 也可能什么都没做：输出里有失败、找不到本 Skill、无法自动检查（本地文件夹等来源）时都算没做成。
const NOT_DONE_OUTPUT = /failed to (update|add|install)|No installed skills found matching|cannot be checked automatically/i;

function runSkillCommand(command, cwd) {
  const isWin = process.platform === 'win32';
  const bin = isWin ? 'cmd.exe' : 'npx';
  const args = isWin ? ['/d', '/s', '/c', command.map(quoteForCmd).join(' ')] : command.slice(1);
  const result = spawnSync(bin, args, {
    cwd,
    encoding: 'utf8',
    env: process.env,
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 10 * 60 * 1000,
    windowsHide: true,
  });
  const output = `${result.stdout || ''}${result.stderr || ''}`.trim();
  const notDone = NOT_DONE_OUTPUT.test(output);
  const ok = result.status === 0 && !notDone;
  return {
    command,
    exitCode: result.status,
    output,
    ok,
    error: ok ? null : result.error ? String(result.error.message || result.error)
      : notDone ? 'npx skills reported failure or did not update this skill' : `npx skills exited with ${result.status}`,
  };
}

// 用下载好的包覆盖本 Skill 所在目录：先删掉新版里没有的文件和目录，再复制新文件。
// 保留 config.json 和运行时文件。目录是软链时写到它指向的真实目录（同一份被各 agent 共用）。
function replaceSkillFiles(fromDir) {
  const target = realpathSync(SKILL_DIR);

  function prune(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      const rel = full.slice(target.length + 1).replace(/\\/g, '/');
      if (RUNTIME_FILES.has(rel)) continue;
      if (!existsSync(join(fromDir, rel))) rmSync(full, { recursive: true, force: true });
      else if (entry.isDirectory()) prune(full);
    }
  }

  prune(target);
  cpSync(fromDir, target, { recursive: true, force: true });
}

// 兜底：从一个来源下载到临时目录，包完整才覆盖。返回值和 runSkillCommand 一样，另带 source。
function replaceFromSource(source) {
  const tmp = mkdtempSync(join(tmpdir(), 'wind-skill-update-'));
  try {
    const run = runSkillCommand(downloadCommand(source), tmp);
    if (!run.ok) return { ...run, source };
    const pkg = join(tmp, '.agents', 'skills', SKILL_NAME);
    if (!existsSync(join(pkg, 'SKILL.md')) || !existsSync(join(pkg, 'scripts', 'cli.mjs'))) {
      return { ...run, source, ok: false, error: `downloaded package is incomplete: ${pkg}` };
    }
    replaceSkillFiles(pkg);
    return { ...run, source };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

function runUpdate() {
  const lock = readLockInfo();
  const scopeCwd = updateScope() === 'global' ? homedir() : projectRoot();
  const beforeHash = safeHashSkillDir();
  const outputs = [];

  const updateCmd = ['npx', 'skills', 'update', SKILL_NAME, '-y'];
  if (updateScope() === 'global') updateCmd.push('-g');
  let attempt = runSkillCommand(updateCmd, scopeCwd);
  outputs.push(attempt.output);
  let method = 'update';
  let fallbackReason = null;
  let source = null;

  // update 成功（含「已是最新」）就结束；没做成才从来源下载覆盖。
  if (!attempt.ok) {
    fallbackReason = lock.entry ? 'update did not update this skill' : 'lock entry missing';
    method = 'replace';
    for (const candidate of fallbackSources(lock)) {
      attempt = replaceFromSource(candidate);
      outputs.push(`--- replace from ${candidate} ---\n${attempt.output}`);
      source = candidate;
      if (attempt.ok) break;
    }
  }

  const afterHash = safeHashSkillDir();
  writeState({
    status: attempt.ok ? 'success' : 'failed',
    finishedAt: new Date().toISOString(),
    exitCode: attempt.exitCode ?? null,
    method,
    usedFallback: method === 'replace',
    fallbackReason,
    source,
    command: attempt.command.join(' '),
    error: attempt.error,
    // 状态只记实际发生的事：命令是否成功、Skill 文件是否变化（读不了目录时为 null）。
    changed: beforeHash && afterHash ? beforeHash !== afterHash : null,
    beforeHash,
    afterHash,
    output: outputs.filter(Boolean).join('\n\n').slice(-2000),
  });
}

async function main() {
  if (alreadyUpdatedToday()) return;

  if (!acquireLock()) return;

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
    releaseLock();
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
