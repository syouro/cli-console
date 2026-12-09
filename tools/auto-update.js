#!/usr/bin/env node
'use strict';
// 内部自动升级与重启钩子：
// 定期检查远端仓库（origin/main）是否有新提交，工作区干净且可 fast-forward 时自动拉取、
// 校验核心脚本语法（失败自动回滚）并重启本机 cli-console / agbridge 服务。
//
// 可作为模块被 server.js 内嵌定时调用，也可独立执行：
//   node tools/auto-update.js --check          # 仅检查更新（fetch 后输出 JSON）
//   node tools/auto-update.js --once           # 检查并在有更新时拉取 + 重启
//   node tools/auto-update.js --watch [秒]     # 后台轮询钩子（默认 300 秒）

const fs = require('node:fs');
const path = require('node:path');
const { execFile, spawn } = require('node:child_process');

const DEFAULT_REPO_DIR = path.resolve(__dirname, '..');
const SYNTAX_TARGETS = [
  'server.js',
  'app.js',
  'tools/bridge.js',
  'tools/bridge-network.js',
  'tools/bridge-mailboxes.js',
  'tools/auto-update.js',
];
const REMOTE_RE = /^[A-Za-z0-9._-]{1,64}$/;
const BRANCH_RE = /^[A-Za-z0-9._/-]{1,100}$/;

function execFileAsync(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: 25000, maxBuffer: 2 * 1024 * 1024, ...opts }, (err, stdout, stderr) => {
      if (!err) return resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
      const detail = String(stderr || stdout || err.message || err).trim();
      reject(new Error(detail || `${cmd} exited with error`));
    });
  });
}

function validateRefNames(remote, branch) {
  const r = String(remote || 'origin').trim();
  const b = String(branch || 'main').trim();
  if (!REMOTE_RE.test(r)) throw new Error('无效的远端名：' + r);
  if (!BRANCH_RE.test(b) || b.startsWith('-') || b.includes('..')) throw new Error('无效的分支名：' + b);
  return { remote: r, branch: b };
}

async function git(repoDir, args, timeout = 25000) {
  const { stdout } = await execFileAsync('git', args, { cwd: repoDir, timeout });
  return stdout.trim();
}

async function inspectRepo(opts = {}) {
  const repoDir = path.resolve(opts.repoDir || DEFAULT_REPO_DIR);
  const { remote, branch } = validateRefNames(opts.remote, opts.branch);
  const checkedAt = Date.now();

  if (opts.fetch) {
    await git(repoDir, ['fetch', '--quiet', '--prune', remote, branch], 30000);
  }

  const [head, shortHead, statusOut] = await Promise.all([
    git(repoDir, ['rev-parse', 'HEAD']),
    git(repoDir, ['rev-parse', '--short', 'HEAD']),
    git(repoDir, ['status', '--porcelain', '--untracked-files=no']),
  ]);

  let tag = '';
  try { tag = await git(repoDir, ['describe', '--tags', '--exact-match', 'HEAD']); } catch { /* 非 tag 提交 */ }

  let subject = '';
  try { subject = await git(repoDir, ['log', '-1', '--pretty=%s', 'HEAD']); } catch { /* */ }

  const ref = `${remote}/${branch}`;
  let remoteHead = '', shortRemote = '', behind = 0, ahead = 0, remoteSubject = '';
  try {
    remoteHead = await git(repoDir, ['rev-parse', ref]);
    shortRemote = await git(repoDir, ['rev-parse', '--short', ref]);
    const counts = await git(repoDir, ['rev-list', '--left-right', '--count', `HEAD...${ref}`]);
    const parts = counts.split(/\s+/);
    ahead = Number(parts[0]) || 0;
    behind = Number(parts[1]) || 0;
    remoteSubject = await git(repoDir, ['log', '-1', '--pretty=%s', ref]);
  } catch { /* 尚无远端跟踪分支 */ }

  const dirty = statusOut.length > 0;
  return {
    ok: true,
    repoDir,
    remote,
    branch,
    head,
    shortHead,
    tag,
    subject,
    remoteHead,
    shortRemote,
    remoteSubject,
    behind,
    ahead,
    dirty,
    canFastForward: behind > 0 && ahead === 0 && !dirty,
    checkedAt,
  };
}

async function verifySyntax(repoDir) {
  for (const rel of SYNTAX_TARGETS) {
    const fp = path.join(repoDir, rel);
    if (!fs.existsSync(fp)) continue;
    await execFileAsync(process.execPath, ['--check', fp], { cwd: repoDir, timeout: 10000 });
  }
}

async function detectPm2Apps(repoDir) {
  const absRepo = path.resolve(repoDir);
  try {
    const { stdout } = await execFileAsync('pm2', ['jlist'], { timeout: 10000 });
    const list = JSON.parse(stdout || '[]');
    if (!Array.isArray(list)) return [];
    const names = [];
    for (const item of list) {
      const execPath = item && item.pm2_env && item.pm2_env.pm_exec_path;
      const name = item && item.name;
      if (!execPath || !name) continue;
      const resolved = path.resolve(execPath);
      if (resolved === absRepo || resolved.startsWith(absRepo + path.sep)) {
        if (!names.includes(name)) names.push(name);
      }
    }
    return names;
  } catch {
    return [];
  }
}

async function triggerRestart(opts = {}) {
  const repoDir = path.resolve(opts.repoDir || DEFAULT_REPO_DIR);
  const delayMs = Math.max(100, Math.min(5000, Number(opts.delayMs) || 400));
  const customCmd = String(opts.restartCmd || process.env.AUTO_UPDATE_RESTART_CMD || '').trim();

  if (customCmd) {
    const script = `setTimeout(() => {
      const { spawn } = require('node:child_process');
      const c = spawn('/bin/sh', ['-c', ${JSON.stringify(customCmd)}], { cwd: ${JSON.stringify(repoDir)}, detached: true, stdio: 'ignore' });
      c.unref();
    }, ${delayMs});`;
    const child = spawn(process.execPath, ['-e', script], { detached: true, stdio: 'ignore' });
    child.unref();
    return { method: 'custom', target: customCmd };
  }

  const pm2Apps = await detectPm2Apps(repoDir);
  if (pm2Apps.length) {
    const script = `setTimeout(() => {
      const { execFile } = require('node:child_process');
      execFile('pm2', ['restart', ...${JSON.stringify(pm2Apps)}], { timeout: 30000 }, () => {});
    }, ${delayMs});`;
    const child = spawn(process.execPath, ['-e', script], { detached: true, stdio: 'ignore' });
    child.unref();
    return { method: 'pm2', target: pm2Apps };
  }

  if (opts.allowSelfExit) {
    setTimeout(() => process.kill(process.pid, 'SIGTERM'), delayMs).unref?.();
    return { method: 'signal', target: `SIGTERM:${process.pid}` };
  }
  return { method: 'none', target: '' };
}

async function applyUpdate(opts = {}) {
  const repoDir = path.resolve(opts.repoDir || DEFAULT_REPO_DIR);
  const { remote, branch } = validateRefNames(opts.remote, opts.branch);
  const info = await inspectRepo({ repoDir, remote, branch, fetch: true });

  if (info.dirty) {
    return { ...info, ok: false, updated: false, error: '工作区存在未提交改动，已跳过自动升级' };
  }
  if (info.behind <= 0) {
    return { ...info, ok: true, updated: false, message: '已是最新版本' };
  }
  if (info.ahead > 0) {
    return { ...info, ok: false, updated: false, error: `本地领先 ${info.ahead} 个提交，无法 fast-forward，请手动处理` };
  }

  const oldHead = info.head;
  if (opts.dryRun) {
    return { ...info, ok: true, updated: false, dryRun: true, message: `检测到 ${info.behind} 个新提交（dry-run）` };
  }

  await git(repoDir, ['pull', '--ff-only', remote, branch], 30000);
  try {
    await verifySyntax(repoDir);
  } catch (e) {
    await git(repoDir, ['reset', '--hard', oldHead], 15000).catch(() => {});
    return {
      ...info,
      ok: false,
      updated: false,
      rolledBack: true,
      error: '升级后语法校验失败，已自动回滚：' + String(e.message || e),
    };
  }

  const after = await inspectRepo({ repoDir, remote, branch, fetch: false });
  let restartInfo = { method: 'none', target: '' };
  if (opts.restart !== false) {
    restartInfo = await triggerRestart({
      repoDir,
      restartCmd: opts.restartCmd,
      delayMs: opts.delayMs,
      allowSelfExit: !!opts.allowSelfExit,
    });
  }
  return {
    ...after,
    ok: true,
    updated: true,
    fromHead: oldHead.slice(0, 7),
    restarting: restartInfo.method !== 'none',
    restart: restartInfo,
  };
}

async function main() {
  const args = process.argv.slice(2);
  const flags = new Set(args.filter((a) => a.startsWith('--')));
  const pos = args.filter((a) => !a.startsWith('--'));
  const remote = process.env.AUTO_UPDATE_REMOTE || 'origin';
  const branch = process.env.AUTO_UPDATE_BRANCH || 'main';
  const restartCmd = process.env.AUTO_UPDATE_RESTART_CMD || '';

  if (flags.has('--check')) {
    const info = await inspectRepo({ remote, branch, fetch: true });
    console.log(JSON.stringify(info, null, 2));
    return;
  }
  if (flags.has('--watch')) {
    const intervalSec = Math.max(30, Number(pos[0] || process.env.AUTO_UPDATE_INTERVAL || 300) || 300);
    console.log(`[auto-update] 启动轮询钩子：每 ${intervalSec}s 检查 ${remote}/${branch}`);
    const run = async () => {
      try {
        const res = await applyUpdate({ remote, branch, restartCmd, restart: true });
        if (res.updated) {
          console.log(`[auto-update] 已升级 ${res.fromHead} -> ${res.shortHead}，重启方式：${res.restart.method}`);
        } else if (!res.ok) {
          console.error('[auto-update] 升级跳过：' + res.error);
        }
      } catch (e) {
        console.error('[auto-update] 检查失败：' + String(e.message || e));
      }
    };
    await run();
    setInterval(run, intervalSec * 1000);
    return;
  }
  if (flags.has('--once')) {
    const res = await applyUpdate({ remote, branch, restartCmd, restart: !flags.has('--no-restart'), dryRun: flags.has('--dry-run') });
    console.log(JSON.stringify(res, null, 2));
    if (!res.ok) process.exitCode = 1;
    return;
  }
  console.log('用法：node tools/auto-update.js --check | --once [--dry-run] [--no-restart] | --watch [秒]');
}

if (require.main === module) {
  main().catch((e) => { console.error(String(e.message || e)); process.exit(1); });
}

module.exports = {
  inspectRepo,
  verifySyntax,
  detectPm2Apps,
  triggerRestart,
  applyUpdate,
};
