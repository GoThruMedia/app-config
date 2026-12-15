#!/usr/bin/env node
// Daily AI model health check. Warns BEFORE a provider retires a model we call, and catches the
// ones already gone. Run by hand with `pnpm ai:health` until scheduling is decided (open item:
// where it runs and where alerts go). Exit 0 and no output = healthy; any finding, missing key or
// failed fetch prints a line and exits 1 — a check that could not run is never silent.
//
// Env: HEALTH_GOOGLE_API_KEY, HEALTH_OPENAI_API_KEY (list-models), AI_MODELS_URL (optional
// override; defaults to the file the app reads, so the live remote list is checked too).
//
// "Models we use" = IDs in src-tauri/src/ai_models/registry.rs (between MODEL-IDS-BEGIN/END), the
// connectivity ping model in commands/network.rs, and every model in the remote JSON.
import { readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';

// Index of the shutdown-date cell in a row of each page's table (see findDeprecated).
const SHUTDOWN_COL = { google: 2, openai: 0 };

// Keep in step with DEFAULT_URL in src-tauri/src/ai_models/remote.rs.
export const DEFAULT_REMOTE_URL =
  'https://raw.githubusercontent.com/GoThruMedia/app-config/main/photo-studio/ai-models.json';

export const remoteUrl = (env) => (env && env.trim() ? env : DEFAULT_REMOTE_URL);

const DEPRECATION_PAGES = {
  openai: 'https://platform.openai.com/docs/deprecations',
  google: 'https://ai.google.dev/gemini-api/docs/deprecations',
};

export function extractRegistryIds(rustSource) {
  const m = rustSource.match(/MODEL-IDS-BEGIN([\s\S]*?)MODEL-IDS-END/);
  if (!m) return [];
  const ids = [...m[1].matchAll(/"([a-z0-9][a-z0-9.-]+)"/g)].map((x) => x[1]);
  return [...new Set(ids)];
}

export function extractPingModel(networkRsSource) {
  const m = networkRsSource.match(/models\/([a-z0-9.-]+):generateContent/);
  return m ? m[1] : null;
}

export function remoteIds(text) {
  try {
    const root = JSON.parse(text);
    if (root.schema !== 1) return [];
    const ids = Object.values(root.tasks ?? {}).flatMap((list) =>
      (Array.isArray(list) ? list : []).map((e) => e?.model).filter((s) => typeof s === 'string'),
    );
    return [...new Set(ids)];
  } catch {
    return [];
  }
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const stripTags = (html) =>
  html.replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();

// Table rows of a deprecation page as arrays of plain-text cells.
function tableRows(html) {
  return [...html.matchAll(/<tr\b[\s\S]*?<\/tr>/gi)].map((row) =>
    [...row[0].matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi)].map((c) => stripTags(c[1])),
  );
}

// A model is on its way out when its ID is in the row's first two cells (Google: the model
// column; OpenAI: shutdown date, then the model column) and the row's shutdown-date cell
// (SHUTDOWN_COL) is a real date. A later cell is only the recommended replacement, and a
// "No shutdown date announced" / "N/A" shutdown cell marks a listing, not a warning. An ID counts only as a whole token ("gpt-6" is not "gpt-6.2-sol").
// ponytail: only table rows are read, so a shutdown announced in prose alone is missed until
// list-models stops returning the model. Widen if a provider changes the page layout.
export function findDeprecated(ids, pageTexts) {
  const hits = [];
  for (const [page, html] of Object.entries(pageTexts)) {
    const rows = tableRows(html);
    for (const id of ids) {
      const re = new RegExp(`(?<![a-z0-9.\\-])${escapeRe(id.toLowerCase())}(?![a-z0-9\\-]|\\.[a-z0-9])`);
      for (const cells of rows) {
        const row = cells.join(' | ');
        if (/no shutdown date announced|n\/a/i.test(cells[SHUTDOWN_COL[page] ?? 2] ?? '')) continue;
        if (cells.slice(0, 2).some((c) => re.test(c.toLowerCase()))) hits.push({ id, page, row });
      }
    }
  }
  return hits;
}

// A page that yields (almost) no table rows means its layout changed and findDeprecated is blind;
// reporting "healthy" then would be wrong. Live pages have well over 100 rows each (2026-12-15).
export const MIN_TABLE_ROWS = 20;

export function findUnparsablePages(pageTexts, min = MIN_TABLE_ROWS) {
  return Object.entries(pageTexts)
    .map(([page, html]) => ({ page, rows: tableRows(html).length }))
    .filter((x) => x.rows < min);
}

export function findMissing(ids, googleIds, openaiIds) {
  const google = new Set(googleIds);
  const openai = new Set(openaiIds);
  return ids.filter((id) => {
    if (id.startsWith('gemini')) return !google.has(id);
    if (id.startsWith('gpt')) return !openai.has(id);
    return false;
  });
}

// Model IDs to check. Each source is optional: the product repo has registry.rs and network.rs,
// the app-config repo (which runs this on a schedule) only has the remote list.
export function collectIds({ registry, network, remote }) {
  const ids = new Set();
  const problems = [];
  if (registry !== null) {
    const fromRegistry = extractRegistryIds(registry);
    if (fromRegistry.length === 0) problems.push('registry.rs has no model IDs (markers moved?)');
    fromRegistry.forEach((id) => ids.add(id));
  }
  const ping = network !== null ? extractPingModel(network) : null;
  if (ping) ids.add(ping);
  if (remote !== null) remoteIds(remote).forEach((id) => ids.add(id));
  if (ids.size === 0 && problems.length === 0) problems.push('no model IDs to check');
  return { ids: [...ids], problems };
}

const readOptional = (path) => {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
};

async function getText(url, headers = {}) {
  const res = await fetch(url, { headers });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

async function googleModelIds(key) {
  const ids = [];
  let token = '';
  do {
    const url = `https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000${token ? `&pageToken=${token}` : ''}`;
    const body = JSON.parse(await getText(url, { 'x-goog-api-key': key }));
    for (const m of body.models ?? []) ids.push(String(m.name).replace(/^models\//, ''));
    token = body.nextPageToken ?? '';
  } while (token);
  return ids;
}

async function openaiModelIds(key) {
  const body = JSON.parse(await getText('https://api.openai.com/v1/models', { Authorization: `Bearer ${key}` }));
  return (body.data ?? []).map((m) => m.id);
}

async function main() {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const findings = [];
  const attempt = async (label, fn) => {
    try {
      return await fn();
    } catch (e) {
      findings.push(`cannot check ${label}: ${e.message}`);
      return null;
    }
  };

  const url = remoteUrl(process.env.AI_MODELS_URL);
  const remote = await attempt(`remote model list ${url}`, () => getText(url));
  const { ids, problems } = collectIds({
    registry: readOptional(join(root, 'src-tauri/src/ai_models/registry.rs')),
    network: readOptional(join(root, 'src-tauri/src/commands/network.rs')),
    remote,
  });
  findings.push(...problems);
  const all = ids;

  const pages = {};
  for (const [name, pageUrl] of Object.entries(DEPRECATION_PAGES)) {
    const text = await attempt(pageUrl, () => getText(pageUrl));
    if (text !== null) pages[name] = text;
  }
  for (const { page, rows } of findUnparsablePages(pages)) {
    findings.push(`${page} deprecation page: only ${rows} table rows could be read — layout changed?`);
  }
  for (const { id, page, row } of findDeprecated(all, pages)) {
    findings.push(`${id} is on the ${page} deprecation page: ${row}`);
  }

  const gKey = process.env.HEALTH_GOOGLE_API_KEY;
  const oKey = process.env.HEALTH_OPENAI_API_KEY;
  if (!gKey) findings.push('HEALTH_GOOGLE_API_KEY not set: Google model list not checked');
  if (!oKey) findings.push('HEALTH_OPENAI_API_KEY not set: OpenAI model list not checked');
  const googleIds = gKey ? await attempt('Google list-models', () => googleModelIds(gKey)) : null;
  const openaiIds = oKey ? await attempt('OpenAI list-models', () => openaiModelIds(oKey)) : null;
  // Only judge a provider whose list we actually got; otherwise every one of its models looks gone.
  const judged = all.filter((id) => (id.startsWith('gemini') ? googleIds : id.startsWith('gpt') ? openaiIds : null));
  for (const id of findMissing(judged, googleIds ?? [], openaiIds ?? [])) {
    findings.push(`${id} is not in the provider's model list any more`);
  }

  findings.forEach((f) => console.log(f));
  process.exitCode = findings.length ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
