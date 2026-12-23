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

function parse(text) {
  const records = [];
  const n = text.length;
  let i = 0;
  while (i < n) {
    const start = i;
    const fields = [];
    const quoted = [];
    let comment = false;
    if (text[i] === '#') {
      comment = true;
      while (i < n && text[i] !== '\n' && text[i] !== '\r') i++;
    } else {
      let f = '';
      let q = false;
      let fq = false;
      let fieldStart = true;
      while (i < n) {
        const c = text[i];
        if (q) {
          if (c === '"') {
            if (text[i + 1] === '"') { f += '"'; i += 2; }
            else { q = false; i++; }
          } else { f += c; i++; }
          continue;
        }
        if (c === '"' && fieldStart) { q = true; fq = true; fieldStart = false; i++; continue; }
        if (c === ',') { fields.push(f); quoted.push(fq); f = ''; fq = false; fieldStart = true; i++; continue; }
        if (c === '\n' || c === '\r') break;
        f += c; fieldStart = false; i++;
      }
      fields.push(f);
      quoted.push(fq);
    }
    const raw = text.slice(start, i);
    let eol = '';
    if (text[i] === '\r' && text[i + 1] === '\n') { eol = '\r\n'; i += 2; }
    else if (text[i] === '\n' || text[i] === '\r') { eol = text[i]; i++; }
    records.push({ raw, eol, comment, fields, quoted, dirty: false });
  }
  return records;
}

const isBlank = r => !r.comment && r.fields.length === 1 && r.fields[0] === '';

function fmt(v, q) {
  return q || /[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
}

function serialize(records, bom) {
  return (bom ? '\uFEFF' : '') + records
    .map(r => (r.dirty ? r.fields.map((f, i) => fmt(f, r.quoted[i])).join(',') : r.raw) + r.eol)
    .join('');
}

const configPath = fs.existsSync('catui/translation-config.json')
  ? 'catui/translation-config.json'
  : 'translation-config.json';
const configPrefix = configPath.startsWith('catui/') ? 'catui/' : '';
const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
const body = process.env.ISSUE_BODY || '';
const issue = process.env.ISSUE_NUMBER || '';

const block = body.match(/```json[^\n]*\n([\s\S]*?)\n\s*```/);
if (!block) finish('No translation found. The issue needs the json block from the translation page.');

let data;
try { data = JSON.parse(block[1]); }
catch (e) { finish(`The translation is not valid JSON (${safe(e.message, 120)}).`); }

if (!data || typeof data !== 'object' || !data.entries || typeof data.entries !== 'object' || Array.isArray(data.entries)) {
  finish('The translation JSON has a wrong format.');
}

const file = config.files.find(f => f.id === data.file);
if (!file) finish(`Unknown mod \`${safe(data.file)}\`.`);

const lang = config.languages.find(l => l.code === data.lang);
if (!lang || lang.code === config.sourceColumn) finish(`Unknown language \`${safe(data.lang)}\`.`);

const resolvedFilePath = file.path.startsWith(configPrefix)
  ? file.path
  : `${configPrefix}${file.path.replace(/^\.?\//, '')}`;
let text = fs.readFileSync(resolvedFilePath, 'utf8');
const bom = text.charCodeAt(0) === 0xFEFF;
if (bom) text = text.slice(1);

const records = parse(text);
const header = records.find(r => !r.comment && !isBlank(r));
if (!header) finish(`\`${file.path}\` has no header.`);

const cols = header.fields.map(h => h.trim().toLowerCase());
const iKey = cols.indexOf('key');
const iNo = cols.indexOf('notranslate');
let iLang = cols.indexOf(lang.code.toLowerCase());
if (iKey < 0) finish(`\`${file.path}\` has no Key column.`);

const rows = new Map();
for (const r of records) {
  if (r === header || r.comment || isBlank(r)) continue;
  const k = (r.fields[iKey] || '').trim();
  if (k && !rows.has(k)) rows.set(k, r);
}

const updates = [];
const unknown = [];
const skipped = [];
for (const [k, v] of Object.entries(data.entries)) {
  const r = rows.get(k);
  if (!r) { unknown.push(k); continue; }
  if (typeof v !== 'string') { skipped.push(k); continue; }
  if (iNo >= 0 && (r.fields[iNo] || '').trim()) { skipped.push(k); continue; }
  const val = v.replace(/\r\n|\r|\n/g, '\\n').slice(0, 4000);
  if (!val.trim()) { skipped.push(k); continue; }
  updates.push([r, val]);
}

let addedColumn = false;
if (iLang < 0 && updates.length) {
  header.fields.push(lang.code);
  header.quoted.push(false);
  header.dirty = true;
  iLang = header.fields.length - 1;
  addedColumn = true;
}

let changed = 0;
let identical = 0;
for (const [r, val] of updates) {
  if ((r.fields[iLang] ?? '') === val) { identical++; continue; }
  while (r.fields.length <= iLang) { r.fields.push(''); r.quoted.push(false); }
  r.fields[iLang] = val;
  r.dirty = true;
  changed++;
}

if (addedColumn) {
  for (const r of rows.values()) {
    while (r.fields.length < header.fields.length) { r.fields.push(''); r.quoted.push(false); r.dirty = true; }
  }
}

const translator = String(data.translator || '').replace(/[^\p{L}\p{N} _.\-]/gu, '').trim().slice(0, 40);

const lines = [];
const list = arr => arr.slice(0, 20).map(k => `\`${safe(k)}\``).join(', ') + (arr.length > 20 ? ` and ${arr.length - 20} more` : '');
if (changed) lines.push(`Added ${changed} text(s) to \`${file.path}\` (${lang.name})${translator ? `, translated by ${translator}` : ''}. Thanks!`);
else lines.push(`Nothing new for \`${file.path}\` (${lang.name}).`);
if (addedColumn) lines.push(`- Added a new column \`${lang.code}\`.`);
if (identical) lines.push(`- Already the same: ${identical}`);
if (unknown.length) lines.push(`- Keys not found in the file: ${list(unknown)}`);
if (skipped.length) lines.push(`- Skipped (empty or not translatable): ${list(skipped)}`);

if (!changed) finish(lines.join('\n'));

fs.writeFileSync(resolvedFilePath, serialize(records, bom));

finish(lines.join('\n'), changed, {
  file_path: resolvedFilePath,
  commit_message: `Translation: ${lang.name} - ${file.label} (${changed} texts)${translator ? ` by ${translator}` : ''}${issue ? ` (#${issue})` : ''}`
});
