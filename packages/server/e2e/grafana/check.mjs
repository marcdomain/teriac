// Opens the dashboards in Chrome (through its DevTools protocol, no packages needed) and checks
// every panel. Usage: node check.mjs <grafana url> <folder for pictures>
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const [base, out] = process.argv.slice(2);
const WIDTH = 1600, UNIT = 38; // one step of Grafana's grid: 30px and an 8px gap
const sleep = ms => new Promise(r => setTimeout(r, ms));
const chrome = spawn(process.env.CHROME ?? 'google-chrome', ['--headless=new', '--no-sandbox', '--hide-scrollbars', '--remote-debugging-port=9333', `--user-data-dir=${mkdtempSync(join(tmpdir(), 'chrome-'))}`, 'about:blank'], { stdio: 'ignore' });
let tab;
for (let i = 0; i < 60 && !tab; i++) { await sleep(500); tab = (await fetch('http://127.0.0.1:9333/json').then(r => r.json()).catch(() => [])).find(t => t.type === 'page'); }
const ws = new WebSocket(tab.webSocketDebuggerUrl);
await new Promise(r => { ws.onopen = r; });
let id = 0; const waiting = new Map(), crashes = [];
ws.onmessage = ({ data }) => { const m = JSON.parse(data); if (m.id) waiting.get(m.id)(m.result ?? m); else if (m.method === 'Runtime.exceptionThrown') crashes.push(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text); };
const cdp = (method, params = {}) => new Promise(r => { waiting.set(++id, r); ws.send(JSON.stringify({ id, method, params })); });
await cdp('Page.enable'); await cdp('Runtime.enable');

// Runs in the page: each panel's title, whether it shows an error, and its text.
const look = `(() => {
  const panels = [...document.querySelectorAll('section[data-testid^="data-testid Panel header"]')].map(s => ({
    title: s.dataset.testid.replace('data-testid Panel header ', ''), top: s.getBoundingClientRect().top, text: s.innerText,
    error: !!s.querySelector('[data-testid="data-testid Panel status error"]') || /Panel plugin not found|An unexpected error happened/.test(s.innerText) }));
  return JSON.stringify({ panels, busy: document.querySelectorAll('[aria-label="Panel loading bar"]').length, page: document.body.innerText.slice(0, 300) });
})()`;

const problems = [];
const open = async (file, query, pictures) => {
  const board = JSON.parse(readFileSync(new URL(`../../../../charts/teriac-server/monitoring/${file}.json`, import.meta.url), 'utf-8'));
  const want = board.panels.filter(p => p.type !== 'row'), rows = board.panels.filter(p => p.type === 'row');
  const end = Math.max(...board.panels.map(p => p.gridPos.y + p.gridPos.h));
  // Tall enough for everything: Grafana only loads the panels in view.
  await cdp('Emulation.setDeviceMetricsOverride', { width: WIDTH, height: end * UNIT + 500, deviceScaleFactor: 1, mobile: false });
  await cdp('Page.navigate', { url: `${base}/d/${board.uid}?from=now-24h&to=now&kiosk&theme=dark${query}` });
  let s, calm = 0;
  for (let i = 0; i < 90 && calm < 4; i++) { await sleep(1000); s = JSON.parse((await cdp('Runtime.evaluate', { expression: look })).result.value); calm = s.panels.length >= want.length && !s.busy ? calm + 1 : 0; }
  const name = `${board.title}${query ? ` (${query.slice(1)})` : ''}`;
  for (const p of want) {
    const seen = s.panels.find(x => x.title === p.title);
    if (!seen) problems.push(`${name}: "${p.title}" is missing`);
    else if (seen.error) problems.push(`${name}: "${p.title}" shows an error: ${seen.text.slice(0, 200)}`);
    else if (!query && (/\bNo data\b/.test(seen.text) || (p.type !== 'stat' && p.type !== 'table' && seen.text.includes(p.fieldConfig.defaults.noValue)))) problems.push(`${name}: "${p.title}" is empty`);
  }
  console.log(`${name}: ${s.panels.length} of ${want.length} panels${s.panels.length ? '' : `; the page says: ${s.page}`}`);
  const first = s.panels.find(x => x.title === want[0].title);
  const zero = first ? first.top - want[0].gridPos.y * UNIT : 0;
  const picture = async (to, y, height) => writeFileSync(join(out, to), Buffer.from((await cdp('Page.captureScreenshot', { format: 'png', clip: { x: 0, y, width: WIDTH, height, scale: 1 } })).data, 'base64'));
  if (pictures) for (const [i, r] of rows.entries()) {
    const from = i ? zero + r.gridPos.y * UNIT : 0, to = zero + (i + 1 < rows.length ? rows[i + 1].gridPos.y : end) * UNIT;
    await picture(`${file}-${i + 1}-${r.title.split('(')[0].trim().toLowerCase().replace(/[^a-z]+/g, '-')}.png`, from, to - from);
  }
  return s;
};

await open('teriac-server', '', true);
await open('teriac-projects', '', true);
// Each filter leaves only what it names: the Person one, and "More filters", which takes any label.
for (const [query, keeps, drops] of [['&var-user=ada&var-kind=plan', 'ada', 'bola'], ['&var-filters=user%7C%3D%7Cbola', 'bola', 'ada']]) {
  const people = (await open('teriac-projects', query, false)).panels.find(p => p.title === 'People')?.text ?? '';
  if (!people.includes(keeps) || people.includes(drops)) problems.push(`${query} does not filter: ${people.slice(0, 300)}`);
}
// Grafana 13 asks for filter suggestions before the data source is picked, and carries on without them.
for (const c of new Set(crashes)) if (!c.includes('_fetchRecommendedDrilldowns')) problems.push(`page error: ${c.slice(0, 300)}`);
for (const p of problems) console.error('✖', p);
chrome.kill();
if (!problems.length) console.log('✔ every panel works');
process.exit(problems.length ? 1 : 0);
