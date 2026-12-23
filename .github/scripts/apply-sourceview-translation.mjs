import fs from 'node:fs';
import path from 'node:path';

const resultPath = path.join(process.env.RUNNER_TEMP || '.', 'translation-result.md');

function setOutput(key, value) {
  const clean = String(value).replace(/[\r\n]+/g, ' ');
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `${key}=${clean}\n`);
  else console.log(`${key}=${clean}`);
}

function finish(message, changed = 0, extra = {}) {
  fs.writeFileSync(resultPath, message);
  setOutput('result', 'true');
  setOutput('changed', changed);
  for (const [k, v] of Object.entries(extra)) setOutput(k, v);
  console.log(message);
  process.exit(0);
}

function safe(s, max = 80) {
  return String(s).replace(/[`\r\n]/g, '').slice(0, max);
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function parseLocaleFile(filePath, langCode) {
  const raw = fs.readFileSync(filePath, 'utf8');
  const match = raw.match(/globalThis\.ZV_LOCALES\[['"]([^'"]+)['"]\]\s*=\s*(\{[\s\S]*\})\s*;?\s*$/);
  if (!match) return { entries: {}, headerPrefix: null, eol: '\n' };
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  const obj = Function(`"use strict"; return (${match[2]});`)();
  return {
    entries: isPlainObject(obj) ? obj : {},
    lang: match[1] || langCode,
    eol
  };
}

function serializeLocaleFile(langCode, entries, eol = '\n') {
  const keys = Object.keys(entries);
  const lines = [
    'globalThis.ZV_LOCALES = globalThis.ZV_LOCALES || {};',
    `globalThis.ZV_LOCALES[${JSON.stringify(langCode)}] = {`
  ];
  keys.forEach((key, idx) => {
    const val = entries[key];
    const comma = idx < keys.length - 1 ? ',' : '';
    if (isPlainObject(val)) {
      const forms = Object.entries(val)
        .filter(([, v]) => v !== undefined)
        .map(([k, v]) => `${k}: ${JSON.stringify(String(v))}`)
        .join(', ');
      lines.push(`  ${JSON.stringify(key)}: { ${forms} }${comma}`);
    } else {
      lines.push(`  ${JSON.stringify(key)}: ${JSON.stringify(String(val ?? ''))}${comma}`);
    }
  });
  lines.push('};');
  return lines.join(eol) + eol;
}

const configPath = 'sourceview/translation-config.json';
const config = fs.existsSync(configPath) ? JSON.parse(fs.readFileSync(configPath, 'utf8')) : { languages: [] };

const title = process.env.ISSUE_TITLE || '';
const body = process.env.ISSUE_BODY || '';
const issue = process.env.ISSUE_NUMBER || '';

const block = body.match(/```json[^\n]*\n([\s\S]*?)\n\s*```/);
if (!block) finish('No translation JSON block found in the issue body.');

let payload;
try {
  payload = JSON.parse(block[1]);
} catch (e) {
  finish(`Invalid JSON in issue body (${safe(e.message, 120)}).`);
}

if (!isPlainObject(payload)) {
  finish('Translation payload must be a JSON object.');
}

// Detect target language code from issue title: [SourceView] [Translation] Name (code)
let langCode = '';
const titleMatch = title.match(/\(([^()\s]+)\)\s*$/);
if (titleMatch) {
  langCode = titleMatch[1].trim().toLowerCase();
} else {
  const bodyMatch = body.match(/Target Language:\s*.*?\(([^()\s]+)\)/i);
  if (bodyMatch) langCode = bodyMatch[1].trim().toLowerCase();
}

const allowedCodes = new Set((config.languages || []).map(l => String(l.code).toLowerCase()));
if (!langCode || (allowedCodes.size > 0 && !allowedCodes.has(langCode))) {
  finish(`Unknown or missing target language code: \`${safe(langCode || 'none')}\`.`);
}

if (['en', 'cs'].includes(langCode)) {
  finish(`Refusing to overwrite base locale \`${safe(langCode)}\`.`);
}

const targetPath = path.join('sourceview', 'locales', `${langCode}.js`);
const baseEnPath = path.join('sourceview', 'locales', 'en.js');
const baseEn = fs.existsSync(baseEnPath) ? parseLocaleFile(baseEnPath, 'en').entries : {};

let currentEntries = {};
let eol = '\n';
if (fs.existsSync(targetPath)) {
  const parsed = parseLocaleFile(targetPath, langCode);
  currentEntries = parsed.entries;
  eol = parsed.eol;
} else {
  // Seed from en.js structure so key ordering is preserved
  currentEntries = JSON.parse(JSON.stringify(baseEn));
}

let changed = 0;
let identical = 0;
const skipped = [];

for (const [key, val] of Object.entries(payload)) {
  if (typeof val === 'string') {
    const clean = val.slice(0, 4000);
    if (!clean.trim()) {
      skipped.push(key);
      continue;
    }
    if (currentEntries[key] === clean) {
      identical++;
      continue;
    }
    currentEntries[key] = clean;
    changed++;
  } else if (isPlainObject(val)) {
    const nextPlural = {};
    let hasAny = false;
    for (const [form, text] of Object.entries(val)) {
      if (typeof text === 'string' && text.trim() !== '') {
        nextPlural[form] = text.slice(0, 4000);
        hasAny = true;
      }
    }
    if (!hasAny) {
      skipped.push(key);
      continue;
    }
    const prevPlural = isPlainObject(currentEntries[key]) ? currentEntries[key] : {};
    const merged = { ...prevPlural, ...nextPlural };
    if (JSON.stringify(prevPlural) === JSON.stringify(merged)) {
      identical++;
      continue;
    }
    currentEntries[key] = merged;
    changed++;
  } else {
    skipped.push(key);
  }
}

const lines = [];
const fmtList = arr => arr.slice(0, 20).map(k => `\`${safe(k)}\``).join(', ') + (arr.length > 20 ? ` and ${arr.length - 20} more` : '');

if (changed > 0) {
  lines.push(`Updated ${changed} key(s) in \`${targetPath}\`. Thanks!`);
} else {
  lines.push(`No changes to apply for \`${targetPath}\`.`);
}
if (identical > 0) lines.push(`- Already identical: ${identical}`);
if (skipped.length > 0) lines.push(`- Skipped (empty/invalid): ${fmtList(skipped)}`);

if (changed === 0) finish(lines.join('\n'));

fs.mkdirSync(path.dirname(targetPath), { recursive: true });
fs.writeFileSync(targetPath, serializeLocaleFile(langCode, currentEntries, eol), 'utf8');

const langInfo = (config.languages || []).find(l => String(l.code).toLowerCase() === langCode);
const langLabel = langInfo ? `${langInfo.name} (${langCode})` : langCode;

finish(lines.join('\n'), changed, {
  file_path: targetPath,
  commit_message: `SourceView translation: ${langLabel} (${changed} keys)${issue ? ` (#${issue})` : ''}`
});
