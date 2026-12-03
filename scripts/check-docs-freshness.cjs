#!/usr/bin/env node
'use strict';

/**
 * Warn when code changes land without matching documentation updates.
 * Always exits 0 — warnings only. Node-only (no bash).
 *
 * Usage:
 *   node check-docs-freshness.js
 *   node check-docs-freshness.js --root /path/to/repo
 *
 * Optional repo-root config: docs-freshness.json
 * {
 *   "rules": [
 *     { "whenPath": "src/", "requireDocPath": "documentation/", "message": "..." }
 *   ]
 * }
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

function parseArgs(argv) {
  let root = process.cwd();
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--root' && argv[i + 1]) {
      root = path.resolve(argv[++i]);
    }
  }
  return { root };
}

function gitDiffNames(root, range) {
  try {
    const out = execFileSync('git', ['diff', '--name-only', range], {
      cwd: root,
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return out
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
  } catch (err) {
    const msg = (err.stderr && String(err.stderr).trim()) || err.message;
    console.warn(`[docs-freshness] skip: git diff failed (${msg})`);
    return null;
  }
}

function resolveDiffRange(root) {
  const baseRef = process.env.GITHUB_BASE_REF;
  if (baseRef) {
    return `origin/${baseRef}...HEAD`;
  }
  try {
    execFileSync('git', ['rev-parse', '--verify', 'HEAD~1'], {
      cwd: root,
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return 'HEAD~1';
  } catch {
    console.warn('[docs-freshness] skip: no GITHUB_BASE_REF and no HEAD~1');
    return null;
  }
}

function loadConfig(root) {
  const cfgPath = path.join(root, 'docs-freshness.json');
  if (!fs.existsSync(cfgPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(cfgPath, 'utf8').replace(/^\uFEFF/, ''));
  } catch (err) {
    console.warn(`[docs-freshness] invalid docs-freshness.json: ${err.message}`);
    return null;
  }
}

function pathMatches(file, prefix) {
  const norm = file.replace(/\\/g, '/');
  const p = String(prefix).replace(/\\/g, '/').replace(/^\.\//, '');
  if (!p) return false;
  return norm === p || norm.startsWith(p.endsWith('/') ? p : `${p}/`) || norm.includes(`/${p}`);
}

function defaultHeuristic(files) {
  const codeChanged = files.some((f) => /(^|\/)(src|electron|scripts)\//.test(f.replace(/\\/g, '/')));
  const docsChanged = files.some((f) => {
    const n = f.replace(/\\/g, '/');
    return n === 'README.md' || n.startsWith('documentation/');
  });
  if (codeChanged && !docsChanged) {
    console.warn(
      '[docs-freshness] warn: code under src|electron|scripts changed without documentation/ or README.md updates'
    );
    return 1;
  }
  return 0;
}

function runConfigured(files, rules) {
  let warnings = 0;
  for (const rule of rules) {
    const when = rule.whenPath || '';
    const requireDoc = rule.requireDocPath || 'documentation/';
    const hit = files.some((f) => pathMatches(f, when));
    if (!hit) continue;
    const docsOk = files.some((f) => pathMatches(f, requireDoc));
    if (!docsOk) {
      const msg =
        rule.message ||
        `code under "${when}" changed without updates under "${requireDoc}"`;
      console.warn(`[docs-freshness] warn: ${msg}`);
      warnings++;
    }
  }
  return warnings;
}

function main() {
  const { root } = parseArgs(process.argv.slice(2));
  const range = resolveDiffRange(root);
  if (!range) {
    process.exit(0);
  }

  const files = gitDiffNames(root, range);
  if (files === null) {
    process.exit(0);
  }
  if (files.length === 0) {
    console.log('[docs-freshness] no changed files in range; ok');
    process.exit(0);
  }

  const cfg = loadConfig(root);
  let warnings = 0;
  if (cfg && Array.isArray(cfg.rules) && cfg.rules.length) {
    warnings = runConfigured(files, cfg.rules);
  } else {
    warnings = defaultHeuristic(files);
  }

  if (warnings === 0) {
    console.log('[docs-freshness] ok');
  } else {
    console.warn(`[docs-freshness] ${warnings} warning(s) (exit 0)`);
  }
  process.exit(0);
}

main();
