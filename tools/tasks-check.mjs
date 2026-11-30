// Check the tasks app (tasks/) end to end, with no Google account and no network.
//
// The sheet is the source of truth and other writers (Instinct, Ron by hand) touch it at
// the same time as the app. The thing that must never happen is the app overwriting
// what someone else wrote. So this runs the REAL Apps Script (tasks/apps-script.txt)
// against an in-memory sheet, puts the real app in a real browser in front of it, and
// does to it what happens in life: tap done, add, edit while Instinct edits the same
// cell, lose signal and come back.
//
// Usage, from tools/:   npm run tasks
// Screenshots land in .preview/tasks-*.png. Exit code 1 on any failure.

import { createServer } from 'node:http';
import { readFile, mkdir } from 'node:fs/promises';
import { join, extname, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { createRequire } from 'node:module';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, '.preview');
const TOKEN = 'test-token-123';
const SCRIPT_URL = 'https://script.google.com/macros/s/TEST/exec';

const failures = [];
const passed = [];
function check(name, ok, detail = '') {
  (ok ? passed : failures).push(name + (ok || !detail ? '' : ' - ' + detail));
}

// ---------- an in-memory sheet that behaves like Apps Script's ----------
// Invented tasks in the real sheet's shape. The real sheet holds customers' phone
// numbers and this repo is public, so none of its rows are copied here.
const HEADERS = ['id', 'כותרת', 'פרטים', 'אזור', 'עדיפות', 'בוצע', 'תאריך סימון', 'בארכיון', 'דירוג (אוטומטי)'];
function freshGrid() {
  const rows = [
    ['w-1', 'לסיים את המצגת', 'לפני הפגישה של רביעי', 'היום, עבודה', '', false, '', false, 4],
    ['w-2', 'לענות לספק על ההצעה', 'מהמייל של הבוקר', 'היום, עבודה', 'דחוף', false, '', false, 1],
    ['p-1', 'להזמין תרופה לכלב', 'מחכה לתשובה מבית המרקחת', 'היום, אישי', '', false, '', false, 4],
    ['c-1', 'דנה: לחזור אליה', 'שאלה מתי מתחילים. 0541234567', 'לקוחות שחזרו אלינו', '', false, '', false, 4],
    ['l-1', 'חמישי 09:00: להתקשר למועצה', '09-7654321. לגבי הארנונה', 'מחר ובהמשך', '', false, '', false, 4],
    ['x-1', 'משימה ישנה', 'סומן כבוצע', 'ארכיון', '', true, '28.11.2026', true, 9]
  ];
  const grid = [HEADERS.slice(), ...rows];
  // Like the real sheet: checkboxes and the rank formula run down to row 12.
  while (grid.length < 12) grid.push(['', '', '', '', '', false, '', false, '']);
  const formulas = grid.map((r, i) => r.map((v, c) => (i > 0 && c === 8 ? '=RANK_FORMULA' : '')));
  return { grid, formulas };
}

function makeSpreadsheet(state) {
  const range = (r, c) => ({
    getFormula: () => state.formulas[r - 1]?.[c - 1] || '',
    getFormulaR1C1: () => state.formulas[r - 1]?.[c - 1] || '',
    setFormulaR1C1: f => { ensure(r); state.formulas[r - 1][c - 1] = f; },
    setValue: v => { ensure(r); state.grid[r - 1][c - 1] = v; state.writes.push([r, c, v]); }
  });
  function ensure(r) {
    while (state.grid.length < r) { state.grid.push(HEADERS.map(() => '')); state.formulas.push(HEADERS.map(() => '')); }
  }
  const sheet = {
    getDataRange: () => ({ getValues: () => state.grid.map(row => row.slice()) }),
    getRange: range
  };
  const book = () => ({ getSheetByName: n => (n === 'משימות' ? sheet : null), getUrl: () => 'https://docs.google.com/spreadsheets/d/TEST/edit' });
  return {
    // A project made at script.google.com has no active spreadsheet - only openById works.
    getActive: () => (state.standalone ? null : book()),
    openById: id => (id === state.sheetId ? book() : (() => { throw new Error('no access to ' + id); })()),
    flush: () => {}
  };
}

const SHEET_ID = '1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789abcd';
async function loadScript(state, sheetId = SHEET_ID) {
  state.sheetId = SHEET_ID;
  state.standalone = true;
  const src = (await readFile(join(ROOT, 'tasks/apps-script.txt'), 'utf8')).replace('__TOKEN__', TOKEN).replace('__SHEET_ID__', sheetId);
  const ctx = {
    SpreadsheetApp: makeSpreadsheet(state),
    LockService: { getScriptLock: () => ({ waitLock() {}, releaseLock() {} }) },
    ContentService: { MimeType: { JSON: 'json' }, createTextOutput: t => ({ setMimeType: () => ({ text: t }) }) },
    Utilities: { formatDate: d => d.toISOString().slice(0, 10) },
    Session: { getScriptTimeZone: () => 'Asia/Jerusalem' },
    JSON, Date, Object, Array, String
  };
  vm.createContext(ctx);
  vm.runInContext(src, ctx);
  return body => JSON.parse(ctx.doPost({ postData: { contents: JSON.stringify(body) } }).text);
}

const col = h => HEADERS.indexOf(h);
const rowOf = (state, id) => state.grid.find(r => r[0] === id);

// ---------- part 1: the script on its own ----------
async function scriptChecks() {
  const state = { ...freshGrid(), writes: [] };
  const post = await loadScript(state);

  const noId = await loadScript({ ...freshGrid(), writes: [] }, '');
  check('a script made at script.google.com without the sheet id says so', noId({ token: TOKEN, ops: [] }).error === 'no-book');

  check('wrong token is refused', post({ token: 'nope', ops: [] }).error === 'token');
  const list = post({ token: TOKEN, ops: [] });
  check('list returns the 6 tasks and skips empty rows', list.ok && list.rows.length === 6, JSON.stringify(list).slice(0, 200));
  check('booleans travel as TRUE/FALSE', list.rows[5]['בוצע'] === 'TRUE' && list.rows[0]['בוצע'] === 'FALSE');

  state.writes = [];
  post({ token: TOKEN, ops: [{ op: 'update', id: 'w-1', set: { 'בוצע': 'TRUE', 'תאריך סימון': '29.11.2026' }, base: { 'בוצע': 'FALSE', 'תאריך סימון': '' } }] });
  check('marking done writes a real boolean (keeps the checkbox)', rowOf(state, 'w-1')[col('בוצע')] === true);
  check('an update writes only the cells it was given', state.writes.length === 2, JSON.stringify(state.writes));

  // Instinct rewrote the details; the app, which saw the old text, now edits it too.
  rowOf(state, 'p-1')[col('פרטים')] = 'אינסטינקט: הוזמן מהספק';
  const res = post({ token: TOKEN, ops: [{ op: 'update', id: 'p-1', set: { 'פרטים': 'מהאפליקציה' }, base: { 'פרטים': 'מחכה לתשובה מבית המרקחת' } }] });
  check('a cell changed in the sheet since the app saw it is NOT overwritten',
    rowOf(state, 'p-1')[col('פרטים')] === 'אינסטינקט: הוזמן מהספק' && res.results[0].conflicts[0] === 'פרטים');

  post({ token: TOKEN, ops: [{ op: 'update', id: 'w-2', set: { 'דירוג (אוטומטי)': 99, 'id': 'hacked' } }] });
  check('the formula column and the id are never written', rowOf(state, 'w-2') && rowOf(state, 'w-2')[8] === 1);

  const before = state.grid.filter(r => r[0]).length;
  const add = { op: 'add', id: 't-new', set: { 'כותרת': 'משימה חדשה', 'אזור': 'היום, אישי', 'בוצע': 'FALSE', 'בארכיון': 'FALSE' } };
  post({ token: TOKEN, ops: [add] });
  const at = state.grid.findIndex(r => r[0] === 't-new');
  check('a new task lands in the first empty row, not below the checkbox block', at === 7, 'row index ' + at);
  check('the new row keeps the rank formula', state.formulas[at][8] === '=RANK_FORMULA');
  post({ token: TOKEN, ops: [add] });
  check('re-sending the same add (lost answer) does not create a twin', state.grid.filter(r => r[0]).length === before + 1);

  // The real sheet's rank column is ONE array formula in I2 covering I2:I100. With a
  // single task, the first free row is 3, and copying I2's formula there breaks the array.
  const arr = { grid: [HEADERS.slice(), ['a-1', 'one', '', 'x', '', false, '', false, 4], HEADERS.map(() => '')],
    formulas: [HEADERS.map(() => ''), HEADERS.map((h, c) => (c === 8 ? '=ARRAYFORMULA(IF(A2:A100="","",4))' : '')), HEADERS.map(() => '')], writes: [] };
  const postArr = await loadScript(arr);
  postArr({ token: TOKEN, ops: [{ op: 'add', id: 'a-2', set: { 'כותרת': 'two' } }] });
  check('an add never writes into the rank ARRAYFORMULA\'s range', arr.grid[2][0] === 'a-2' && arr.formulas[2][8] === '');

  const miss = post({ token: TOKEN, ops: [{ op: 'update', id: 'gone', set: { 'כותרת': 'x' } }] });
  check('editing a row deleted in the sheet is reported, not invented', miss.results[0].error === 'missing' && !rowOf(state, 'gone'));
}

// ---------- part 2: the app in a browser in front of the script ----------
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.json': 'application/json',
  '.png': 'image/png', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8', '.css': 'text/css' };

function serve() {
  const server = createServer(async (req, res) => {
    let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    if (p.endsWith('/')) p += 'index.html';
    try {
      const body = await readFile(join(ROOT, p));
      res.writeHead(200, { 'Content-Type': TYPES[extname(p)] || 'application/octet-stream' });
      res.end(body);
    } catch (e) { res.writeHead(404); res.end(); missing404.push(p); }
  });
  return new Promise(r => server.listen(0, () => r(server)));
}
const missing404 = [];

async function browserChecks() {
  const require = createRequire(join(ROOT, 'tools/package.json'));
  const { chromium } = require('playwright-core');
  const state = { ...freshGrid(), writes: [] };
  const post = await loadScript(state);
  const server = await serve();
  const base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || '/opt/pw-browsers/chromium' }).catch(() => chromium.launch());
  const ctx = await browser.newContext({ viewport: { width: 360, height: 640 }, deviceScaleFactor: 1, locale: 'he-IL' });
  let offline = false;
  await ctx.route(SCRIPT_URL, async route => {
    if (offline) return route.abort('internetdisconnected');
    const out = post(JSON.parse(route.request().postData() || '{}'));
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(out),
      headers: { 'access-control-allow-origin': '*' } });
  });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  await page.addInitScript(([url, token]) => {
    if (!localStorage.getItem('tasks.cfg')) localStorage.setItem('tasks.cfg', JSON.stringify({ url, token }));
  }, [SCRIPT_URL, TOKEN]);
  await mkdir(OUT, { recursive: true });
  const shot = name => page.screenshot({ path: join(OUT, `tasks-${name}.png`) });
  const text = () => page.locator('body').innerText();

  await page.goto(base + '/tasks/');
  await page.waitForSelector('.task');
  check('the list shows the open tasks', (await page.locator('main > .card .task').count()) === 5);
  check('the urgent task is first in its area', (await page.locator('main .card').first().locator('.t-title').first().innerText()) === 'לענות לספק על ההצעה');
  check('archived tasks are under "בוצעו", not in the list', /בוצעו \(1\)/.test(await text()));
  await shot('list');

  // Tap done.
  await page.locator('.task', { hasText: 'לסיים את המצגת' }).locator('.check').click();
  await page.waitForTimeout(400);   // the row fades out before the edit is queued
  await page.waitForFunction(() => !document.querySelector('.badge.wait') && JSON.parse(localStorage.getItem('tasks.outbox') || '[]').length === 0);
  check('tapping ✓ marks it done in the sheet', rowOf(state, 'w-1')[col('בוצע')] === true && rowOf(state, 'w-1')[col('תאריך סימון')] !== '');
  await shot('done');

  // Add.
  await page.fill('#addInput', 'לקנות חלב');
  await page.click('#addBtn');
  await page.waitForFunction(() => JSON.parse(localStorage.getItem('tasks.outbox') || '[]').length === 0);
  const added = state.grid.find(r => r[1] === 'לקנות חלב');
  check('a task added in the app appears in the sheet', !!added && !!added[3]);

  // Instinct edits the details while the editor is open with the old text.
  await page.locator('.task', { hasText: 'להזמין תרופה לכלב' }).click();
  await page.click('text=✏️ עריכה');
  rowOf(state, 'p-1')[col('פרטים')] = 'אינסטינקט: הוזמן';
  await page.fill('#eDetails', 'אני כתבתי משהו אחר');
  await page.fill('#eTitle', 'להזמין תרופה לכלב - דחוף');
  await shot('editor');
  await page.click('text=שמירה');
  await page.waitForFunction(() => JSON.parse(localStorage.getItem('tasks.outbox') || '[]').length === 0);
  check('Instinct\'s text survives an edit made on a stale copy', rowOf(state, 'p-1')[col('פרטים')] === 'אינסטינקט: הוזמן');
  check('…while the field that did not clash is saved', rowOf(state, 'p-1')[col('כותרת')] === 'להזמין תרופה לכלב - דחוף');
  check('…and the user is told', /השתנתה בגיליון/.test(await text()));

  // No signal.
  offline = true;
  await ctx.setOffline(true);
  await page.locator('.task', { hasText: 'למועצה' }).locator('.check').click();
  await page.waitForTimeout(1200);
  check('offline, the tap is kept and shown as waiting', /ממתינים/.test(await page.locator('#status').innerText()));
  check('offline, the sheet is untouched', rowOf(state, 'l-1')[col('בוצע')] === false);
  await shot('offline');
  await page.reload();
  await page.waitForSelector('.task');
  check('offline, the app still opens with the list after a reload', (await page.locator('.task').count()) > 3);
  offline = false;
  await ctx.setOffline(false);
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await page.waitForFunction(() => JSON.parse(localStorage.getItem('tasks.outbox') || '[]').length === 0, null, { timeout: 8000 }).catch(() => {});
  check('back online, the waiting tap reaches the sheet', rowOf(state, 'l-1')[col('בוצע')] === true);

  // A change made in the sheet shows up without touching anything.
  rowOf(state, 'c-1')[col('כותרת')] = 'דנה: לחזור אליה עד הערב';
  await page.evaluate(() => syncNow());
  await page.waitForTimeout(400);
  check('a change made in the sheet shows up in the app', /עד הערב/.test(await text()));

  // Settings for someone not yet connected.
  const fresh = await browser.newContext({ viewport: { width: 360, height: 640 }, locale: 'he-IL' });
  const p2 = await fresh.newPage();
  p2.on('pageerror', e => errors.push(String(e)));
  await p2.goto(base + '/tasks/#sheet=1HOQFf-VpboubsYM-Yvycm92lTSo20Ne_M-A7AdbDU2s');
  await p2.waitForSelector('.steps');
  await p2.screenshot({ path: join(OUT, 'tasks-setup.png') });
  check('a #sheet= link fills step 1 by itself', (await p2.inputValue('#sSheet')).includes('1HOQFf-VpboubsYM-Yvycm92lTSo20Ne_M-A7AdbDU2s') && await p2.isVisible('#sheetOk'));
  const script = await p2.evaluate(() => scriptText(draftToken(), sheetIdFrom('https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789abcd/edit?gid=0')));
  check('the copied script carries a generated token, not the placeholder', !script.includes('__TOKEN__') && /const TOKEN = '[a-z0-9]{20,}'/.test(script));
  const ids = await p2.evaluate(() => [
    'https://docs.google.com/spreadsheets/d/1HOQFf-VpboubsYM-Yvycm92lTSo20Ne_M-A7AdbDU2s/edit',
    'https://docs.google.com/spreadsheets/u/0/d/1HOQFf-VpboubsYM-Yvycm92lTSo20Ne_M-A7AdbDU2s/edit?usp=drivesdk',
    'הנה הקישור: https://docs.google.com/spreadsheets/d/1HOQFf-VpboubsYM-Yvycm92lTSo20Ne_M-A7AdbDU2s/edit#gid=0 ',
    'https://drive.google.com/open?id=1HOQFf-VpboubsYM-Yvycm92lTSo20Ne_M-A7AdbDU2s',
    '1HOQFf-VpboubsYM-Yvycm92lTSo20Ne_M-A7AdbDU2s'
  ].map(sheetIdFrom).concat(sheetIdFrom('https://script.google.com/home')));
  check('the sheet id is found in every shape a phone copies the link in',
    ids.slice(0, 5).every(x => x === '1HOQFf-VpboubsYM-Yvycm92lTSo20Ne_M-A7AdbDU2s') && ids[5] === '', JSON.stringify(ids));
  check('the copied script carries the sheet id taken from the pasted link', script.includes("const SHEET_ID = '1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789abcd'"));

  // Dates Instinct writes into titles. Pinned to a fixed "today" so the check never drifts.
  const dues = await page.evaluate(() => {
    const RealDate = Date;
    const fixed = new RealDate(2026, 10, 30, 10, 0).getTime();   // Monday 30.11.2026
    window.Date = class extends RealDate { constructor(...a) { super(...(a.length ? a : [fixed])); } static now() { return fixed; } };
    const out = [
      'שני 30.11: לתזמן את מבצע הווטסאפ',
      'חמישי 3.12 09:00: להתקשר למועצה',
      'עד 15.12: חיוב הפרשי ארנונה',
      'היום 30.11 בבוקר: להמשיך בקלוד',
      'להכין תוכנית לפני הפגישה עם דרור, רביעי 2.12 בבוקר',
      'לשתות כוס מים (30.11)',
      'ראשון 29.11: משהו שנשכח',
      'לשנות את משתנה מועד ההתחלה של 360',
      'לענות לבן (HUNT) על ארבעה נושאים',
      'GA4: לבדוק את הצעת בן'
    ].map(t => { const d = dueOf(t); return d ? [d.label, d.cls, d.title] : null; });
    window.Date = RealDate;
    return out;
  });
  const want = [
    ['היום', 'today', 'לתזמן את מבצע הווטסאפ'],
    ['חמישי 3.12 · 09:00', '', 'להתקשר למועצה'],
    ['עד 15.12', '', 'חיוב הפרשי ארנונה'],
    ['היום בבוקר', 'today', 'להמשיך בקלוד'],
    ['רביעי 2.12 בבוקר', 'soon', 'להכין תוכנית לפני הפגישה עם דרור'],
    ['היום', 'today', 'לשתות כוס מים'],
    ['באיחור · אתמול', 'late', 'משהו שנשכח'],
    null, null, null
  ];
  check('dates in titles become chips, and titles without a date are left alone',
    JSON.stringify(dues) === JSON.stringify(want), JSON.stringify(dues));

  // Priority: one tap writes the sheet's own dropdown value and moves the task up at once.
  const card = page.locator('main .card', { hasText: 'לקנות חלב' });
  const target = card.locator('.task', { hasText: 'לקנות חלב' });
  const tid = await target.getAttribute('data-id');
  await target.click();
  await page.click('.prio-pick button.p1');
  await page.evaluate(() => closeModal());
  const firstNow = await page.locator('main .card', { hasText: 'לקנות חלב' }).locator('.task').first().getAttribute('data-id');
  const urgent = await page.locator('.task[data-id="' + tid + '"]').getAttribute('class');
  await page.waitForFunction(() => JSON.parse(localStorage.getItem('tasks.outbox') || '[]').length === 0);
  check('marking a task דחוף writes the sheet\'s value, moves it to the top, and marks it',
    rowOf(state, tid)[col('עדיפות')] === 'דחוף' && firstNow === tid && /urgent/.test(urgent), [rowOf(state, tid)[col('עדיפות')], firstNow, tid, urgent].join('|'));
  await shot('priority');
  await page.locator('.task[data-id="' + tid + '"]').click();
  await page.click('.prio-pick button.p1');
  await page.evaluate(() => closeModal());
  await page.waitForFunction(() => JSON.parse(localStorage.getItem('tasks.outbox') || '[]').length === 0);
  check('tapping the chosen priority again clears it', rowOf(state, tid)[col('עדיפות')] === '');

  // The task opens to read, with one-tap call/WhatsApp for a customer.
  await page.locator('.task', { hasText: 'דנה' }).first().click();
  await page.waitForSelector('.v-title');
  check('opening a customer task offers call and WhatsApp',
    (await page.locator('.v-contacts a[href="tel:0541234567"]').count()) === 1 &&
    (await page.locator('.v-contacts a[href="https://wa.me/972541234567"]').count()) === 1);
  await shot('view');
  await page.click('text=✏️ עריכה');
  check('editing is one tap from the task screen', await page.isVisible('#eTitle'));
  await page.evaluate(() => closeModal());

  await page.evaluate(() => toggleTheme());
  await shot('light');

  const all = await text();
  check('no "undefined"/"NaN"/[object Object] on screen', !/undefined|NaN|\[object Object\]/.test(all));
  check('no JS errors', !errors.length, errors.join(' | '));
  check('no local file 404s', !missing404.length, missing404.join(', '));

  await browser.close();
  server.close();
}

await scriptChecks();
await browserChecks();
console.log(passed.map(p => '  ✓ ' + p).join('\n'));
if (failures.length) {
  console.log(failures.map(f => '  ✗ ' + f).join('\n'));
  console.log(`\nFAIL ${failures.length} of ${passed.length + failures.length}`);
  process.exit(1);
}
console.log(`\nPASS ${passed.length} of ${passed.length}`);
