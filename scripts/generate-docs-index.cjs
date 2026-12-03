#!/usr/bin/env node
'use strict';

/**
 * Keep section READMEs in step with the code and fail on /technical-writing rule breaks.
 *
 * Usage:
 *   node scripts/generate-docs-index.cjs            dry run: list outputs that would change
 *   node scripts/generate-docs-index.cjs --apply    rewrite the generated blocks
 *   node scripts/generate-docs-index.cjs --check    exit 1 on any drift (PR suite / npm test)
 *   node scripts/generate-docs-index.cjs --root <repo> [--json]
 *
 * Config is `docs-index.json` at the repo root. Each listed README gets one
 * generated block between `<!-- docs-index:start -->` and
 * `<!-- docs-index:end -->`: a table of child directories (described by their
 * own README, else `notes` in the config) and a table of files (described by
 * their header comment, frontmatter-free first paragraph, or JSON
 * `description`). Text outside the markers is hand-written and never touched.
 * A README that is missing or has no markers is drift.
 *
 * `maturity.matrix`: every source file with a `Maturity:` header that has no
 * hand-written row gets an auto row in the matrix's generated block.
 * `reviewQueue`: every file with a `CONFIDENCE: LOW` annotation must be named
 * in the queue. The check never writes a row, because the reason is a human judgment.
 *
 * Every generated description passes through `normalizeProse`, which applies the
 * mechanical rules of the /technical-writing skill (Global English): no em dash,
 * semicolon, `(s)` plural, `and/or`, prose slash pair, arrow, `etc.`, `e.g.`, or
 * filler verb. `styleProblems` reports the same rules in the hand-written text of
 * every managed README, the matrix block, and the `notes` in `docs-index.json`.
 * `--check` fails on them.
 * Never prints secrets. Reads only the first lines of each file.
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const START = '<!-- docs-index:start -->';
const END = '<!-- docs-index:end -->';
const NOTE = '_`scripts/generate-docs-index.cjs` writes this block from file headers. To refresh it after you add, remove, or re-describe a file, run `npm run docs:index`._';
const EMPTY = 'No description yet.';
const SOURCE_EXT = /\.(?:c?js|mjs|ts|gs|py|sh)$/;
const HEAD_LINES = 60;
const MAX_DESC = 180;
const MATURITY_RE = /Maturity:\s*([a-z]+)\s*\|\s*AI-Model:\s*([^|]+?)\s*\|\s*Date:\s*(\d{4}-\d{2}-\d{2})/i;

/** Offsets of the generated block. A marker counts only on a line of its own, so prose or inline code that quotes it is never treated as the block. */
function blockRange(text) {
  const s = text.search(/^<!-- docs-index:start -->[ \t]*$/m);
  if (s === -1) return { s: -1, e: -1 };
  const rest = text.slice(s).search(/^<!-- docs-index:end -->[ \t]*$/m);
  return { s, e: rest === -1 ? -1 : s + rest };
}

function toPosix(p) {
  return String(p).split(path.sep).join('/');
}

function loadConfig(root) {
  const file = path.join(root, 'docs-index.json');
  if (!fs.existsSync(file)) throw new Error(`missing ${file}`);
  const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
  return {
    readmes: cfg.readmes || [],
    notes: cfg.notes || {},
    skipDirs: new Set(cfg.skipDirs || []),
    maturity: cfg.maturity || null,
    reviewQueue: cfg.reviewQueue || null,
  };
}

/** Tracked plus untracked-not-ignored files, so a file an agent just created counts. */
function listFiles(root) {
  try {
    const out = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], {
      cwd: root,
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 64 * 1024 * 1024,
    }).toString('utf8');
    return out.split('\0').filter((f) => f && fs.existsSync(path.join(root, f))).sort();
  } catch {
    return walk(root, '').sort();
  }
}

function walk(root, rel) {
  const out = [];
  for (const ent of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
    if (ent.name === '.git' || ent.name === 'node_modules') continue;
    const child = rel ? `${rel}/${ent.name}` : ent.name;
    if (ent.isDirectory()) out.push(...walk(root, child));
    else out.push(child);
  }
  return out;
}

function headText(root, rel, lines = HEAD_LINES) {
  try {
    const fd = fs.openSync(path.join(root, rel), 'r');
    const buf = Buffer.alloc(16384);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    return buf.subarray(0, n).toString('utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').split('\n').slice(0, lines);
  } catch {
    return [];
  }
}

function plural(n, word) {
  return `${n} ${n === 1 ? word : `${word}s`}`;
}

let topDirs = new Set();

const FILLER = [
  [/\bin order to\b/gi, 'to'],
  [/\butiliz(?:e|es|ed|ing)\b/gi, (m) => ({ utilize: 'use', utilizes: 'uses', utilized: 'used', utilizing: 'using' })[m.toLowerCase()]],
  [/\bleverag(?:e|es|ed|ing)\b/gi, (m) => ({ leverage: 'use', leverages: 'uses', leveraged: 'used', leveraging: 'using' })[m.toLowerCase()]],
  [/\bfacilitat(?:e|es|ed|ing)\b/gi, (m) => ({ facilitate: 'help', facilitates: 'helps', facilitated: 'helped', facilitating: 'helping' })[m.toLowerCase()]],
  [/\bperform(?:s|ed|ing)?\b/gi, (m) => ({ perform: 'run', performs: 'runs', performed: 'ran', performing: 'running' })[m.toLowerCase()]],
];

/** A slash token is a path (or an id such as `America/Chicago`) when it has path punctuation or starts at a real top-level directory. */
function isPathToken(token) {
  if (/[._{}<>*@~:\d-]/.test(token) || token.startsWith('/') || token.endsWith('/')) return true;
  if (topDirs.has(token.split('/')[0])) return true;
  return /^(?:origin|text|application|image|America|Europe)\//.test(token);
}

/** One prose run (outside inline code): apply the /technical-writing mechanical rules. */
function normalizeRun(run) {
  let t = run
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/\s*(?:\u2014|\s\u2013\s|\s--\s)\s*/g, ', ')
    .replace(/\s*(?:\u2192|->)\s*/g, ' to ')
    .replace(/\s+[&+]\s+/g, ' and ')
    .replace(/\be\.g\.,?\s*/gi, 'for example ')
    .replace(/\bi\.e\.,?\s*/gi, 'that is ')
    .replace(/,?\s+etc\b\.?/gi, '')
    .replace(/\band\/or\b/gi, 'or')
    .replace(/ \/ /g, ' or ')
    .replace(/([A-Za-z])\(ies\)/g, '$1ies')
    .replace(/([A-Za-z])\((e?s)\)/g, '$1$2')
    .replace(/\s*;\s*([a-z]?)/g, (m, c) => `. ${c.toUpperCase()}`);
  for (const [re, to] of FILLER) t = t.replace(re, to);
  t = t.replace(/(^|[\s(])((?:[^\s`/()]+\/)+[^\s`/()]*?)(?=[.,;:)]*(?:\s|$))/g, (m, lead, token) => {
    if (token.includes('://')) return m;
    if (isPathToken(token)) return `${lead}\`${token}\``;
    const parts = token.split('/');
    if (!parts.every((p) => /^[A-Za-z][A-Za-z']*$/.test(p))) return m;
    const words = parts.length === 2 ? parts.join(' or ') : `${parts.slice(0, -1).join(', ')}, or ${parts[parts.length - 1]}`;
    return `${lead}${words}`;
  });
  return t;
}

/** Rewrite extracted text so it follows the /technical-writing Global English rules. Inline code is kept as is. */
function normalizeProse(text) {
  const parts = String(text).replace(/\s+/g, ' ').split(/(`[^`]*`)/);
  let t = parts.map((p, i) => (i % 2 ? p : normalizeRun(p))).join('');
  t = t
    .replace(/\s+([,.])/g, '$1')
    .replace(/,\s*,/g, ',')
    .replace(/,\./g, '.')
    .replace(/\(\s*\)/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim()
    .replace(/^[,.:\s]+/, '');
  if (/^[a-z]+[\s,]/.test(t)) t = t[0].toUpperCase() + t.slice(1);
  return t;
}

function clip(text) {
  let t = normalizeProse(text);
  const sentence = t.match(/^(.{20,}?[.!?])(?:\s|$)/);
  if (sentence) t = sentence[1];
  if (t.length > MAX_DESC) t = `${t.slice(0, MAX_DESC - 1).replace(/\s+\S*$/, '').replace(/[,:]$/, '')}…`;
  else if (t && !/[.!?…]$/.test(t)) t = `${t}.`;
  return t.replace(/\|/g, '\\|');
}

const STYLE_RULES = [
  ['em dash', /\u2014|\s\u2013\s/],
  ['(s) plural', /\((?:e?s|ies)\)/],
  ['and/or', /\band\/or\b/i],
  ['etc.', /\betc\b/i],
  ['semicolon', /;/],
  ['Latin abbreviation', /\b(?:e\.g|i\.e)\./i],
  ['arrow', /\u2192|->/],
  ['slash pair', /(?<![\w./`-])(?![Aa]nd\/[Oo]r\b)[A-Za-z]{2,}(?:\/[A-Za-z]{2,})+(?![\w/.`-])/],
  ['spaced slash', /[\w`)] \/ [\w`(]/],
  ['filler word', /\b(?:utiliz\w*|facilitat\w*|leverag\w*|in order to)\b/i],
];

/** Markdown with code fences, inline code, HTML comments, link targets, and URLs blanked, line numbers kept. */
function proseOnly(markdown) {
  let inFence = false;
  return String(markdown)
    .replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\n]/g, ' '))
    .split('\n')
    .map((line) => {
      if (/^\s*(?:```|~~~)/.test(line)) {
        inFence = !inFence;
        return '';
      }
      if (inFence) return '';
      return line
        .replace(/`[^`]*`/g, ' ')
        .replace(/\]\([^)]*\)/g, ']')
        .replace(/<?https?:\/\/[^\s)>]+>?/g, ' ');
    });
}

/** `[{ line, rule, text }]` for each /technical-writing mechanical rule that a markdown text breaks. */
function styleIssues(markdown) {
  const issues = [];
  proseOnly(markdown).forEach((line, i) => {
    for (const [rule, re] of STYLE_RULES) {
      const m = line.match(re);
      if (m) issues.push({ line: i + 1, rule, text: line.slice(Math.max(0, m.index - 30), m.index + 30).trim() });
    }
  });
  return issues;
}

/** Strip a leading `name.js — ` / `name: ` self-reference. */
function dropSelfName(text, base) {
  const stem = base.replace(/\.[^.]+$/, '');
  const re = new RegExp(`^\`?(?:${escapeRe(base)}|${escapeRe(stem)})\`?\\s*(?:[—–:-]+)\\s*`, 'i');
  return text.replace(re, '');
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const SKIP_COMMENT = /^(?:Maturity:|eslint|@ts-|jshint|global |Usage:?$|SPDX|Copyright|Source for repos|CONFIDENCE:|#!)/i;

/** First prose paragraph of the leading comment block of a code file. */
function describeCode(lines, base) {
  const prose = [];
  let mode = null;
  for (const raw of lines) {
    const line = raw.trim();
    if (mode === null) {
      if (!line || line.startsWith('#!') || /^['"]use strict['"];?$/.test(line)) continue;
      if (line.startsWith('/*')) mode = 'block';
      else if (line.startsWith('//')) mode = 'slash';
      else if (line.startsWith('#') && !line.startsWith('#!')) mode = 'hash';
      else if (line.startsWith('"""') || line.startsWith("'''")) mode = 'doc';
      else return '';
    }
    let text;
    if (mode === 'block') {
      const done = line.includes('*/');
      text = line.replace(/^\/\*+!?/, '').replace(/\*+\/.*$/, '').replace(/^\*\s?/, '').trim();
      if (consume(prose, text)) break;
      if (done) {
        if (prose.length) break;
        mode = null;
      }
      continue;
    }
    if (mode === 'slash' || mode === 'hash') {
      const marker = mode === 'slash' ? /^\/\/+\s?/ : /^#+\s?/;
      if (!marker.test(line)) {
        if (prose.length) break;
        mode = null;
        if (!line || /^['"]use strict['"];?$/.test(line)) continue;
        if (line.startsWith('/*') || line.startsWith('//')) {
          mode = line.startsWith('/*') ? 'block' : 'slash';
          text = line.replace(/^\/\*+|^\/\/+/, '').replace(/\*+\/.*$/, '').replace(/^\*\s?/, '').trim();
          if (consume(prose, text)) break;
          continue;
        }
        return '';
      }
      if (consume(prose, line.replace(marker, '').trim())) break;
      continue;
    }
    if (mode === 'doc') {
      text = line.replace(/^("""|''')/, '').replace(/("""|''').*$/, '').trim();
      if (consume(prose, text) || (/("""|''')$/.test(line) && prose.length)) break;
    }
  }
  return prose.length ? clip(dropSelfName(prose.join(' '), base)) : '';
}

/** Push prose; true when the paragraph ended. */
function consume(prose, text) {
  if (!text) return prose.length > 0;
  if (SKIP_COMMENT.test(text) || /^[-=*_]{3,}$/.test(text) || /^(?:node|npm|bash|cd) /.test(text) || /^@\w+/.test(text)) {
    return prose.length > 0;
  }
  prose.push(text);
  return false;
}

/** First paragraph after frontmatter, comments, headings, and badges. */
function describeMarkdown(lines) {
  let i = 0;
  if (lines[0] && lines[0].trim() === '---') {
    for (i = 1; i < lines.length && lines[i].trim() !== '---'; i++);
    i += 1;
  }
  const prose = [];
  let inComment = false;
  let inFence = false;
  for (; i < lines.length; i++) {
    const line = lines[i].trim();
    if (inComment) {
      if (line.includes('-->')) inComment = false;
      continue;
    }
    if (line.startsWith('<!--')) {
      if (!line.includes('-->')) inComment = true;
      if (prose.length) break;
      continue;
    }
    if (line.startsWith('```')) {
      inFence = !inFence;
      if (prose.length) break;
      continue;
    }
    if (inFence) continue;
    if (!line || line.startsWith('#') || line.startsWith('|') || line.startsWith('![') || line.startsWith('>')) {
      if (prose.length) break;
      continue;
    }
    prose.push(line.replace(/^[-*]\s+/, ''));
  }
  return prose.length ? clip(prose.join(' ')) : '';
}

function describeJson(root, rel) {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(root, rel), 'utf8'));
    if (data && !Array.isArray(data) && typeof data === 'object') {
      for (const key of ['description', '$comment', 'about', 'purpose', 'summary', 'notes', 'note']) {
        if (typeof data[key] === 'string' && data[key].trim()) return clip(data[key]);
      }
    }
  } catch {
    return '';
  }
  return '';
}

/** `path -> Notes` from hand-written matrix rows: the fallback for a file with no header comment. */
function matrixNotes(root, cfg) {
  const notes = new Map();
  const rel = cfg.maturity && cfg.maturity.matrix;
  if (!rel || !fs.existsSync(path.join(root, rel))) return notes;
  const text = fs.readFileSync(path.join(root, rel), 'utf8').replace(/\r\n/g, '\n');
  const { s, e } = blockRange(text);
  const hand = s !== -1 && e > s ? text.slice(0, s) + text.slice(e + END.length) : text;
  for (const line of hand.split('\n')) {
    const cells = line.split(/(?<!\\)\|/).slice(1, -1).map((c) => c.trim());
    const file = cells[0] && cells[0].match(/^`([^`]+)`$/);
    if (file && cells.length >= 5 && cells[4]) notes.set(file[1], clip(cells[4].replace(/\\\|/g, '/')));
  }
  return notes;
}

let notesCache = null;

let configNotes = {};

/** First `# ` heading without a leading `ADR-NNNN:` style id. */
function titleOf(root, rel) {
  const h1 = headText(root, rel, 20).find((l) => /^#\s+/.test(l));
  return h1 ? clip(h1.replace(/^#\s+/, '').replace(/^ADR[- ]?\d+\s*[:—–-]\s*/i, '')) : '';
}

function describeFile(root, rel, mode) {
  if (configNotes[rel]) return clip(configNotes[rel]);
  if (mode === 'title') return titleOf(root, rel);
  const own = describeOwn(root, rel);
  if (own) return own;
  return (notesCache && notesCache.get(rel)) || '';
}

function describeOwn(root, rel) {
  const base = path.posix.basename(rel);
  if (/\.(?:md|markdown)$/i.test(rel)) return describeMarkdown(headText(root, rel, 80));
  if (/\.json$/i.test(rel)) return describeJson(root, rel);
  if (SOURCE_EXT.test(rel) || /\.(?:sql|ya?ml)$/i.test(rel)) {
    const lines = headText(root, rel);
    if (/\.sql$/i.test(rel)) return describeCode(lines.map((l) => l.replace(/^\s*--/, '//')), base);
    return describeCode(lines, base);
  }
  return '';
}

function describeDir(root, rel, cfg) {
  if (cfg.notes[rel]) return clip(cfg.notes[rel]);
  for (const name of ['README.md', 'index.md']) {
    const file = rel ? `${rel}/${name}` : name;
    if (fs.existsSync(path.join(root, file))) {
      const text = describeMarkdown(headText(root, file, 80)).replace(/\s*_?`scripts\/generate-docs-index.cjs` writes this block.*$/, '');
      if (text) return text;
    }
  }
  return '';
}

function matchesAny(name, patterns) {
  return (patterns || []).some((p) => new RegExp(p).test(name));
}

function cell(text) {
  return text || EMPTY;
}

/** Generated block body for one README entry. */
function renderBlock(root, entry, files, cfg) {
  const dir = entry.dir || '';
  const prefix = dir ? `${dir}/` : '';
  const childDirs = new Set();
  const childFiles = [];
  for (const f of files) {
    if (prefix && !f.startsWith(prefix)) continue;
    const rest = f.slice(prefix.length);
    const slash = rest.indexOf('/');
    if (slash === -1) {
      if (rest !== 'README.md') childFiles.push(rest);
    } else {
      const name = rest.slice(0, slash);
      const childRel = `${prefix}${name}`;
      if (!cfg.skipDirs.has(childRel) && !matchesAny(name, entry.skipDirs)) childDirs.add(name);
    }
  }
  const out = [START, '', NOTE, ''];
  if (entry.subdirs !== false && childDirs.size) {
    const dirs = [...childDirs].filter((n) => entry.hidden || !n.startsWith('.')).sort();
    if (dirs.length) {
      out.push('| Directory | What it holds |', '| --- | --- |');
      for (const name of dirs) out.push(`| [\`${name}/\`](${name}/) | ${cell(describeDir(root, `${prefix}${name}`, cfg))} |`);
      out.push('');
    }
  }
  if (entry.files !== false) {
    const include = entry.include ? new RegExp(entry.include) : null;
    const keep = childFiles
      .filter((n) => (!include || include.test(n)) && !matchesAny(n, entry.exclude) && (entry.hidden || !n.startsWith('.')))
      .sort();
    if (keep.length) {
      out.push('| File | What it does |', '| --- | --- |');
      for (const name of keep) out.push(`| [\`${name}\`](${encodeURI(name)}) | ${cell(describeFile(root, `${prefix}${name}`, entry.describe))} |`);
      out.push('');
    }
    if (entry.footer) out.push(entry.footer, '');
  }
  out.push(END);
  return out.join('\n');
}

function replaceBlock(text, block) {
  const { s, e } = blockRange(text);
  if (s === -1 || e === -1 || e < s) return null;
  return text.slice(0, s) + block + text.slice(e + END.length);
}

function readmeOutputs(root, cfg, files) {
  const results = [];
  for (const entry of cfg.readmes) {
    const rel = entry.dir ? `${entry.dir}/README.md` : 'README.md';
    const abs = path.join(root, rel);
    const block = renderBlock(root, entry, files, cfg);
    if (!fs.existsSync(abs)) {
      results.push({ rel, status: 'missing', next: null });
      continue;
    }
    const current = fs.readFileSync(abs, 'utf8').replace(/\r\n/g, '\n');
    const next = replaceBlock(current, block);
    if (next === null) results.push({ rel, status: 'no-markers', next: null });
    else results.push({ rel, status: next === current ? 'ok' : 'stale', next });
  }
  return results;
}

/** Backticked paths in the first cell of hand-written matrix rows (outside the generated block). */
function handListed(text) {
  const { s, e } = blockRange(text);
  const hand = s !== -1 && e > s ? text.slice(0, s) + text.slice(e + END.length) : text;
  const listed = new Set();
  for (const line of hand.split('\n')) {
    const first = line.match(/^\|([^|]*)\|/);
    if (!first) continue;
    for (const m of first[1].matchAll(/`([^`]+)`/g)) listed.add(m[1].trim());
  }
  return listed;
}

function maturityOutput(root, cfg, files) {
  const m = cfg.maturity;
  if (!m || !m.matrix) return null;
  const abs = path.join(root, m.matrix);
  if (!fs.existsSync(abs)) return { rel: m.matrix, status: 'missing', next: null };
  const current = fs.readFileSync(abs, 'utf8').replace(/\r\n/g, '\n');
  const listed = handListed(current);
  const rows = [];
  for (const f of files) {
    if (!SOURCE_EXT.test(f) || matchesAny(f, m.exclude)) continue;
    if (listed.has(f)) continue;
    const head = headText(root, f, 5).join('\n');
    const hit = head.match(MATURITY_RE);
    if (!hit) continue;
    rows.push(`| \`${f}\` | ${hit[1].toLowerCase()} | ${hit[2].trim()} | ${hit[3]} | ${cell(describeFile(root, f))} |`);
  }
  const block = [START, '', `_\`scripts/generate-docs-index.cjs\` writes one row for each file that has a \`Maturity:\` header and no hand-written row above. This block has ${plural(rows.length, 'row')}. To promote a file, write its row above and run \`npm run docs:index\`._`, ''];
  if (rows.length) block.push('| File | Maturity | AI Model | Date | Notes |', '|------|----------|----------|------|-------|', ...rows, '');
  block.push(END);
  const next = replaceBlock(current, block.join('\n'));
  if (next === null) return { rel: m.matrix, status: 'no-markers', next: null };
  return { rel: m.matrix, status: next === current ? 'ok' : 'stale', next, count: rows.length };
}

function reviewQueueProblems(root, cfg, files) {
  const q = cfg.reviewQueue;
  if (!q || !fs.existsSync(path.join(root, q))) return [];
  const text = fs.readFileSync(path.join(root, q), 'utf8');
  const problems = [];
  const annotation = /^\s*(?:\/\/+|#+|\*|\/\*+)\s*CONFIDENCE:\s*LOW/;
  for (const f of files) {
    if (!SOURCE_EXT.test(f) || /(?:^|\/)fixtures\//.test(f) || /(?:^|\/)test-[^/]*$|\.test\.js$/.test(f)) continue;
    const lines = fs.readFileSync(path.join(root, f), 'utf8').split('\n');
    const line = lines.findIndex((l) => annotation.test(l)) + 1;
    if (!line || text.includes(`\`${f}\``)) continue;
    problems.push(`${f}:${line} has CONFIDENCE: LOW but no row in ${q}`);
  }
  return problems;
}

function computeOutputs(root, cfg, files, only) {
  topDirs = new Set(files.filter((f) => f.includes('/')).map((f) => f.split('/')[0]));
  notesCache = matrixNotes(root, cfg);
  configNotes = cfg.notes;
  const outputs = [];
  const mat = maturityOutput(root, cfg, files);
  if (mat) outputs.push(mat);
  outputs.push(...readmeOutputs(root, cfg, files));
  return only ? outputs.filter((o) => only.has(o.rel)) : outputs;
}

/** One output can describe another (a README lists a doc whose block changed), so apply until stable. */
function generate({ root, apply = false, only = null } = {}) {
  const cfg = loadConfig(root);
  const files = listFiles(root);
  let outputs = computeOutputs(root, cfg, files, only);
  const written = new Set();
  for (let pass = 0; apply && pass < 3; pass++) {
    const stale = outputs.filter((o) => o.status === 'stale');
    if (!stale.length) break;
    for (const o of stale) {
      fs.writeFileSync(path.join(root, o.rel), o.next);
      written.add(o.rel);
    }
    outputs = computeOutputs(root, cfg, files, only);
  }
  if (apply) outputs = outputs.map((o) => (written.has(o.rel) && o.status === 'ok' ? { ...o, status: 'stale' } : o));
  const problems = only ? [] : reviewQueueProblems(root, cfg, files);
  const style = only ? [] : styleProblems(root, cfg, outputs);
  return { outputs, problems, style };
}

/** /technical-writing rule breaks in managed READMEs, the matrix block, and config notes, as `path:line rule: text`. */
function styleProblems(root, cfg, outputs) {
  const out = [];
  for (const o of outputs) {
    const abs = path.join(root, o.rel);
    let text = o.next || (fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8') : '');
    let offset = 0;
    if (cfg.maturity && o.rel === cfg.maturity.matrix) {
      const { s, e } = blockRange(text);
      offset = s === -1 ? 0 : text.slice(0, s).split('\n').length - 1;
      text = s === -1 || e === -1 ? '' : text.slice(s, e + END.length);
    }
    for (const issue of styleIssues(text)) out.push(`${o.rel}:${issue.line + offset} ${issue.rule}: ${issue.text}`);
  }
  for (const [key, note] of Object.entries(cfg.notes)) {
    for (const issue of styleIssues(note)) out.push(`docs-index.json notes["${key}"] ${issue.rule}: ${issue.text}`);
  }
  return out;
}

/** README paths (and the matrix) a change to `rel` can make stale. */
function affectedOutputs(root, rel) {
  const cfg = loadConfig(root);
  const hit = new Set();
  const dirs = cfg.readmes.map((r) => r.dir || '');
  let dir = path.posix.dirname(rel) === '.' ? '' : path.posix.dirname(rel);
  for (let depth = 0; depth < 2; depth++) {
    if (dirs.includes(dir)) hit.add(dir ? `${dir}/README.md` : 'README.md');
    if (!dir) break;
    dir = path.posix.dirname(dir) === '.' ? '' : path.posix.dirname(dir);
  }
  if (cfg.maturity && (SOURCE_EXT.test(rel) || rel === cfg.maturity.matrix)) hit.add(cfg.maturity.matrix);
  return hit;
}

function parseArgs(argv) {
  const args = { root: path.resolve(__dirname, '..'), apply: false, check: false, json: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--apply') args.apply = true;
    else if (argv[i] === '--check') args.check = true;
    else if (argv[i] === '--json') args.json = true;
    else if (argv[i] === '--root') args.root = path.resolve(argv[++i]);
  }
  return args;
}

function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  const { outputs, problems, style } = generate({ root: args.root, apply: args.apply && !args.check });
  const drift = outputs.filter((o) => o.status !== 'ok');
  if (args.json) {
    console.log(JSON.stringify({ outputs: outputs.map(({ rel, status }) => ({ rel, status })), problems, style }, null, 2));
  } else {
    for (const o of drift) {
      const verb = args.apply && o.status === 'stale' ? 'wrote' : o.status;
      console.log(`[docs-index] ${verb} ${o.rel}`);
    }
    for (const p of problems) console.log(`[docs-index] review-queue ${p}`);
    for (const p of style) console.log(`[docs-index] style ${p}`);
    console.log(`[docs-index] ${plural(outputs.length, 'output')}, ${drift.length} drifted, ${plural(problems.length, 'review-queue gap')}, ${plural(style.length, 'style problem')}`);
  }
  const unfixable = drift.filter((o) => o.status !== 'stale');
  if (args.check && (drift.length || problems.length || style.length)) {
    console.error('[docs-index] To fix drift, run `npm run docs:index`. Missing READMEs, review-queue rows, and style problems need a hand edit (see the /technical-writing skill).');
    return 1;
  }
  return unfixable.length || problems.length ? 1 : 0;
}

module.exports = { generate, affectedOutputs, describeCode, describeMarkdown, renderBlock, normalizeProse, styleIssues, START, END };

if (require.main === module) process.exitCode = main();
