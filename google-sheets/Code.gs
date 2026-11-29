/**
 * Household — Google Sheets edition.
 *
 * The spreadsheet this script is attached to is the database:
 *   Tasks     one row per task (edit it directly if you like)
 *   Members   who's in the household and how each person wants to be reminded
 *   Settings  household-wide preferences
 *   Activity  a log of every change; used to email the other person
 *
 * The script also serves:
 *   - a small private API (doPost) for the app, which is a web page hosted on GitHub Pages
 *     (the docs/ folder). Each person opens it with a personal link that carries their key.
 *   - a timer (runScheduledJobs) that emails reminders and syncs Google Calendar
 *
 * Functions ending in "_" are private: the web page can't call them.
 *
 * Shopping lives in a second spreadsheet, Home – Groceries (see "Shopping" below), so the script
 * asks Google for access to spreadsheets, not only this one. It opens no other sheet than those two.
 */

// ---------------------------------------------------------------- Layout

const TASKS = 'Tasks';
const MEMBERS = 'Members';
const SETTINGS = 'Settings';
const ACTIVITY = 'Activity';

const TASK_COLUMNS = ['ID', 'Done', 'Task', 'Due date', 'Time', 'Owner', 'Repeats', 'Prep steps', 'Notes',
  'Category', 'Reminders', 'Created by', 'Created', 'Updated', 'Completed', 'Calendar event', 'Next ID'];
const MEMBER_COLUMNS = ['Name', 'Email', 'Email reminders', 'Email updates', 'Morning summary', 'Calendar invites'];
const ACTIVITY_COLUMNS = ['When', 'Who', 'What', 'Task ID', 'Task', 'Owner', 'Due', 'Details', 'Emailed'];

const REPEATS = {
  Never: null,
  Daily: { unit: 'day', interval: 1 },
  Weekly: { unit: 'week', interval: 1 },
  'Every 2 weeks': { unit: 'week', interval: 2 },
  Monthly: { unit: 'month', interval: 1 },
  Quarterly: { unit: 'month', interval: 3 },
  'Every 6 months': { unit: 'month', interval: 6 },
  Yearly: { unit: 'year', interval: 1 },
};

const DEFAULT_SETTINGS = [
  ['Household name', 'Our household', 'Shown at the top of the app and in emails.'],
  ['Default reminders', '1 day, 1 hour', 'Used for new tasks. Options: 1 week, 2 days, 1 day, 2 hours, 1 hour, 30 minutes, at the time.'],
  ['Morning summary time', '07:00', "When the daily summary email goes out (24-hour clock) to people who've turned it on."],
  ['Calendar sync', 'Yes', 'Yes = put tasks with a date in Google Calendar, with alerts, for members who turned on Calendar invites.'],
  ['Quick times', '09:00, 13:00, 19:00', 'The one-tap times the app offers when you pick a time (24-hour clock, comma separated).'],
  ['Evening nudge time', '18:00', 'A task with a date but no time gets an email at this time the day before, asking for a time.'],
  ['App address', 'https://nasermutawi.github.io/hometest/', 'Where the app lives (GitHub Pages). Used in personal links and in email links.'],
  ['Server address', '', 'The web app link from Deploy (ends in /exec). Paste it here if myLink asks for it.'],
  ['Groceries sheet', '', "The Home – Groceries Sheet's link. Shopping keeps its items, cart and price requests there."],
];

// The Owner column holds a member's name, "Shared" or "Unassigned".
const OWNER_SHARED = 'Shared';
const OWNER_NONE = 'Unassigned';
const LEGACY_NONE = ['', 'anyone', 'unassigned', 'nobody'];
const NO_TIME_DEFAULT = '09:00';

// ---------------------------------------------------------------- Setup

/** Run this once from the Apps Script editor. Safe to run again. */
function setup() {
  fresh_();
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const tasks = ensureSheet_(ss, TASKS, TASK_COLUMNS);
  const members = ensureSheet_(ss, MEMBERS, MEMBER_COLUMNS);
  const settings = ensureSheet_(ss, SETTINGS, ['Setting', 'Value', 'What it does']);
  const activity = ensureSheet_(ss, ACTIVITY, ACTIVITY_COLUMNS);

  // Settings rows (keep existing values).
  const existing = settings.getLastRow() > 1 ? settings.getRange(2, 1, settings.getLastRow() - 1, 2).getValues() : [];
  const have = new Set(existing.map((r) => String(r[0])));
  DEFAULT_SETTINGS.forEach((row) => { if (!have.has(row[0])) settings.appendRow(row); });
  removeSetting_('Assistant key'); // the old Claude connector key; no longer used
  removeSetting_('App link'); // replaced by App address
  settings.setColumnWidth(1, 190).setColumnWidth(2, 220).setColumnWidth(3, 520);

  // The person running setup becomes the first member.
  const email = Session.getEffectiveUser().getEmail();
  if (email && !findMember_(email)) {
    const name = email.split('@')[0].replace(/[._\d]+/g, ' ').trim().split(' ')[0] || 'Me';
    members.appendRow([name.charAt(0).toUpperCase() + name.slice(1), email, 'Yes', 'Yes', 'No', 'Yes']);
    forgetShared_('members');
  }
  forgetShared_('settings');

  formatTasks_(tasks);
  members.getRange('C2:F').setDataValidation(SpreadsheetApp.newDataValidation().requireValueInList(['Yes', 'No'], true).build());
  members.setColumnWidth(2, 240);
  activity.setColumnWidth(1, 150).setColumnWidth(5, 220).setColumnWidth(8, 260);
  activity.getRange('A2:A').setNumberFormat('ddd d mmm yyyy, hh:mm');
  refreshOwnerChoices_();

  // Timers: reminders/emails every 5 minutes; log edits made directly in the sheet.
  ScriptApp.getProjectTriggers().forEach((t) => {
    if (['runScheduledJobs', 'onSheetEdit'].includes(t.getHandlerFunction())) ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('runScheduledJobs').timeBased().everyMinutes(5).create();
  ScriptApp.newTrigger('onSheetEdit').forSpreadsheet(ss).onEdit().create();
  PropertiesService.getScriptProperties().setProperty('lastRun', new Date().toISOString());

  const sheet1 = ss.getSheetByName('Sheet1');
  if (sheet1 && sheet1.getLastRow() === 0 && ss.getSheets().length > 1) ss.deleteSheet(sheet1);
  ss.setActiveSheet(tasks);
  return 'Setup complete';
}

/** Run this from the script editor if the app won't open: the log says what the app would see. */
function checkSetup() {
  fresh_();
  const state = getState();
  if (state.error) {
    console.log(`Problem: ${state.message}`);
    return;
  }
  console.log(`Signed in as: ${state.email}`);
  console.log(`In the Members tab: ${state.me ? `yes, as ${state.me.name}` : 'not yet (the app will ask for a name)'}`);
  console.log(`Members: ${state.members.map((m) => `${m.name} <${m.email}>`).join(', ') || 'none'}`);
  console.log(`Tasks: ${state.tasks.length}`);
  try {
    const shop = groceries_();
    console.log(`Groceries sheet: ${shop ? `linked (${shop.getName()})` : 'not linked yet. Paste its link into the Groceries sheet row of Settings.'}`);
  } catch (err) {
    console.log(`Groceries sheet: ${err.message}`);
  }
  console.log(`App address: ${state.household.appUrl}`);
  try {
    console.log(`Server address: ${serverAddress_()}`);
  } catch (err) {
    console.log(`Server address: ${err.message}`);
  }
  const triggers = ScriptApp.getProjectTriggers().map((t) => t.getHandlerFunction());
  console.log(`Timers: ${triggers.join(', ') || 'none. Run setup.'}`);
  console.log('The server side works. If the app still will not open, the problem is in the browser: see the guide.');
}

function ensureSheet_(ss, name, headers) {
  let sh = ss.getSheetByName(name);
  if (!sh) sh = ss.insertSheet(name);
  if (sh.getLastRow() === 0) sh.appendRow(headers);
  else {
    // Add any columns introduced by newer versions of this script.
    const current = sh.getRange(1, 1, 1, Math.max(sh.getLastColumn(), 1)).getValues()[0].map(String);
    headers.filter((h) => !current.includes(h)).forEach((h, i) => sh.getRange(1, current.length + 1 + i).setValue(h));
  }
  sh.setFrozenRows(1);
  sh.getRange(1, 1, 1, sh.getLastColumn()).setFontWeight('bold').setBackground('#e3efea');
  return sh;
}

function formatTasks_(sh) {
  const col = (name) => TASK_COLUMNS.indexOf(name) + 1;
  const all = (name) => sh.getRange(2, col(name), sh.getMaxRows() - 1, 1);
  // Checkbox validation (not insertCheckboxes, which fills every row with FALSE).
  all('Done').setDataValidation(SpreadsheetApp.newDataValidation().requireCheckbox().build());
  all('Due date').setNumberFormat('ddd d mmm yyyy');
  all('Time').setNumberFormat('@');
  all('Repeats').setDataValidation(SpreadsheetApp.newDataValidation().requireValueInList(Object.keys(REPEATS), true).build());
  all('Category').setDataValidation(SpreadsheetApp.newDataValidation().requireValueInList(CATEGORIES, true).build());
  ['Created', 'Updated', 'Completed'].forEach((c) => all(c).setNumberFormat('d mmm yyyy, hh:mm'));
  all('Prep steps').setWrap(true);
  all('Notes').setWrap(true);
  sh.setColumnWidth(col('ID'), 45).setColumnWidth(col('Done'), 50).setColumnWidth(col('Task'), 240)
    .setColumnWidth(col('Prep steps'), 300).setColumnWidth(col('Notes'), 220);
  sh.hideColumns(col('Calendar event'), 2);

  // Overdue in red, done greyed out.
  const range = sh.getRange(2, 1, sh.getMaxRows() - 1, TASK_COLUMNS.length);
  const d = columnLetter_(col('Done'));
  const due = columnLetter_(col('Due date'));
  sh.setConditionalFormatRules([
    SpreadsheetApp.newConditionalFormatRule().whenFormulaSatisfied(`=$${d}2=TRUE`)
      .setFontColor('#9aa49f').setStrikethrough(true).setRanges([range]).build(),
    SpreadsheetApp.newConditionalFormatRule().whenFormulaSatisfied(`=AND($${d}2=FALSE,$${due}2<>"",$${due}2<TODAY())`)
      .setFontColor('#b23b2e').setRanges([range]).build(),
  ]);
}

function columnLetter_(n) {
  let s = '';
  for (; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}

/** Keeps the Owner dropdown in the Tasks tab in line with the Members tab. */
function refreshOwnerChoices_() {
  const names = members_().map((m) => m.name).concat(OWNER_SHARED, OWNER_NONE);
  const sh = sheet_(TASKS);
  sh.getRange(2, TASK_COLUMNS.indexOf('Owner') + 1, sh.getMaxRows() - 1, 1)
    .setDataValidation(SpreadsheetApp.newDataValidation().requireValueInList(names, true).build());
}

// ---------------------------------------------------------------- Sheet access

function ss_() { return SpreadsheetApp.getActiveSpreadsheet(); }

function sheet_(name) {
  const sh = ss_().getSheetByName(name);
  if (!sh) throw new Error(`The "${name}" tab is missing. Open Extensions > Apps Script and run setup.`);
  return sh;
}

function tz_() { return ss_().getSpreadsheetTimeZone(); }
function fmt_(date, pattern) { return Utilities.formatDate(date, tz_(), pattern); }
function parseLocal_(text, pattern) { return Utilities.parseDate(text, tz_(), pattern); }

function table_(name) {
  return tableOf_(sheet_(name));
}

function tableOf_(sh) {
  const lastRow = sh.getLastRow();
  const lastCol = sh.getLastColumn();
  const values = lastRow > 0 ? sh.getRange(1, 1, lastRow, lastCol).getValues() : [[]];
  const headers = values[0].map(String);
  const rows = values.slice(1).map((r, i) => {
    const o = { _row: i + 2 };
    headers.forEach((h, j) => { o[h] = r[j]; });
    return o;
  });
  return { sh, headers, rows };
}

function writeRow_(table, row, obj) {
  const values = table.headers.map((h) => (h in obj ? obj[h] : ''));
  table.sh.getRange(row, 1, 1, values.length).setValues([values]);
  // Keep the in-memory copy in step, so the rest of this request needn't read the tab again.
  const copy = { _row: row };
  table.headers.forEach((h, j) => { copy[h] = values[j]; });
  const i = table.rows.findIndex((r) => r._row === row);
  if (i >= 0) table.rows[i] = copy;
  else table.rows.push(copy);
}

function withLock_(fn) {
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    return fn();
  } finally {
    lock.releaseLock();
  }
}

// ---------------------------------------------------------------- Settings & members

// Each call from the app is a separate run of the script. Within one run, the Settings,
// Members and Tasks tabs are read at most once and remembered; every public function starts
// with a fresh slate.
let cache_ = {};
function fresh_() { cache_ = {}; }

// Settings and Members rarely change, so they are also kept in Apps Script's cache for a few
// minutes, shared between requests. The app clears it whenever it writes to those tabs, and
// so does an edit typed into either tab; anything else (rows deleted by hand, say) shows up
// within SHARED_CACHE_SECONDS.
const SHARED_CACHE_SECONDS = 300;

function scriptCache_() {
  try { return CacheService.getScriptCache(); } catch (err) { return null; }
}

function shared_(name, read) {
  if (cache_[name]) return cache_[name];
  const cache = scriptCache_();
  const key = `household:${name}`;
  if (cache) {
    try {
      const hit = cache.get(key);
      if (hit) return (cache_[name] = JSON.parse(hit));
    } catch (err) { /* read the sheet instead */ }
  }
  cache_[name] = read();
  if (cache) {
    try { cache.put(key, JSON.stringify(cache_[name]), SHARED_CACHE_SECONDS); } catch (err) { /* too big or unavailable: fine */ }
  }
  return cache_[name];
}

function forgetShared_(name) {
  delete cache_[name];
  const cache = scriptCache_();
  if (cache) {
    try { cache.remove(`household:${name}`); } catch (err) { /* nothing cached */ }
  }
}

function getSetting_(key) {
  const settings = shared_('settings', () => {
    const sh = ss_().getSheetByName(SETTINGS);
    const rows = !sh || sh.getLastRow() < 2 ? [] : sh.getRange(2, 1, sh.getLastRow() - 1, 2).getValues();
    // Stored as text, which is all getSetting_ ever hands out.
    return rows.map((r) => [String(r[0]), String(r[1])]);
  });
  const row = settings.find((r) => r[0] === key);
  return row ? row[1].trim() : '';
}

function removeSetting_(key) {
  forgetShared_('settings');
  const sh = sheet_(SETTINGS);
  const rows = sh.getLastRow() > 1 ? sh.getRange(2, 1, sh.getLastRow() - 1, 1).getValues() : [];
  const i = rows.findIndex((r) => String(r[0]) === key);
  if (i >= 0) sh.deleteRow(i + 2);
}

function setSetting_(key, value) {
  forgetShared_('settings');
  const sh = sheet_(SETTINGS);
  const rows = sh.getLastRow() > 1 ? sh.getRange(2, 1, sh.getLastRow() - 1, 1).getValues() : [];
  const i = rows.findIndex((r) => String(r[0]) === key);
  if (i >= 0) sh.getRange(i + 2, 2).setValue(value);
  else sh.appendRow([key, value, '']);
}

const yes_ = (v) => /^(yes|y|true|1)$/i.test(String(v).trim());

function members_() {
  return shared_('members', readMembers_);
}

function readMembers_() {
  return table_(MEMBERS).rows.filter((r) => String(r.Name).trim()).map((r) => ({
    row: r._row,
    name: String(r.Name).trim(),
    email: String(r.Email).trim().toLowerCase(),
    emailReminders: yes_(r['Email reminders']),
    emailUpdates: yes_(r['Email updates']),
    morningSummary: yes_(r['Morning summary']),
    calendarInvites: yes_(r['Calendar invites']),
  }));
}

function findMember_(email) {
  if (!email) return null;
  return members_().find((m) => m.email === String(email).toLowerCase()) || null;
}

function memberByName_(name) {
  if (!name) return null;
  return members_().find((m) => m.name.toLowerCase() === String(name).trim().toLowerCase()) || null;
}

/** The person using the web app, or null if they aren't in the Members tab yet. */
function currentMember_() {
  return findMember_(currentEmail_());
}

function requireMember_() {
  const me = currentMember_();
  if (!me) throw new Error('You are not in the Members tab yet. Reload the app to join.');
  return me;
}

// ---------------------------------------------------------------- Value conversion

function dateStr_(v) {
  if (v instanceof Date && !isNaN(v)) return fmt_(v, 'yyyy-MM-dd');
  const s = String(v || '').trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : '';
}

function timeStr_(v) {
  if (v instanceof Date && !isNaN(v)) return fmt_(v, 'HH:mm');
  const m = /^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/i.exec(String(v || '').trim());
  if (!m) return '';
  let h = Number(m[1]);
  if (m[3]) h = (h % 12) + (m[3].toLowerCase() === 'pm' ? 12 : 0);
  return h > 23 ? '' : `${String(h).padStart(2, '0')}:${m[2] || '00'}`;
}

const iso_ = (v) => (v instanceof Date && !isNaN(v) ? v.toISOString() : '');

const REMINDER_WORDS = [[10080, '1 week'], [2880, '2 days'], [1440, '1 day'], [120, '2 hours'], [60, '1 hour'], [30, '30 minutes'], [0, 'at the time']];

function parseReminders_(text) {
  const out = [];
  String(text || '').toLowerCase().split(/[,;\n]+/).forEach((part) => {
    const p = part.trim();
    if (!p) return;
    if (/at (the )?time|on time/.test(p)) { out.push(0); return; }
    const m = /(\d+)\s*(week|day|hour|hr|minute|min)/.exec(p);
    if (m) out.push(Number(m[1]) * { week: 10080, day: 1440, hour: 60, hr: 60, minute: 1, min: 1 }[m[2]]);
  });
  return [...new Set(out)].sort((a, b) => b - a);
}

function formatReminders_(minutes) {
  if (!minutes || !minutes.length) return 'None'; // an empty cell means "the household default"
  return minutes.map((m) => {
    const known = REMINDER_WORDS.find(([v]) => v === m);
    if (known) return known[1];
    if (m % 1440 === 0) return `${m / 1440} days`;
    if (m % 60 === 0) return `${m / 60} hours`;
    return `${m} minutes`;
  }).join(', ');
}

// Prep steps live in one cell, one per line: "☐ Clear the cupboard (1 day before)".
function parsePrep_(text) {
  return String(text || '').split('\n').map((line) => line.trim()).filter(Boolean).map((line) => {
    const done = /^(☑|✅|\[x\])/i.test(line);
    let title = line.replace(/^(☐|☑|✅|\[ ?\]|\[x\]|-|•)\s*/i, '');
    let daysBefore = 0;
    const m = /\s*\((?:(\d+) days? before|same day)\)\s*$/i.exec(title);
    if (m) {
      daysBefore = m[1] ? Number(m[1]) : 0;
      title = title.slice(0, m.index);
    }
    return { title: title.trim(), daysBefore, done };
  }).filter((s) => s.title);
}

function formatPrep_(steps) {
  return (steps || []).map((s) => {
    const when = s.daysBefore > 0 ? `${s.daysBefore} day${s.daysBefore === 1 ? '' : 's'} before` : 'same day';
    return `${s.done ? '☑' : '☐'} ${s.title} (${when})`;
  }).join('\n');
}

function toTask_(r) {
  const owner = String(r.Owner || '').trim();
  return {
    row: r._row,
    id: Number(r.ID) || null,
    done: r.Done === true || String(r.Done).toUpperCase() === 'TRUE',
    title: String(r.Task || '').trim(),
    dueDate: dateStr_(r['Due date']),
    time: timeStr_(r.Time),
    owner: ownerValue_(owner),
    repeats: REPEATS[String(r.Repeats || '').trim()] !== undefined ? String(r.Repeats).trim() : 'Never',
    prep: parsePrep_(r['Prep steps']),
    notes: String(r.Notes || ''),
    category: CATEGORIES.includes(String(r.Category)) ? String(r.Category) : 'other',
    reminders: r.Reminders === '' || r.Reminders == null ? parseReminders_(getSetting_('Default reminders')) : parseReminders_(r.Reminders),
    createdBy: String(r['Created by'] || ''),
    created: r.Created,
    updated: r.Updated,
    completed: r.Completed,
    calendarEvent: String(r['Calendar event'] || ''),
    nextId: Number(r['Next ID']) || null,
  };
}

function fromTask_(t) {
  return {
    ID: t.id,
    Done: Boolean(t.done),
    Task: t.title,
    'Due date': t.dueDate ? parseLocal_(t.dueDate, 'yyyy-MM-dd') : '',
    Time: t.time || '',
    Owner: t.owner || OWNER_NONE,
    Repeats: t.repeats || 'Never',
    'Prep steps': formatPrep_(t.prep),
    Notes: t.notes || '',
    Category: t.category || 'other',
    Reminders: formatReminders_(t.reminders),
    'Created by': t.createdBy || '',
    Created: t.created || '',
    Updated: t.updated || '',
    Completed: t.completed || '',
    'Calendar event': t.calendarEvent || '',
    'Next ID': t.nextId || '',
  };
}

/** '' (unassigned), 'Shared' or the text as written; the sheet may also say "Anyone" from older versions. */
function ownerValue_(text) {
  const s = String(text || '').trim();
  if (LEGACY_NONE.includes(s.toLowerCase())) return '';
  if (s.toLowerCase() === OWNER_SHARED.toLowerCase()) return OWNER_SHARED;
  return s;
}

/** A valid owner for saving: a member's exact name, 'Shared' or '' (unassigned). Throws for unknown names. */
function cleanOwner_(text) {
  const v = ownerValue_(text);
  if (!v || v === OWNER_SHARED) return v;
  const m = memberByName_(v);
  if (!m) throw new Error(`"${v}" isn't in the Members tab.`);
  return m.name;
}

function ownerLabel_(owner) {
  return owner || OWNER_NONE;
}

/** When the task happens (a Date), or null if it has no date. */
function dueAt_(t) {
  return t.dueDate ? parseLocal_(`${t.dueDate} ${t.time || NO_TIME_DEFAULT}`, 'yyyy-MM-dd HH:mm') : null;
}

/** Prep "N days before" is due at 6pm that day; same-day prep two hours before the task. */
function prepDueAt_(t, step) {
  const due = dueAt_(t);
  if (!due) return null;
  if (step.daysBefore <= 0) return new Date(due.getTime() - 2 * 3600000);
  return parseLocal_(`${shiftDate_(t.dueDate, 'day', -step.daysBefore)} 18:00`, 'yyyy-MM-dd HH:mm');
}

/** Calendar arithmetic on "yyyy-MM-dd" strings; months clamp to the end of short months. */
function shiftDate_(dateStr, unit, n) {
  const [y, m, d] = dateStr.split('-').map(Number);
  let date;
  if (unit === 'day' || unit === 'week') {
    date = new Date(Date.UTC(y, m - 1, d + n * (unit === 'week' ? 7 : 1)));
  } else {
    const months = (m - 1) + n * (unit === 'year' ? 12 : 1);
    const year = y + Math.floor(months / 12);
    const month = ((months % 12) + 12) % 12;
    const last = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
    date = new Date(Date.UTC(year, month, Math.min(d, last)));
  }
  return date.toISOString().slice(0, 10);
}

function when_(t) {
  const due = dueAt_(t);
  if (!due) return '';
  const sameYear = fmt_(due, 'yyyy') === fmt_(new Date(), 'yyyy');
  return fmt_(due, sameYear ? 'EEE d MMM' : 'EEE d MMM yyyy') + (t.time ? `, ${t.time}` : '');
}

// ---------------------------------------------------------------- Task operations

/** The Tasks tab, read once per request; writeRow_ keeps it current, and deleting a row forgets it. */
function tasksTable_() {
  if (!cache_.tasksTable) cache_.tasksTable = table_(TASKS);
  return cache_.tasksTable;
}

function deleteTaskRow_(row) {
  sheet_(TASKS).deleteRow(row);
  delete cache_.tasksTable;
}

function tasks_() {
  return tasksTable_().rows.map(toTask_).filter((t) => t.title);
}

function taskById_(id) {
  const t = tasks_().find((x) => x.id === Number(id));
  if (!t) throw new Error('That task no longer exists. It may have been deleted.');
  return t;
}

function saveTaskRow_(t) {
  writeRow_(tasksTable_(), t.row, fromTask_(t));
}

function nextId_() {
  return tasks_().reduce((max, t) => Math.max(max, t.id || 0), 0) + 1;
}

function log_(who, what, t, details) {
  sheet_(ACTIVITY).appendRow([new Date(), who, what, t ? t.id : '', t ? t.title : '', t ? ownerLabel_(t.owner) : '', t ? when_(t) : '', details || '', '']);
}

function cleanTask_(data) {
  const title = String(data.title || '').trim();
  if (!title) throw new Error('Give the task a title.');
  const repeats = data.repeats && REPEATS[data.repeats] !== undefined ? data.repeats : 'Never';
  const dueDate = dateStr_(data.dueDate);
  if (repeats !== 'Never' && !dueDate) throw new Error('A repeating task needs a date to start from.');
  return {
    title,
    dueDate,
    time: timeStr_(data.time),
    owner: cleanOwner_(data.owner),
    repeats,
    prep: (data.prep || []).filter((s) => s && String(s.title || '').trim())
      .map((s) => ({ title: String(s.title).trim(), daysBefore: Math.max(0, Number(s.daysBefore) || 0), done: Boolean(s.done) })),
    notes: String(data.notes || ''),
    category: CATEGORIES.includes(data.category) ? data.category : 'other',
    reminders: Array.isArray(data.reminders) ? data.reminders.map(Number).filter((n) => n >= 0) : parseReminders_(getSetting_('Default reminders')),
  };
}

function createTask_(data, actor) {
  const t = insertTask_(data, actor);
  log_(actor, 'added', t, '');
  return t;
}

/** Writes a new task under the last row that has a title. */
function insertTask_(data, actor) {
  const now = new Date();
  const t = { ...cleanTask_(data), id: nextId_(), done: false, createdBy: actor, created: now, updated: now, completed: '', calendarEvent: '', nextId: null };
  const table = tasksTable_();
  const used = table.rows.filter((r) => String(r.Task || '').trim() || r.ID);
  t.row = used.length ? used[used.length - 1]._row + 1 : 2;
  writeRow_(table, t.row, fromTask_(t));
  return t;
}

function updateTask_(id, data, actor) {
  const before = taskById_(id);
  const clean = cleanTask_({ ...before, ...data });
  const t = { ...before, ...clean, updated: new Date() };
  saveTaskRow_(t);
  if (t.owner !== before.owner) log_(actor, 'assigned', t, '');
  if (t.dueDate !== before.dueDate || t.time !== before.time) log_(actor, 'moved', t, '');
  if (data.done !== undefined && Boolean(data.done) !== before.done) return setDone_(t, Boolean(data.done), actor);
  return t;
}

/** Marks a task done or not done. Completing a repeating task schedules the next one. */
function setDone_(t, done, actor) {
  t.done = done;
  t.updated = new Date();
  t.completed = done ? new Date() : '';
  let next = null;
  if (done && REPEATS[t.repeats] && t.dueDate && !t.nextId) {
    const rule = REPEATS[t.repeats];
    let date = t.dueDate;
    const today = fmt_(new Date(), 'yyyy-MM-dd');
    // Skip occurrences already in the past (e.g. done very late).
    for (let i = 0; i < 1000; i++) {
      date = shiftDate_(date, rule.unit, rule.interval);
      if (date > today) break;
    }
    next = insertTask_({ ...t, dueDate: date, prep: t.prep.map((s) => ({ ...s, done: false })) }, actor);
    t.nextId = next.id;
  }
  saveTaskRow_(t);
  log_(actor, done ? 'finished' : 'reopened', t, next ? `The next one is set for ${when_(next)}.` : '');
  return t;
}

function deleteTask_(id, actor) {
  const t = taskById_(id);
  log_(actor, 'deleted', t, t.calendarEvent ? `calendar:${t.calendarEvent}` : '');
  deleteTaskRow_(t.row);
}

// ---------------------------------------------------------------- Shopping (a Melody Duet)

// Shopping lives in its own Google Sheet, "Home – Groceries", whose link goes in the Groceries
// sheet row of the Settings tab. There:
//   Items          the catalogue: each thing we buy, typed once (name, size, brand, heart)
//   Shopping list  the cart: one row per item with its quantity (Status Needed or In basket)
//   Requests       "Get prices": a row each time someone asks a Claude to compare the stores
//   Item insights  written by Claude from Order history; the app only reads it
//   Baskets, Basket lines  written by Claude after a price run; the app only reads them
// The app never places orders. A Claude picks up a waiting request, fills baskets, and stops at checkout.

const GROCERIES_SETTING = 'Groceries sheet';
const ITEMS = 'Items';
const CART = 'Shopping list';
const REQUESTS = 'Requests';
const INSIGHTS = 'Item insights';
const ITEM_COLUMNS = ['ID', 'Item', 'Size', 'Brand', 'Heart', 'Aisle', 'Added by', 'Added on'];
const CART_COLUMNS = ['Item', 'Qty', 'Added by', 'Added on', '1st choice store', '2nd choice store', 'Notes', 'Status', 'Size', 'Brand', 'Item ID', 'Missed at'];
const REQUEST_COLUMNS = ['ID', 'Status', 'Asked by', 'Asked on', 'Items', 'Started', 'Finished', 'Note', 'Saved (AED)', 'Dropped'];
// A request's Status, as the app and the melody-shopping-run skill use it:
//   waiting → running → ready (or failed), then ordered / closed (Ordered it?) or pulled back.
// While the newest request is waiting, running or ready, the cart is locked: it's what Claude is
// pricing (or priced), so nobody can +1 it from an old copy. Pull it back unlocks it.
const CART_LOCKED = ['waiting', 'running', 'ready'];
const IN_CART = ['', 'needed', 'in basket'];
const MAX_QTY = 99;

// Aisles are set automatically from the name (Claude's Category in Item insights wins).
// Earlier rules win: "eggplant" is veg before "egg" is dairy.
const AISLES = [
  ['Fruit and veg', '\\b(fruit|veg|salad|apple|banana|berr|blueberr|strawberr|raspberr|grape|orange|lemon|lime|mango|melon|watermelon|avocado|tomato|cucumber|lettuce|spinach|rocket|kale|onion|garlic|ginger|potato|carrot|pepper|capsicum|broccoli|cauliflower|eggplant|aubergine|zucchini|courgette|mushroom|herb|mint|parsley|coriander|basil|pomegranate|kiwi|pear|peach|plum|cherr)'],
  ['Meat and fish', '\\b(chicken|beef|lamb|mince|steak|fish|salmon|tuna|shrimp|prawn|turkey|sausage|meat|hammour)'],
  ['Dairy and eggs', '\\b(milk|laban|yogh?urt|labneh|cheese|butter|cream|eggs?\\b|egg white|halloumi|feta|mozzarella|ghee)'],
  ['Bakery', '\\b(bread|bun|pitta?|khubz|croissant|bagel|wrap|tortilla|cake|muffin|toast)'],
  ['Pantry', '\\b(oat|rice|pasta|noodle|flour|sugar|salt|oil|olive|honey|cereal|granola|nut|almond|bean|lentil|chickpea|sauce|ketchup|mayo|spice|jam|peanut|tahini|hummus|stock|vinegar|tin|can of|snack|crisp|chocolate|biscuit|cracker|date)'],
  ['Frozen', '\\b(frozen|ice cream|ice\\b)'],
  ['Drinks', '\\b(water|juice|coffee|tea\\b|soda|cola|sparkling)'],
  ['Household', '\\b(toilet|tissue|kitchen roll|paper towel|detergent|dish|bin bag|rubbish bag|cleaner|bleach|foil|cling|sponge|laundry|softener|bulb|batter)'],
  ['Personal care', '\\b(shampoo|conditioner|toothpaste|toothbrush|deodorant|razor|lotion|soap|body wash|sunscreen|floss|nappies|diaper|wipes)'],
];
const OTHER_AISLE = 'Other';

function aisleFor_(name) {
  const text = String(name || '').toLowerCase();
  const hit = AISLES.find(([, pattern]) => new RegExp(pattern).test(text));
  return hit ? hit[0] : OTHER_AISLE;
}

/** Lower case, letters and digits only, no plural s: "Organic Eggs" and "organic egg" match. */
function itemKey_(name) {
  return String(name || '').toLowerCase().replace(/[^a-z0-9؀-ۿ]+/g, ' ').trim().replace(/(?:es|s)\b/g, '');
}

function groceriesId_() {
  const v = getSetting_(GROCERIES_SETTING);
  const m = /\/d\/([\w-]{20,})/.exec(v) || /^([\w-]{20,})$/.exec(v);
  return m ? m[1] : '';
}

/** The Home – Groceries spreadsheet, or null while its link isn't in Settings. */
function groceries_() {
  if (cache_.groceries) return cache_.groceries;
  const id = groceriesId_();
  if (!id) return null;
  try {
    cache_.groceries = SpreadsheetApp.openById(id);
  } catch (err) {
    throw new Error("Melody can't open the Home – Groceries sheet. Check its link in the Settings tab (Groceries sheet), and that the person who deployed the app can edit it.");
  }
  return cache_.groceries;
}

function requireGroceries_() {
  const ss = groceries_();
  if (!ss) throw new Error("Shopping isn't linked to the Home – Groceries sheet yet. Paste its link into the Groceries sheet row of the Settings tab.");
  return ss;
}

/** A tab in the Groceries sheet, made (or given its missing columns) the first time it's needed. */
function shopTab_(ss, name, headers) {
  let sh = ss.getSheetByName(name);
  if (!sh) {
    sh = ss.insertSheet(name);
    sh.appendRow(headers);
    sh.setFrozenRows(1);
    sh.getRange(1, 1, 1, headers.length).setFontWeight('bold');
    return sh;
  }
  const width = Math.max(sh.getLastColumn(), 1);
  const current = sh.getRange(1, 1, 1, width).getValues()[0].map(String);
  if (!current.some(Boolean)) {
    sh.getRange(1, 1, 1, headers.length).setValues([headers]);
    return sh;
  }
  const missing = headers.filter((h) => !current.includes(h));
  if (missing.length) sh.getRange(1, current.length + 1, 1, missing.length).setValues([missing]);
  return sh;
}

function shopTable_(name, headers) {
  return tableOf_(shopTab_(requireGroceries_(), name, headers));
}

const filled_ = (r, col) => String(r[col] == null ? '' : r[col]).trim() !== '';
const qtyOf_ = (v) => { const n = parseInt(v, 10); return isNaN(n) || n < 1 ? 1 : Math.min(n, MAX_QTY); };
const inCart_ = (r) => filled_(r, 'Item') && IN_CART.includes(String(r.Status || '').trim().toLowerCase());
const numOrNull_ = (v) => { const n = Number(String(v == null ? '' : v).replace(/[^\d.]/g, '')); return v != null && String(v).trim() !== '' && !isNaN(n) ? n : null; };

function shopItems_() {
  const t = shopTable_(ITEMS, ITEM_COLUMNS);
  t.rows = t.rows.filter((r) => filled_(r, 'Item'));
  return t;
}

function toItem_(r) {
  return {
    id: Number(r.ID), name: String(r.Item).trim(), size: String(r.Size || '').trim(), brand: String(r.Brand || '').trim(),
    heart: yes_(r.Heart), aisle: String(r.Aisle || '').trim() || aisleFor_(r.Item), addedBy: String(r['Added by'] || '').trim(),
  };
}

function nextItemId_(t) {
  return t.rows.reduce((m, r) => Math.max(m, Number(r.ID) || 0), 0) + 1;
}

function appendRow_(t, obj) {
  writeRow_(t, Math.max(t.sh.getLastRow(), 1) + 1, obj);
}

function newItem_(t, data, me) {
  const name = String(data.name || '').trim().slice(0, 60);
  if (!name) throw new Error("Give it a name first. Even \"the good cheese\" works.");
  const row = {
    ID: nextItemId_(t), Item: name, Size: String(data.size || '').trim().slice(0, 40), Brand: String(data.brand || '').trim().slice(0, 40),
    Heart: data.heart ? 'Yes' : '', Aisle: aisleFor_(name), 'Added by': me.name, 'Added on': fmt_(new Date(), 'yyyy-MM-dd'),
  };
  appendRow_(t, row);
  return t.rows[t.rows.length - 1];
}

/**
 * Cart rows typed straight into the sheet have no Item ID: each is matched to the catalogue by
 * name, or added to it, so the app can show it.
 */
function linkCartRows_(items, cart) {
  const loose = cart.rows.filter((r) => inCart_(r) && !(Number(r['Item ID']) > 0));
  loose.forEach((r) => {
    const key = itemKey_(r.Item);
    let item = items.rows.find((i) => itemKey_(i.Item) === key);
    if (!item) item = newItem_(items, { name: r.Item, size: r.Size, brand: r.Brand }, { name: String(r['Added by'] || '').trim() });
    writeRow_(cart, r._row, { ...r, 'Item ID': Number(item.ID) });
  });
  return loose.length;
}

function insights_() {
  const sh = requireGroceries_().getSheetByName(INSIGHTS);
  if (!sh || sh.getLastRow() < 2) return new Map();
  const out = new Map();
  tableOf_(sh).rows.filter((r) => filled_(r, 'Item')).forEach((r) => {
    const cheapest = numOrNull_(r['Cheapest seen (AED)']);
    out.set(itemKey_(r.Item), {
      category: String(r.Category || '').trim(),
      usual: String(r['Usual store'] || '').trim(),
      price: numOrNull_(r['Typical price (AED)']),
      cheapest, cheapestAt: cheapest == null ? '' : String(r['Cheapest at'] || '').trim(),
      every: numOrNull_(r['Avg days between orders']),
      last: dateStr_(r['Last ordered']),
      name: String(r.Item).trim(),
    });
  });
  return out;
}

// Whose Claude compares the stores ("runs the baskets"): baskets.runner in the Groceries sheet's
// Settings tab, column A the key and column B a member's name (the tab may have no header row).
// Only the household's admin, the person who deployed the app, changes it; nobody else's Claude
// ever takes over on its own. While nothing is set, it's the admin's.
const RUNNER_KEY = 'baskets.runner';

/** The household's admin: the member who deployed the app (it runs as them). */
function admin_() {
  return findMember_(String(Session.getEffectiveUser().getEmail() || '').toLowerCase());
}

const isAdmin_ = (me) => Boolean(me && admin_() && admin_().email === me.email);

/** A member named by text typed into the Sheet: exact name first, then "Nas" for Naser (only if one fits). */
function runnerMember_(text) {
  const v = String(text || '').trim().toLowerCase();
  if (!v) return null;
  const exact = memberByName_(v);
  if (exact) return exact;
  const close = members_().filter((m) => m.name.toLowerCase().startsWith(v) || v.startsWith(m.name.toLowerCase()));
  return close.length === 1 ? close[0] : null;
}

function runnerRow_(sh, key = RUNNER_KEY) {
  if (!sh || sh.getLastRow() < 1) return -1;
  return sh.getRange(1, 1, sh.getLastRow(), 1).getValues().findIndex((r) => String(r[0]).trim() === key);
}

/** baskets.after: the earliest time Claude's scheduled run starts (HH:mm, default 18:00). */
function shopAfter_() {
  const sh = requireGroceries_().getSheetByName(SETTINGS);
  const i = runnerRow_(sh, 'baskets.after');
  return (i >= 0 && timeStr_(sh.getRange(i + 1, 2).getValue())) || '18:00';
}

/** Whose Claude runs the baskets: a member's name, the raw text if it names nobody we know, or the admin while unset. */
function shopRunner_() {
  const sh = requireGroceries_().getSheetByName(SETTINGS);
  const i = runnerRow_(sh);
  const raw = i >= 0 ? String(sh.getRange(i + 1, 2).getValue()).trim() : '';
  if (!raw) { const a = admin_(); return a ? a.name : ''; }
  const m = runnerMember_(raw);
  return m ? m.name : raw;
}

/** Admin only: sets whose Claude runs the baskets. */
function setRunner(name, opts) {
  fresh_();
  const me = requireMember_();
  const ss = requireGroceries_();
  if (!isAdmin_(me)) {
    const a = admin_();
    throw new Error(`Only ${a ? a.name : 'the admin'} can change whose Claude hunts for prices.`);
  }
  const who = memberByName_(name);
  if (!who) throw new Error(`${String(name || 'That').trim() || 'That'} isn't in the household, so their Claude can't do the hunting.`);
  withLock_(() => {
    const sh = ss.getSheetByName(SETTINGS) || ss.insertSheet(SETTINGS);
    const i = runnerRow_(sh);
    if (i >= 0) sh.getRange(i + 1, 2).setValue(who.name);
    else sh.appendRow([RUNNER_KEY, who.name]);
  });
  return shopReply_();
}

function daysBetween_(a, b) {
  const d = (s) => Date.UTC(Number(s.slice(0, 4)), Number(s.slice(5, 7)) - 1, Number(s.slice(8, 10)));
  return Math.round((d(b) - d(a)) / 86400000);
}

const statusOf_ = (r) => (r ? String(r.Status || '').trim().toLowerCase() : '');
const lastRequest_ = (t) => t.rows.filter((r) => filled_(r, 'ID')).pop() || null;
/** A time Claude or the app wrote, as "yyyy-MM-dd HH:mm" (the Sheet may have turned it into a date). */
const stamp_ = (v) => (v instanceof Date && !isNaN(v) ? fmt_(v, 'yyyy-MM-dd HH:mm') : String(v == null ? '' : v).trim());

/** Stops a cart change while Claude has the list (the phone may be showing an old copy). */
function assertCartOpen_() {
  const status = statusOf_(lastRequest_(shopTable_(REQUESTS, REQUEST_COLUMNS)));
  if (status === 'ready') throw new Error("Claude's basket is waiting for you. Tap Change the list to edit it.");
  if (CART_LOCKED.includes(status)) throw new Error("The list is with Claude right now. Pull it back to change it.");
}

/** Everything the Shopping tab needs to draw itself. */
function shoppingState_() {
  const ss = groceries_();
  if (!ss) return { linked: false };
  const items = shopItems_();
  const cart = shopTable_(CART, CART_COLUMNS);
  const requests = shopTable_(REQUESTS, REQUEST_COLUMNS);
  const learned = insights_();
  const today = fmt_(new Date(), 'yyyy-MM-dd');

  const list = items.rows.map((r) => {
    const item = toItem_(r);
    const l = learned.get(itemKey_(item.name)) || null;
    if (l && l.category) item.aisle = l.category;
    if (l) item.learned = { usual: l.usual, price: l.price, cheapest: l.cheapest, cheapestAt: l.cheapestAt, every: l.every, last: l.last };
    return item;
  });
  const lines = [];
  cart.rows.filter(inCart_).forEach((r) => {
    const id = Number(r['Item ID']);
    if (!(id > 0) || !list.some((i) => i.id === id)) return;
    const same = lines.find((x) => x.itemId === id);
    if (same) same.qty = Math.min(same.qty + qtyOf_(r.Qty), MAX_QTY);
    else {
      const line = { itemId: id, qty: qtyOf_(r.Qty), addedBy: String(r['Added by'] || '').trim() };
      const missed = String(r['Missed at'] || '').trim();
      if (missed) line.missedAt = missed;
      lines.push(line);
    }
  });

  // "Usually by now": bought every N days, last bought N or more days ago, and not in the cart.
  const inCart = new Set(lines.map((x) => x.itemId));
  const due = [];
  learned.forEach((l, key) => {
    if (!l.every || !l.last || daysBetween_(l.last, today) < Math.round(l.every)) return;
    const item = list.find((i) => itemKey_(i.name) === key);
    if (item && inCart.has(item.id)) return;
    due.push({ id: item ? item.id : null, name: item ? item.name : l.name });
  });

  // Things Claude has seen in our orders but nobody has added yet: the search offers them too.
  const known = [];
  learned.forEach((l, key) => { if (!list.some((i) => itemKey_(i.name) === key)) known.push(l.name); });

  const last = lastRequest_(requests);
  const status = statusOf_(last);
  const month = fmt_(new Date(), 'yyyy-MM');
  const savedMonth = requests.rows.filter((r) => statusOf_(r) === 'ordered' && stamp_(r.Finished).slice(0, 7) === month)
    .reduce((sum, r) => sum + (numOrNull_(r['Saved (AED)']) || 0), 0);
  return {
    linked: true,
    sheetUrl: ss.getUrl(),
    runner: shopRunner_(),
    runnerChoices: members_().map((m) => m.name),
    canSetRunner: isAdmin_(currentMember_()),
    admin: admin_() ? admin_().name : '',
    aisles: AISLES.map(([name, pattern]) => [name, pattern]),
    items: list,
    cart: lines,
    due: due.slice(0, 4),
    known: known.slice(0, 300),
    request: last ? {
      id: Number(last.ID), status, askedBy: String(last['Asked by'] || '').trim(),
      askedOn: stamp_(last['Asked on']), note: String(last.Note || '').trim(),
      started: stamp_(last.Started), finished: stamp_(last.Finished), saved: numOrNull_(last['Saved (AED)']),
      dropped: droppedOf_(last),
    } : null,
    locked: CART_LOCKED.includes(status),
    after: shopAfter_(),
    savedMonth: Math.round(savedMonth * 100) / 100,
    // What Claude found on the latest run, shown in the app instead of sending people to the Sheet.
    // A failed run can still have priced some stores; an ordered one shows where it went.
    baskets: ['ready', 'failed', 'ordered'].includes(status) ? basketsFor_(last.ID) : [],
  };
}

// A finished price run, as Claude wrote it (the melody-shopping-run skill keeps these columns):
//   Baskets       one row per option (a store, or a split), the winner marked Pick = Yes
//   Basket lines  one row per item per store checked
// The app only reads these tabs, and never makes them.
const BASKETS = 'Baskets';
const BASKET_LINES = 'Basket lines';

/** Rows of a tab Claude writes, or [] while it isn't there yet. */
function claudeRows_(name) {
  const sh = requireGroceries_().getSheetByName(name);
  if (!sh || sh.getLastRow() < 2) return [];
  return tableOf_(sh).rows;
}

const storeKey_ = (s) => String(s || '').trim().toLowerCase().replace(/\s+/g, ' ');

/** "Kibsons: https://a ; HOP: https://b" or a bare address: only https links, with their label. */
function cartLinks_(text, stores) {
  return String(text || '').split(/\s;\s|\n/).map((part, i) => {
    const m = /^\s*(?:([^:]{1,40}?):\s*)?(https:\/\/\S+)\s*$/.exec(part);
    if (!m) return null;
    return { store: (m[1] || stores[i] || stores[0] || '').trim(), url: m[2] };
  }).filter(Boolean);
}

/** The options Claude priced for one request, the pick first, then cheapest first. */
function basketsFor_(requestId) {
  const id = Number(requestId);
  const lines = claudeRows_(BASKET_LINES).filter((r) => Number(r['Request ID']) === id && filled_(r, 'Item'));
  const text = (v) => String(v == null ? '' : v).trim();
  const list = claudeRows_(BASKETS).filter((r) => Number(r['Request ID']) === id && (filled_(r, 'Store') || filled_(r, 'Option'))).map((r) => {
    const stores = text(r.Store || r.Option).split(/\s+\+\s+/).map((x) => x.trim()).filter(Boolean);
    const keys = stores.map(storeKey_);
    return {
      option: text(r.Option) || stores.join(' + '),
      stores,
      found: numOrNull_(r['Items found']),
      missing: text(r.Missing).split(/\s*;\s*/).filter(Boolean),
      subtotal: numOrNull_(r['Subtotal (AED)']),
      delivery: numOrNull_(r['Delivery (AED)']),
      credit: numOrNull_(r['Credit (AED)']),
      total: numOrNull_(r['Total (AED)']),
      pick: yes_(r.Pick),
      filled: text(r.Filled).toLowerCase(),
      why: text(r.Why),
      links: cartLinks_(r['Cart link'], stores),
      checkedOn: dateStr_(r['Checked on']),
      savedGiven: numOrNull_(r['Saved (AED)']),
      lines: lines.filter((l) => keys.includes(storeKey_(l.Store))).map((l) => ({
        store: text(l.Store), item: text(l.Item), qty: qtyOf_(l.Qty), product: text(l['Product matched']), pack: text(l['Pack size']),
        total: numOrNull_(l['Line total (AED)']), was: numOrNull_(l['Was (AED)']), unit: text(l['Unit price']), status: text(l.Status).toLowerCase() || 'found', note: text(l.Note),
      })),
    };
  });
  // What this basket saves: Claude's own figure if it wrote one, else credit back plus offers
  // (a line's Was (AED), the line total before the offer, over what it costs now).
  list.forEach((b) => {
    const given = b.savedGiven;
    delete b.savedGiven;
    const offers = b.lines.reduce((sum, l) => sum + (l.was != null && l.total != null && l.was > l.total ? l.was - l.total : 0), 0);
    b.offers = Math.round(offers * 100) / 100;
    b.saved = given != null ? given : Math.round(((b.credit || 0) + offers) * 100) / 100;
  });
  const cost = (b) => (b.total == null ? Infinity : b.total);
  return list.sort((a, b) => (b.pick - a.pick) || (cost(a) - cost(b)));
}

const shopReply_ = () => slimReply_({ shopping: shoppingState_() });

// ---------------------------------------------------------------- Not in this basket
// What the pick couldn't get stays on the list after "Yes, ordered" (a short line keeps what's
// still needed), tagged with the store that didn't have it, unless someone tapped Drop on it.
const GAP_STATUSES = ['not sold', 'out of stock'];
const droppedOf_ = (r) => String((r && r.Dropped) || '').split(/\s*;\s*/).filter(Boolean);

/** The things a basket doesn't fully cover: { key, name, short } (short: how many are still needed, null for all). */
function gapsOf_(b) {
  const gaps = [];
  const add = (name, short) => {
    const key = itemKey_(name);
    if (key && !gaps.some((g) => g.key === key)) gaps.push({ key, name, short });
  };
  b.lines.forEach((l) => {
    if (GAP_STATUSES.includes(l.status) || (l.status === 'unsure' && l.total == null)) add(l.item, null);
    else if (l.status === 'short') add(l.item, l.qty);
  });
  b.missing.forEach((m) => add(m, null));
  return gaps;
}

/** Drop (or Undo): a missing thing doesn't carry over to the next list. Either phone, any time the basket is ready. */
function setDropped(name, dropped, opts) {
  fresh_();
  requireMember_();
  requireGroceries_();
  const key = itemKey_(name);
  if (!key) throw new Error('Drop needs the name of a missing thing.');
  withLock_(() => {
    const t = shopTable_(REQUESTS, REQUEST_COLUMNS);
    const r = lastRequest_(t);
    if (statusOf_(r) !== 'ready') throw new Error("There's no basket waiting on that any more. Pull down to refresh.");
    const list = droppedOf_(r).filter((n) => itemKey_(n) !== key);
    if (dropped) list.push(String(name).trim());
    writeRow_(t, r._row, { ...r, Dropped: list.join('; ') });
  });
  return shopReply_();
}

function getShopping() {
  fresh_();
  requireMember_();
  if (!groceries_()) return { linked: false };
  withLock_(() => { linkCartRows_(shopItems_(), shopTable_(CART, CART_COLUMNS)); });
  return shoppingState_();
}

/** Sets an item's quantity in the cart; 0 takes it out. */
function setLine_(item, qty, me) {
  const cart = shopTable_(CART, CART_COLUMNS);
  const id = Number(item.ID);
  const rows = cart.rows.filter((r) => inCart_(r) && Number(r['Item ID']) === id);
  // Bottom up, so removing a row doesn't move the next one.
  rows.slice(1).reverse().forEach((r) => cart.sh.deleteRow(r._row));
  const n = Math.max(0, Math.min(MAX_QTY, Math.round(Number(qty) || 0)));
  if (!rows.length && n) {
    appendRow_(cart, {
      Item: item.Item, Qty: n, 'Added by': me.name, 'Added on': fmt_(new Date(), 'yyyy-MM-dd'), Status: 'Needed',
      Size: item.Size || '', Brand: item.Brand || '', 'Item ID': id,
    });
  } else if (rows.length && n) {
    writeRow_(cart, rows[0]._row, { ...rows[0], Qty: n, Item: item.Item, Size: item.Size || '', Brand: item.Brand || '' });
  } else if (rows.length) {
    cart.sh.deleteRow(rows[0]._row);
  }
}

function cartQty_(id) {
  return shopTable_(CART, CART_COLUMNS).rows.filter((r) => inCart_(r) && Number(r['Item ID']) === Number(id))
    .reduce((n, r) => n + qtyOf_(r.Qty), 0);
}

function itemRow_(t, id) {
  const r = t.rows.find((x) => Number(x.ID) === Number(id));
  if (!r) throw new Error("That item isn't in the catalogue any more. Pull down to refresh.");
  return r;
}

/**
 * Adds to the cart: ref is { id } for an item in the catalogue, or { name, size, brand } for
 * something new (an item with the same name is reused). Adds qty (default 1) to what's there.
 */
function addToCart(ref, qty, opts) {
  fresh_();
  const me = requireMember_();
  requireGroceries_();
  withLock_(() => {
    assertCartOpen_();
    const items = shopItems_();
    let item;
    if (ref && Number(ref.id) > 0) item = itemRow_(items, ref.id);
    else {
      const key = itemKey_(ref && ref.name);
      item = (key && items.rows.find((r) => itemKey_(r.Item) === key)) || newItem_(items, ref || {}, me);
    }
    setLine_(item, cartQty_(item.ID) + (Number(qty) > 0 ? Number(qty) : 1), me);
  });
  return shopReply_();
}

function setCartQty(id, qty, opts) {
  fresh_();
  const me = requireMember_();
  requireGroceries_();
  withLock_(() => {
    assertCartOpen_();
    setLine_(itemRow_(shopItems_(), id), qty, me);
  });
  return shopReply_();
}

/** Changes an item's name, size, brand or heart. Its cart line follows. */
function saveItem(data, opts) {
  fresh_();
  const me = requireMember_();
  requireGroceries_();
  withLock_(() => {
    const items = shopItems_();
    const r = itemRow_(items, data && data.id);
    const name = 'name' in data ? String(data.name || '').trim().slice(0, 60) : r.Item;
    if (!name) throw new Error("It needs a name. Even \"the good cheese\" works.");
    const next = {
      ...r, Item: name,
      Size: 'size' in data ? String(data.size || '').trim().slice(0, 40) : r.Size,
      Brand: 'brand' in data ? String(data.brand || '').trim().slice(0, 40) : r.Brand,
      Heart: 'heart' in data ? (data.heart ? 'Yes' : '') : r.Heart,
      Aisle: name === r.Item ? r.Aisle || aisleFor_(name) : aisleFor_(name),
    };
    writeRow_(items, r._row, next);
    const qty = cartQty_(r.ID);
    if (qty) setLine_(next, qty, me);
  });
  return shopReply_();
}

/** "Get prices": parks a request for a Claude to compare the stores. Never places an order. */
function requestPrices(opts) {
  fresh_();
  const me = requireMember_();
  requireGroceries_();
  withLock_(() => {
    const state = shoppingState_();
    if (!state.cart.length) throw new Error("The cart's empty. Add something first, then we'll hunt for prices.");
    if (state.request && ['waiting', 'running'].includes(state.request.status)) return; // that one reads the latest cart anyway
    const requests = shopTable_(REQUESTS, REQUEST_COLUMNS);
    const id = requests.rows.reduce((m, r) => Math.max(m, Number(r.ID) || 0), 0) + 1;
    const words = state.cart.map((line) => {
      const i = state.items.find((x) => x.id === line.itemId);
      return `${i.name}${i.size ? ` ${i.size}` : ''}${i.brand ? ` (${i.brand})` : ''} ×${line.qty}`;
    });
    appendRow_(requests, { ID: id, Status: 'waiting', 'Asked by': me.name, 'Asked on': fmt_(new Date(), 'yyyy-MM-dd HH:mm'), Items: words.join('; ') });
  });
  return shopReply_();
}

/**
 * "Pull it back": takes the list back from Claude (waiting or running), or puts a finished
 * basket aside (ready) so the list can change. Either way the cart opens again. Asking twice,
 * or from both phones, is fine.
 */
function pullBack(opts) {
  fresh_();
  const me = requireMember_();
  requireGroceries_();
  withLock_(() => {
    const t = shopTable_(REQUESTS, REQUEST_COLUMNS);
    const r = lastRequest_(t);
    if (!CART_LOCKED.includes(statusOf_(r))) return; // already back with us
    const note = [String(r.Note || '').trim(), `Pulled back by ${me.name}`].filter(Boolean).join('. ');
    writeRow_(t, r._row, { ...r, Status: 'pulled back', Finished: fmt_(new Date(), 'yyyy-MM-dd HH:mm'), Note: note });
  });
  return shopReply_();
}

/**
 * "Ordered it?" after a basket is ready. 'yes': the order went in at Claude's pick, so the cart
 * clears and the saving is counted. 'elsewhere': the cart clears, nothing is counted. Melody never
 * orders anything itself; this only records what the person did in the store.
 */
function markOrdered(answer, opts) {
  fresh_();
  const me = requireMember_();
  requireGroceries_();
  const yes = answer === 'yes';
  if (!yes && answer !== 'elsewhere') throw new Error('Ordered it? takes yes or elsewhere.');
  withLock_(() => {
    const t = shopTable_(REQUESTS, REQUEST_COLUMNS);
    const r = lastRequest_(t);
    if (statusOf_(r) !== 'ready') throw new Error("There's no basket waiting on that any more. Pull down to refresh.");
    const pick = basketsFor_(r.ID).find((b) => b.pick) || null;
    const cart = shopTable_(CART, CART_COLUMNS);
    const dropped = droppedOf_(r).map(itemKey_);
    const gaps = yes && pick ? gapsOf_(pick).filter((g) => !dropped.includes(g.key)) : [];
    const store = pick ? pick.stores[0] || pick.option : '';
    const carried = new Set();
    cart.rows.filter(inCart_).forEach((row) => {
      const gap = gaps.find((g) => g.key === itemKey_(row.Item));
      if (gap && !carried.has(gap.key)) {
        carried.add(gap.key);
        const left = gap.short == null ? qtyOf_(row.Qty) : qtyOf_(row.Qty) - gap.short;
        if (left > 0) {
          writeRow_(cart, row._row, { ...row, Qty: left, Status: 'Needed', 'Missed at': store });
          return;
        }
      }
      writeRow_(cart, row._row, { ...row, Status: yes ? 'Ordered' : 'Done' });
    });
    const where = pick ? pick.option.replace(/^split:\s*/i, '') : '';
    writeRow_(t, r._row, {
      ...r, Status: yes ? 'ordered' : 'closed',
      Finished: fmt_(new Date(), 'yyyy-MM-dd HH:mm'),
      'Saved (AED)': yes && pick ? pick.saved : '',
      Note: [String(r.Note || '').trim(), yes ? `Ordered${where ? ` at ${where}` : ''} by ${me.name}` : `${me.name} went another way`].filter(Boolean).join('. '),
    });
  });
  return shopReply_();
}

// ---------------------------------------------------------------- The app's private API

// The app (docs/index.html on GitHub Pages) posts {key, fn, args} here. The web app is deployed
// to run as the sheet's owner and to accept anonymous requests, so the personal key in each
// request is what says who is asking. Only the functions listed here can be called.
// Calls that change something take an optional last argument, { slim: true }: the reply then
// holds only what changed (see slimReply_) instead of the whole household.
const API_FUNCTIONS = {
  getState: () => getState(),
  savePreferences: (prefs, opts) => savePreferences(prefs, opts),
  capture: (text, opts) => capture(text, opts),
  discardCapture: (ids, opts) => discardCapture(ids, opts),
  editByVoice: (id, text, opts) => editByVoice(id, text, opts),
  saveTask: (data, opts) => saveTask(data, opts),
  setTaskDone: (id, done, opts) => setTaskDone(id, done, opts),
  setPrepDone: (id, index, done, opts) => setPrepDone(id, index, done, opts),
  deleteTask: (id, opts) => deleteTask(id, opts),
  getActivity: () => getActivity(),
  getShopping: () => getShopping(),
  addToCart: (ref, qty, opts) => addToCart(ref, qty, opts),
  setCartQty: (id, qty, opts) => setCartQty(id, qty, opts),
  saveItem: (data, opts) => saveItem(data, opts),
  requestPrices: (opts) => requestPrices(opts),
  pullBack: (opts) => pullBack(opts),
  markOrdered: (answer, opts) => markOrdered(answer, opts),
  setDropped: (name, dropped, opts) => setDropped(name, dropped, opts),
  setRunner: (name, opts) => setRunner(name, opts),
  addPerson: (name, email) => addPerson(name, email),
  linkFor: (name, reset) => linkFor(name, reset),
};

let actingEmail_ = '';

/** Who is asking: the owner of the key on an API request, or the signed-in Google user otherwise. */
function currentEmail_() {
  return actingEmail_ || Session.getActiveUser().getEmail();
}

function doPost(e) {
  let out;
  try {
    fresh_();
    const req = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    const email = emailForKey_(req.key);
    if (!email) {
      out = { ok: false, error: 'link', message: "This link doesn't work any more. Ask for a new one: in the app, Settings → People → Send link." };
    } else if (!Object.prototype.hasOwnProperty.call(API_FUNCTIONS, req.fn)) {
      out = { ok: false, error: 'unknown', message: 'The app asked for something the server does not know. Update Code.gs.' };
    } else {
      actingEmail_ = email;
      out = { ok: true, result: API_FUNCTIONS[req.fn](...(Array.isArray(req.args) ? req.args : [])) };
    }
  } catch (err) {
    out = { ok: false, error: 'failed', message: err.message };
  } finally {
    actingEmail_ = '';
  }
  return ContentService.createTextOutput(JSON.stringify(out)).setMimeType(ContentService.MimeType.JSON);
}

function doGet() {
  return HtmlService.createHtmlOutput('<p style="font:16px sans-serif;padding:24px">The Household server is running. '
    + 'Open the app with your personal link instead. If you don\'t have one, ask the person who set it up.</p>').setTitle('Household');
}

// Personal keys live in Script Properties, which only people who can edit the script can see.
function memberKeys_() {
  return JSON.parse(PropertiesService.getScriptProperties().getProperty('memberKeys') || '{}');
}

function emailForKey_(key) {
  if (!key || String(key).length < 24) return '';
  const keys = memberKeys_();
  const email = Object.keys(keys).find((e) => keys[e] === String(key));
  if (!email) return '';
  checkMembersCache_();
  return findMember_(email) ? email : '';
}

/**
 * Compares the remembered Members list with the tab's Email column (one small read), and
 * forgets it if they differ. Deleting someone's row fires no edit trigger, so this is what
 * switches their link off straight away and keeps remembered row numbers right.
 */
function checkMembersCache_() {
  const sh = sheet_(MEMBERS);
  const emails = sh.getLastRow() < 2 ? [] : sh.getRange(2, 2, sh.getLastRow() - 1, 1).getValues().map((r) => String(r[0]).trim().toLowerCase());
  const known = members_();
  if (known.length !== emails.filter(Boolean).length || known.some((m) => emails[m.row - 2] !== m.email)) forgetShared_('members');
}

function keyFor_(email, reset) {
  const keys = memberKeys_();
  if (!keys[email] || reset) {
    keys[email] = (Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, '');
    PropertiesService.getScriptProperties().setProperty('memberKeys', JSON.stringify(keys));
  }
  return keys[email];
}

function serverAddress_() {
  const saved = getSetting_('Server address');
  if (/^https:\/\/script\.google\.com\/.+\/exec$/.test(saved)) return saved;
  let url = '';
  try { url = ScriptApp.getService().getUrl() || ''; } catch (err) { /* not deployed */ }
  if (/\/exec$/.test(url)) return url;
  throw new Error('Deploy the web app first (Deploy → New deployment), then paste its link, which ends in /exec, into the Server address row of the Settings tab.');
}

/** The link that opens the app as this person. Anyone holding it can use the app as them. */
function personalLink_(email, reset) {
  const app = getSetting_('App address') || 'https://nasermutawi.github.io/hometest/';
  return `${app}#s=${encodeURIComponent(serverAddress_())}&k=${keyFor_(email, reset)}`;
}

/** Run this in the script editor (after deploying) to get your own link. */
function myLink() {
  fresh_();
  const me = findMember_(Session.getEffectiveUser().getEmail());
  if (!me) throw new Error('Run setup first.');
  const link = personalLink_(me.email, false);
  console.log(`Your personal link. Open it on your phone, and keep it to yourself: it works like a password.\n\n${link}`);
  // Also emailed to you, because copying from the log is fiddly on a phone.
  const household = getSetting_('Household name') || 'Household';
  MailApp.sendEmail({
    to: me.email,
    subject: `${household}: your personal app link`,
    body: `Tap this link on your phone to open the app as ${me.name}:\n\n${link}\n\nThen add it to your home screen. Keep it to yourself: it works like a password.`,
    htmlBody: `<p style="font:15px/1.5 sans-serif">Tap this button on your phone to open the app as ${me.name}:</p>`
      + `<p><a href="${link}" style="display:inline-block;padding:12px 20px;border-radius:12px;background:#24614F;color:#fff;font:600 16px sans-serif;text-decoration:none">Open ${household}</a></p>`
      + '<p style="font:14px/1.5 sans-serif;color:#5F6B65">Then add it to your home screen. Keep this email to yourself: the link works like a password.</p>',
    name: household,
  });
  console.log(`Also emailed to ${me.email}.`);
  return link;
}

/** Adds someone to the household and returns their personal link to send them. */
function addPerson(name, email) {
  fresh_();
  const me = requireMember_();
  const clean = String(name || '').trim().slice(0, 40);
  const mail = String(email || '').trim().toLowerCase();
  if (!clean) throw new Error('Enter their first name.');
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(mail)) throw new Error('Enter their email address. Reminders are sent there.');
  const link = withLock_(() => {
    if (findMember_(mail)) throw new Error(`${mail} is already in the household. Use Send link next to their name.`);
    if (memberByName_(clean) || clean.toLowerCase() === OWNER_SHARED.toLowerCase()) throw new Error(`Someone called ${clean} is already in the household. Add an initial, e.g. "${clean} B".`);
    sheet_(MEMBERS).appendRow([clean, mail, 'Yes', 'Yes', 'No', 'Yes']);
    forgetShared_('members');
    refreshOwnerChoices_();
    log_(clean, 'joined', null, `Added by ${me.name}`);
    return personalLink_(mail, true);
  });
  return { state: state_(), link };
}

/** A member's link; reset = make a new one, so the old one stops working. */
function linkFor(name, reset) {
  fresh_();
  requireMember_();
  const m = memberByName_(name);
  if (!m) throw new Error(`"${name}" isn't in the Members tab.`);
  return withLock_(() => personalLink_(m.email, Boolean(reset)));
}

// ---------------------------------------------------------------- What the app shows

/** Everything the app needs to draw itself. */
function getState() {
  fresh_();
  return state_();
}

/** getState without starting afresh: used at the end of a change, reusing what it already read. */
function state_() {
  const email = currentEmail_();
  if (!email) {
    return { error: 'signin', message: 'Open the app with your personal link.' };
  }
  const sheetUrl = ss_().getUrl();
  const me = findMember_(email);
  const members = members_();
  return {
    me: me ? { name: me.name, email: me.email, prefs: prefsOf_(me) } : null,
    email,
    household: { name: getSetting_('Household name') || 'Our household', timezone: tz_(), sheetUrl, appUrl: getSetting_('App address') },
    members: members.map((m) => ({ name: m.name, email: m.email })),
    tasks: me ? tasks_().map(clientTask_) : [],
    categories: CATEGORIES,
    repeats: Object.keys(REPEATS),
    defaultReminders: parseReminders_(getSetting_('Default reminders')),
    assistant: claudeKey_() ? 'claude' : 'rules',
    quickTimes: quickTimes_(),
    now: nowText_(),
  };
}

const nowText_ = () => fmt_(new Date(), "yyyy-MM-dd'T'HH:mm");
const slim_ = (opts) => Boolean(opts && opts.slim);

/**
 * The short reply to a change, for an app that asked for { slim: true }: any of task, next
 * (a repeat's next occurrence), tasks, deletedId, deletedIds and prefs, plus the time now.
 * Older apps get the whole household from state_() instead.
 */
function slimReply_(changes) {
  return { slim: true, ...changes, now: nowText_() };
}

function quickTimes_() {
  const times = String(getSetting_('Quick times') || '09:00, 13:00, 19:00').split(/[,;\s]+/).map(timeStr_).filter(Boolean);
  return times.length ? [...new Set(times)].slice(0, 4) : ['09:00', '13:00', '19:00'];
}

function clientTask_(t) {
  const due = dueAt_(t);
  return {
    id: t.id, done: t.done, title: t.title, dueDate: t.dueDate, time: t.time, dueAt: due ? due.toISOString() : '',
    when: when_(t), owner: t.owner, repeats: t.repeats, notes: t.notes, category: t.category, reminders: t.reminders,
    prep: t.prep.map((s) => {
      const at = prepDueAt_(t, s);
      return { ...s, dueAt: at ? at.toISOString() : '', when: at ? fmt_(at, 'EEE d MMM, HH:mm') : '' };
    }),
    completed: iso_(t.completed), createdBy: t.createdBy,
  };
}

function prefsOf_(m) {
  return { emailReminders: m.emailReminders, emailUpdates: m.emailUpdates, morningSummary: m.morningSummary, calendarInvites: m.calendarInvites };
}

/** Adds the signed-in person to the Members tab. */
function joinHousehold(name) {
  fresh_();
  const email = currentEmail_();
  const clean = String(name || '').trim().slice(0, 40);
  if (!clean) throw new Error('Enter your first name.');
  return withLock_(() => {
    if (findMember_(email)) return state_();
    if (memberByName_(clean)) throw new Error(`Someone called ${clean} is already in the household. Add an initial, e.g. "${clean} B".`);
    sheet_(MEMBERS).appendRow([clean, email, 'Yes', 'Yes', 'No', 'Yes']);
    forgetShared_('members');
    refreshOwnerChoices_();
    log_(clean, 'joined', null, '');
    return state_();
  });
}

function savePreferences(prefs, opts) {
  fresh_();
  forgetShared_('members'); // write to the row the person is on now, not a remembered one
  const me = requireMember_();
  const yn = (v) => (v ? 'Yes' : 'No');
  sheet_(MEMBERS).getRange(me.row, 3, 1, 4).setValues([[yn(prefs.emailReminders), yn(prefs.emailUpdates), yn(prefs.morningSummary), yn(prefs.calendarInvites)]]);
  forgetShared_('members');
  if (slim_(opts)) return slimReply_({ prefs: prefsOf_(currentMember_()) });
  return state_();
}

/** Turns a sentence into a draft task (nothing is saved). */
function parseText(text) {
  fresh_();
  const me = requireMember_();
  return draftFromRules_(String(text || ''), me.name);
}

// ---------------------------------------------------------------- Speaking (or typing) tasks in

const MAX_CAPTURED = 12;

/**
 * Saves everything said in one recording, as one or more tasks, straight away: nothing is
 * lost if the phone is put away. The app then offers Review, and Undo (discardCapture).
 */
function capture(text, opts) {
  fresh_();
  const me = requireMember_();
  const message = String(text || '').trim().slice(0, 3000);
  if (!message) throw new Error('Nothing to save yet. Say or type what needs doing.');
  let drafts = null;
  let forCart = [];
  let notice = '';
  let closed = null; // why the cart can't take things: '' when it can, looked up once
  if (claudeKey_()) {
    try {
      ({ drafts, shopping: forCart } = askClaudeCapture_(message, me.name));
    } catch (err) {
      console.error('Claude capture failed:', err);
      notice = 'Claude was unavailable, so the simple rules read this one.';
      drafts = null;
      forCart = [];
    }
  }
  if (!drafts) {
    // The rules only look for shopping once Shopping is linked (before that, it all stays a to-do).
    closed = groceriesId_() ? cartClosed_() : 'unlinked';
    const split = closed !== 'unlinked' ? cartFromRules_(message, knownThings_()) : { rest: message, items: [] };
    forCart = split.items;
    drafts = split.rest ? draftsFromRules_(split.rest, me.name) : [];
  }
  if (forCart.length) {
    if (closed === null) closed = cartClosed_();
    if (closed) {
      // Nothing said is lost: with no cart to take it, it's a to-do.
      drafts.push(shortenDraft_({ ...draftFromRules_(`Buy ${forCart.join(', ')}`, me.name), category: 'shopping' }));
      if (closed === 'ready') notice = "Claude's basket is waiting for you, so the shopping went on the to-dos instead.";
      else if (closed !== 'unlinked') notice = 'The list is with Claude right now, so the shopping went on the to-dos instead.';
      forCart = [];
    }
  }
  if (!drafts.length && !forCart.length) drafts = draftsFromRules_(message, me.name);
  const saved = withLock_(() => drafts.slice(0, MAX_CAPTURED)
    .map((d) => createTask_({ ...d, repeats: d.dueDate ? d.repeats : 'Never' }, me.name)));
  const captured = saved.map((t) => t.id);
  // The phone turns forCart into cart lines with the same splitter as the Shopping mic.
  const cart = forCart.length ? { forCart, shopping: shoppingState_() } : {};
  if (slim_(opts)) return slimReply_({ tasks: saved.map(clientTask_), captured, notice, ...cart });
  const state = state_();
  state.captured = captured;
  state.notice = notice;
  if (forCart.length) { state.forCart = forCart; state.shopping = cart.shopping; }
  return state;
}

/** Undo for capture: removes those tasks. If the other person hasn't been emailed yet, it's as if they never existed. */
function discardCapture(ids, opts) {
  fresh_();
  const me = requireMember_();
  const wanted = new Set((ids || []).map(Number));
  withLock_(() => {
    const activity = table_(ACTIVITY);
    const unsent = activity.rows.filter((a) => a.What === 'added' && !a.Emailed && wanted.has(Number(a['Task ID'])));
    const silent = new Set(unsent.map((a) => Number(a['Task ID'])));
    unsent.sort((a, b) => b._row - a._row).forEach((a) => activity.sh.deleteRow(a._row));
    tasks_().filter((t) => wanted.has(t.id)).sort((a, b) => b.row - a.row).forEach((t) => {
      if (silent.has(t.id)) deleteTaskRow_(t.row);
      else deleteTask_(t.id, me.name);
    });
  });
  if (slim_(opts)) return slimReply_({ deletedIds: [...wanted] });
  return state_();
}

// ---------------------------------------------------------------- Shopping said into the To-dos mic

// "Cook the ragu tonight, and we need milk": the task is saved and "milk" goes to the cart (the
// phone splits it into cart lines, as the Shopping mic does, and Review shows both). That needs the
// Groceries sheet linked and the cart open; otherwise it stays a to-do ("Buy milk"), so nothing
// said is lost. Claude decides when there's a key; these rules are the fallback.

// Strong: always shopping. Weak ("we need", "get"): only for things that look like groceries.
const CART_STRONG = [
  /^(?:we(?:'re| are)?|i(?:'m| am)) (?:out of|running (?:low on|out of)|low on|almost out of|nearly out of)\s+(.+)$/i,
  /^(?:we|i)(?:'ve| have)? (?:run|ran) out of\s+(.+)$/i,
  /^(?:(?:i|we) (?:need|have|want) to |(?:can|could) (?:you|someone|we) |let's |please )?(?:buy|order|grab|stock up on)\s+(.+)$/i,
];
const CART_WEAK = [
  /^(?:we|i)(?:'ll| will)? need\s+(?!to\b)(.+)$/i,
  /^(?:(?:i|we) (?:need|have|want) to |(?:can|could) (?:you|someone|we) |let's |please )?(?:get|pick up)\s+(.+)$/i,
];
const CART_TAIL = /\s+(?:to|on|onto|in|into) (?:the |our )?(?:cart|list|shopping(?: list)?|basket)\s*$/i;
const CART_FILLER = /^(?:(?:and|also|plus|oh|so|then|um+|uh+|okay|ok|remember|don't forget|dont forget|i think|looks like)\b[\s,]*)+/i;
// Plans and errands, not things for the cart.
const NOT_FOR_CART = /\b(?:present|gift|tickets?|flights?|groceries|shopping|appointment|plumber|electrician|cleaner for|company|service|repair)\b/i;
// When it's needed by: "we need oats tomorrow" is still oats for the cart (if it looks like groceries).
const CART_WHEN = /\s*\b(?:(?:for|by|on|before)\s+)?(?:(?:this|next)\s+)?(?:(?:mon|tues|wednes|thurs|fri|satur|sun)day|today|tonight|tomorrow|weekend|week|morning|afternoon|evening|\d{1,2}(?::\d{2})?\s*(?:am|pm))\b/gi;
// "...and schedule the maintenance company": a new task starts after "and" + a task verb.
const TASK_AFTER_AND = '(?:call|ring|phone|book|pay|send|email|text|collect|drop off|renew|cancel|post|wash|feed|walk|mow|tidy|clean|sort out|write|change|replace|arrange|schedule|return|fix|cook|make|remind|check|organi[sz]e|plan|take)';
const CART_AMOUNT = /^(?:(?:a|an|one|two|three|four|five|six|seven|eight|nine|ten|twelve|a couple of|a few|some|more|\d+(?:\.\d+)?)\s+)?(?:(?:packs?|packets?|bottles?|boxe?s?|bags?|cartons?|loa(?:f|ves)|tins?|cans?|jars?|bunche?s?|tubs?|trays?|rolls?|dozens?|kilos?|kg|grams?|g|litres?|liters?|l|ml)\s+(?:of\s+)?)?/i;

/** The words of one thing to buy, without "two packs of" in front: what matching looks at. */
const cartCore_ = (part) => String(part).trim().replace(CART_AMOUNT, '').replace(/^(?:of|the)\s+/i, '').trim();

/**
 * Whether every part of "milk, eggs and two loaves of bread" is a thing we know (catalogue or past
 * orders) or, when looser is set, looks like groceries (it has an aisle).
 */
function groceryList_(text, known, looser) {
  const isThing = (part) => {
    const core = cartCore_(part);
    if (!core || core.split(/\s+/).length > 4) return false;
    if (known.has(itemKey_(core))) return true;
    if (!looser) return false;
    // "Water the plants" and "wash the dishes" are chores, not groceries.
    if (/\b(?:the|my|our|his|her|their)\b/i.test(core) || new RegExp(`^(?:${ERRAND_VERBS})\\b`, 'i').test(core)) return false;
    return aisleFor_(core) !== OTHER_AISLE;
  };
  const whole = String(text).trim();
  if (isThing(whole)) return true;
  const parts = whole.split(/\s*,\s*|\s+(?:and|&)\s+/).filter(Boolean);
  return parts.length > 0 && parts.every(isThing);
}

/** One clause as a thing (or things) to buy, or null when it's a task. */
function cartClause_(clause, known) {
  let c = String(clause).replace(/[’]/g, "'").trim().replace(/[.!?]+$/, '').replace(CART_FILLER, '').trim();
  if (!c) return null;
  const tail = CART_TAIL.test(c);
  if (tail) c = c.replace(CART_TAIL, '').replace(/^(?:please )?(?:add|put|pop|stick)\s+/i, '').trim();
  let what = null;
  let strong = tail;
  CART_STRONG.some((re) => { const m = re.exec(c); if (m) { what = m[1]; strong = true; } return m; });
  if (!what) CART_WEAK.some((re) => { const m = re.exec(c); if (m) what = m[1]; return m; });
  if (!what && tail) what = c;
  if (!what) return null;
  what = what.replace(/^(?:some (?:more )?|more |a few more )/i, '').trim();
  if (!what || NOT_FOR_CART.test(what) || /^to\b/i.test(what)) return null;
  const bare = what.replace(CART_WHEN, '').trim();
  if (!bare) return null;
  // With a day said, only clear groceries count ("buy a new sofa on Friday" is a plan).
  if ((bare !== what || !strong) && !groceryList_(bare, known, true)) return null;
  return bare;
}

/**
 * Takes what's for the cart out of a recording. Returns { rest, items }: rest is what's left for
 * the task rules (untouched where nothing was taken), items the things to buy as said.
 * A goal with its errands ("I need to cook, so I need to buy...") is left whole: those are steps.
 */
function cartFromRules_(text, known) {
  const items = [];
  const rest = [];
  String(text).split(/\n+|(?<=[.!?;])\s+/).forEach((sentence) => {
    const s = sentence.trim();
    if (!s) return;
    if (goalWithSteps_(s)) { rest.push(s); return; }
    // "milk, eggs and bread" on its own: everything said is a thing we buy.
    const bare = s.replace(/[.!?;]+$/, '').replace(CART_FILLER, '');
    if (groceryList_(bare, known, false) || (bare.split(/\s+/).length <= 8 && !/\b(?:i|we|you|let's)\b/i.test(bare) && groceryList_(bare, known, true))) {
      items.push(bare);
      return;
    }
    const pieces = s.split(new RegExp(`\\s*[,;]\\s*|\\s+(?:and|but|also|plus)\\s+(?=(?:also |then |oh )?(?:i|we|you|let's|can|could|please|remember|don't|dont|${TASK_AFTER_AND})\\b)|\\s+(?:also|plus|and then|oh and)\\s+`, 'i'))
      .map((p) => p.trim()).filter(Boolean);
    const kept = [];
    let buying = false;
    let took = false;
    let gap = false;
    pieces.forEach((p) => {
      const what = cartClause_(p, known);
      // "we need milk, eggs and two packs of oats": the list carries on after a comma.
      const more = !what && buying && groceryList_(p.replace(/[.!?]+$/, '').replace(/^(?:and|also|plus)\s+/i, ''), known, true);
      if (what || more) {
        items.push(what || p.replace(/[.!?]+$/, '').replace(/^(?:and|also|plus)\s+/i, ''));
        buying = true;
        took = true;
      } else {
        // Pieces either side of the shopping were said separately: keep them apart.
        const piece = p.replace(/[.!?;]+$/, '');
        if (gap && kept.length) kept.push(`. ${piece.replace(/^(?:and|also|plus|then)\s+/i, '')}`);
        else kept.push(kept.length ? `, ${piece}` : piece.replace(/^(?:and|also|plus|then)\s+/i, ''));
        buying = false;
        gap = false;
        return;
      }
      gap = true;
    });
    if (!took) rest.push(s);
    else if (kept.length) rest.push(`${kept.join('')}.`);
  });
  return { rest: rest.join(' ').trim(), items };
}

/** Names we already buy (catalogue, then past orders), as matching keys. Empty while Shopping isn't linked. */
function knownThings_() {
  try {
    if (!groceries_()) return new Set();
    const keys = new Set(shopItems_().rows.filter((r) => filled_(r, 'Item')).map((r) => itemKey_(r.Item)));
    insights_().forEach((l, key) => keys.add(key));
    return keys;
  } catch (err) {
    return new Set();
  }
}

/** Why the cart can't take spoken things right now ('' when it can). */
function cartClosed_() {
  try {
    if (!groceries_()) return 'unlinked';
    const status = statusOf_(lastRequest_(shopTable_(REQUESTS, REQUEST_COLUMNS)));
    return CART_LOCKED.includes(status) ? status : '';
  } catch (err) {
    return 'unlinked';
  }
}

// Verbs that usually start a new errand after "and": "pick up the dry cleaning and buy a present".
const ERRAND_VERBS = 'buy|pick up|get|call|ring|phone|book|pay|order|send|email|text|collect|drop off|renew|cancel|post|wash|water|feed|walk|mow|tidy|clean|sort out|write|change|replace|arrange|schedule|return|fix';

/**
 * Splits one recording into separate tasks. Without Claude this relies on sentence breaks and
 * words like "also" or "and buy"; a follow-on sentence about the same thing ("we need to clear
 * it first", "Sara to handle it") stays with the task before it. Returns groups of
 * [lead, ...more]: errands joined by "and" share the lead's day and owner unless they say their own.
 * A goal followed by the errands it needs ("I need to cook a ragu, so I need to go to the shop
 * and then...") is one group with steps: { goal, steps }.
 */
function splitCapture_(text) {
  const pieces = String(text).replace(/\s*\u2026+/g, '.').split(/\n+|(?<=[.!?;])\s+|\s*,?\s*\b(?:and )?(?:also|plus|another thing is)\b\s*,?\s*/i);
  const units = [];
  pieces.forEach((piece) => {
    const p = (piece || '').trim();
    const goal = goalWithSteps_(p);
    const so = !goal && GOAL_SO.exec(p);
    if (goal) units.push(goal);
    // "The car is making a noise, so I need to book the garage": the task is what comes after "so".
    else if (so && !/\band then\b/i.test(so[2])) units.push(`${so[2].replace(/[.!?]+$/, '')} because ${/^i\b/i.test(so[1]) ? so[1] : so[1].charAt(0).toLowerCase() + so[1].slice(1)}`);
    else p.split(/\s*,?\s*\band then\b\s*,?\s*/i).forEach((x) => units.push(x));
  });
  const groups = [];
  units.forEach((u) => {
    if (typeof u !== 'string') { groups.push(u); return; }
    const p = u.trim();
    if (p.replace(/[^a-z0-9]/gi, '').length <= 1) return;
    const followOn = EXPLICIT_PREP.test(p) || /^(before|make sure|remember|don't forget|dont forget|first|then)\b/i.test(p)
      || /\b(it|them|that|this|they)\b[.!?]?$/i.test(p) || /^(it|that|this|they|he|she)\b/i.test(p);
    const last = groups[groups.length - 1];
    if (last && Array.isArray(last) && followOn) {
      last[last.length - 1] += `. ${p}`;
      return;
    }
    groups.push(p.split(new RegExp(`\\s*,?\\s+and (?=(?:${ERRAND_VERBS})\\b)`, 'i')).map((x) => x.trim()).filter(Boolean));
  });
  return groups.length ? groups : [[String(text)]];
}

// "<goal>, so I need to <step>, <step> and then <step>". Only when the goal is itself something
// to do ("I need to cook...", "let's paint..."), so "the car is making a noise, so I need to book
// the garage" stays an ordinary task.
const GOAL_SO = /^(.+?)[,;]?\s+(?:so|which means|that means|meaning|for (?:that|which))\s+(?:that\s+)?(?:i|we|you)(?:'ll| will)?\s+(?:need|have|got|'ve got|must|should)\s+to\s+(.+)$/i;
const GOAL_IS_A_TASK = /\b(?:need|needs|have|has|want|wants|going|got) to\b|^\s*(?:i'll|we'll|let's|i will|we will)\b/i;

function goalWithSteps_(sentence) {
  const m = GOAL_SO.exec(String(sentence || '').replace(/’/g, "'"));
  if (!m || !GOAL_IS_A_TASK.test(m[1])) return null;
  const goalVerb = firstWord_(cleanTitle(m[1], []));
  const steps = m[2].split(new RegExp(`\\s*,\\s*(?:and\\s+)?(?:then\\s+)?|\\s+and then\\s+|\\s+then\\s+|\\s+and (?=(?:${ERRAND_VERBS}|go)\\b)`, 'i'))
    .map((x) => x.trim().replace(/^(?:(?:i|we|you)(?:'ll| will)?\s+)?(?:(?:need|have|got) to\s+|to\s+)?/i, '').replace(/[.!?]+$/, ''))
    .filter((x) => x.replace(/[^a-z]/gi, '').length > 2)
    // "...and then cook the meal": the goal itself, not a step.
    .filter((x) => firstWord_(x) !== goalVerb)
    // "go to the grocery store, get the groceries": one step, "Get the groceries at the grocery store".
    .reduce((out, x) => {
      const prev = out[out.length - 1];
      const place = prev && /^go (?:to|into) (.+)$/i.exec(prev);
      if (place && !/\b(?:at|from|in) /i.test(x)) out[out.length - 1] = `${x} at ${place[1]}`;
      else out.push(x);
      return out;
    }, []);
  if (!steps.length) return null;
  return { goal: m[1], steps, said: sentence };
}

const firstWord_ = (s) => (String(s).trim().toLowerCase().match(/[a-z']+/) || [''])[0];

// Titles stay short; whatever doesn't fit goes in the note.
const TITLE_WORDS = 7;
const TITLE_CHARS = 48;
const TITLE_BREAK = /\s+(?:from|at|in|on|near|next to|for|with|because|so|which|that|who|when|while|after|before|to get|to pick|and)\s+/gi;

/** A short title from a long one: [title, rest] (rest is '' when it already fits). */
function shortTitle_(title) {
  const t = String(title || '').trim();
  if (t.split(/\s+/).length <= TITLE_WORDS && t.length <= TITLE_CHARS) return [t, ''];
  let cut = 0;
  let m;
  TITLE_BREAK.lastIndex = 0;
  while ((m = TITLE_BREAK.exec(t))) {
    const head = t.slice(0, m.index);
    const words = head.split(/\s+/).length;
    if (words >= 2 && words <= TITLE_WORDS && head.length <= TITLE_CHARS) cut = m.index;
    if (words > TITLE_WORDS) break;
  }
  if (!cut) {
    const words = t.split(/\s+/);
    let head = words.slice(0, 6).join(' ');
    while (head.length > TITLE_CHARS && head.includes(' ')) head = head.slice(0, head.lastIndexOf(' '));
    cut = head.length;
  }
  return [t.slice(0, cut).replace(/[\s,;:]+$/, ''), t.slice(cut).trim()];
}

function shortenDraft_(d) {
  const [title, rest] = shortTitle_(d.title);
  if (!rest) return d;
  return { ...d, title, notes: [d.notes, `${d.title}.`].filter(Boolean).join('\n') };
}

function draftsFromRules_(text, speaker) {
  const drafts = [];
  splitCapture_(text).forEach((group) => {
    if (!Array.isArray(group)) { drafts.push(goalDraft_(group, speaker)); return; }
    const lead = shortenDraft_(draftFromRules_(group[0], speaker));
    drafts.push(lead);
    group.slice(1).forEach((part) => {
      const d = shortenDraft_(draftFromRules_(part, speaker));
      if (!d.dueDate) { d.dueDate = lead.dueDate; d.time = d.time || lead.time; }
      if (!d.owner) d.owner = lead.owner;
      drafts.push(d);
    });
  });
  return drafts;
}

/** One task for the goal, with the errands said for it as same-day steps (and nothing invented). */
function goalDraft_({ goal, steps, said }, speaker) {
  const d = shortenDraft_(draftFromRules_(goal, speaker));
  const whole = draftFromRules_(said, speaker);
  if (!d.dueDate) { d.dueDate = whole.dueDate; d.time = d.time || whole.time; }
  if (!d.owner) d.owner = whole.owner;
  const details = [];
  d.prep = steps.map((s) => {
    const title = s.charAt(0).toUpperCase() + s.slice(1);
    const [short, rest] = shortTitle_(title);
    if (rest) details.push(`${short}: ${rest}`);
    return { title: short, daysBefore: 0 };
  }).slice(0, 6);
  if (details.length) d.notes = [d.notes, ...details].filter(Boolean).join('\n');
  return d;
}

/**
 * Who a spoken task belongs to: a name wins; "you" means the other person (two-person
 * household); "I"/"me" means whoever is speaking; "we"/"us" means Shared; otherwise nobody yet.
 */
function speechOwner_(text, speaker) {
  const members = members_();
  const lower = ` ${String(text || '').toLowerCase().replace(/\u2019/g, "'")} `;
  const named = members
    .map((m) => ({ name: m.name, idx: lower.search(new RegExp(`\\b${escapeRe(m.name.toLowerCase())}\\b`)) }))
    .filter((m) => m.idx >= 0)
    .sort((a, b) => a.idx - b.idx);
  if (named.length) return named[0].name;
  const others = members.filter((m) => m.name !== speaker);
  if (others.length === 1 && /\b(can|could|would|will) you\b|\byou (need|have|should|must|can|could|to)\b|\bfor you\b|\byou'll\b|\byour job\b/.test(lower)) {
    return others[0].name;
  }
  if (/\b(i|i'll|i'm|i've|i'd|me|myself)\b/.test(lower)) return speaker;
  if (/\b(we|we'll|we're|we've|us|let's|together|both of us)\b/.test(lower)) return OWNER_SHARED;
  return '';
}

// ---------------------------------------------------------------- Changing one task by voice

/** Applies a spoken change ("make it Tuesday at 4", "give it to Sara") to one task. */
function editByVoice(id, text, opts) {
  fresh_();
  const me = requireMember_();
  const message = String(text || '').trim().slice(0, 1000);
  if (!message) throw new Error("Didn't catch anything. Try again.");
  const before = taskById_(id);
  let change = null;
  let notice = '';
  if (claudeKey_()) {
    try {
      change = askClaudeEdit_(message, before, me.name);
    } catch (err) {
      console.error('Claude edit failed:', err);
      notice = ' (Claude was unavailable, so the simple rules read this one.)';
    }
  }
  if (!change) change = editFromRules_(message, before, me.name);
  const changed = withLock_(() => applyEdit_(before, change, me.name));
  const after = taskById_(before.id);
  const edit = {
    id: before.id,
    changed,
    before: clientTask_(before),
    summary: (changed.length ? `Changed ${listWords_(changed.map((c) => EDIT_WORDS[c]))}.` : "Didn't catch a change. Try \"move it to Friday at 9\" or \"give it to Sara\".") + notice,
  };
  if (slim_(opts)) return slimReply_({ task: clientTask_(after), next: nextOf_(after), edit });
  const state = state_();
  state.edit = edit;
  return state;
}

const EDIT_WORDS = { date: 'the date', time: 'the time', owner: 'who', repeats: 'how often', title: 'the name', notes: 'the notes', prep: 'the steps', done: 'done' };

function listWords_(words) {
  return words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`;
}

/** The simple rules' reading of an edit. Only what's clearly said changes. */
function editFromRules_(text, task, speaker) {
  let rest = ` ${text.replace(/\u2019/g, "'")} `;
  const change = { addPrep: [] };
  const take = (re, fn) => {
    const m = re.exec(rest);
    if (m) { fn(m); rest = rest.slice(0, m.index) + ' ' + rest.slice(m.index + m[0].length); }
  };
  take(/\b(?:and )?(?:remind (?:me|us) to|add a (?:prep )?step(?: to)?|step:)\s+(.+?)(?:\s+(the day before|the night before|(\d+|two|three|a) days? before))?\s*[.!]?\s*$/i, (m) => {
    const n = m[2] ? (m[3] ? ({ a: 1, two: 2, three: 3 }[m[3].toLowerCase()] || Number(m[3])) : 1) : 0;
    change.addPrep.push({ title: sentenceCase(m[1]), daysBefore: n });
  });
  take(/\b(?:rename (?:it )?to|call it)\s+(.+?)\s*[.!]?\s*$/i, (m) => { change.title = sentenceCase(m[1]); });
  take(/\b(?:add a note|note(?: that)?|notes?:)\s*[:,-]?\s*(.+?)\s*$/i, (m) => { change.addNote = m[1].trim(); });

  const lower = rest.toLowerCase();
  if (/\b(not done|reopen|undo done)\b/.test(lower)) change.done = false;
  else if (/^\s*(done|finished|completed)\b|\bmark (it |this )?(as )?(done|complete|finished)\b|\b(it's|its|it is|that's|all) (done|finished|sorted)\b/.test(lower)) change.done = true;
  if (/\b(no date|remove the date|clear the date)\b/.test(lower)) change.dueDate = '';
  else {
    const date = findDate(rest, parseNow(fmt_(new Date(), "yyyy-MM-dd'T'HH:mm")));
    if (date) change.dueDate = date;
  }
  if (/\b(any ?time|no time|remove the time)\b/.test(lower)) change.time = '';
  else {
    const time = spokenTime_(rest);
    if (time) change.time = time;
  }
  const names = members_().filter((m) => new RegExp(`\\b${escapeRe(m.name.toLowerCase())}\\b`).test(lower));
  if (/\b(unassign|nobody|no one|anyone)\b/.test(lower)) change.owner = '';
  else if (names.length) change.owner = names[0].name;
  else if (/\b(shared|both of us|us both|together|we'll|we will)\b/.test(lower)) change.owner = OWNER_SHARED;
  else if (/\b(mine|i'll (?:do|take|handle)|to me|me instead|i will (?:do|take))\b/.test(lower)) change.owner = speaker;
  if (/\b(don't repeat|do not repeat|no repeat|stop repeating|just once|one[- ]off)\b/.test(lower)) change.repeats = 'Never';
  else {
    const r = findRecurrence(rest);
    const key = r && Object.keys(REPEATS).find((k) => REPEATS[k] && REPEATS[k].unit === r.unit && REPEATS[k].interval === r.interval);
    if (key) change.repeats = key;
  }
  return change;
}

/** Times as people say them: "at 4" means 16:00 (1 to 7 are afternoon), "at 10" means 10:00. */
function spokenTime_(text) {
  const t = findTime(text);
  if (t) return t;
  const m = /\b(?:at|for|around) (\d{1,2})(?:[.:](\d{2}))?\b(?!\s*(?:days?|weeks?|months?|minutes?|hours?))/i.exec(text);
  if (!m || Number(m[1]) > 23) return '';
  let h = Number(m[1]);
  if (h >= 1 && h <= 7) h += 12;
  return `${String(h).padStart(2, '0')}:${m[2] || '00'}`;
}

/** Saves a change and returns which parts changed, for the app to highlight. */
function applyEdit_(before, change, actor) {
  const patch = {};
  const changed = [];
  if (change.title && change.title !== before.title) { patch.title = change.title; changed.push('title'); }
  if (change.dueDate !== undefined && change.dueDate !== before.dueDate) { patch.dueDate = change.dueDate; changed.push('date'); }
  if (change.time !== undefined && change.time !== before.time) { patch.time = change.time; changed.push('time'); }
  if (change.owner !== undefined && cleanOwnerOrKeep_(change.owner, before.owner) !== before.owner) {
    patch.owner = cleanOwnerOrKeep_(change.owner, before.owner);
    changed.push('owner');
  }
  if (change.repeats && change.repeats !== before.repeats) { patch.repeats = change.repeats; changed.push('repeats'); }
  if (change.addNote) { patch.notes = before.notes ? `${before.notes}\n${change.addNote}` : change.addNote; changed.push('notes'); }
  if (change.addPrep && change.addPrep.length) { patch.prep = before.prep.concat(change.addPrep.map((s) => ({ ...s, done: false }))); changed.push('prep'); }
  if (patch.repeats && patch.repeats !== 'Never' && !(patch.dueDate !== undefined ? patch.dueDate : before.dueDate)) {
    delete patch.repeats;
    changed.splice(changed.indexOf('repeats'), 1);
  }
  if (Object.keys(patch).length) updateTask_(before.id, patch, actor);
  if (change.done !== undefined && Boolean(change.done) !== before.done) {
    setDone_(taskById_(before.id), Boolean(change.done), actor);
    changed.push('done');
  }
  return changed;
}

function cleanOwnerOrKeep_(owner, current) {
  try {
    return cleanOwner_(owner);
  } catch (err) {
    return current;
  }
}

/** A repeating task's next occurrence, for the app, or null. */
function nextOf_(t) {
  const next = t.nextId && tasks_().find((x) => x.id === t.nextId);
  return next ? clientTask_(next) : null;
}

function saveTask(data, opts) {
  fresh_();
  const me = requireMember_();
  const t = withLock_(() => (data.id ? updateTask_(data.id, data, me.name) : createTask_(data, me.name)));
  if (slim_(opts)) return slimReply_({ task: clientTask_(t), next: nextOf_(t) });
  return state_();
}

function setTaskDone(id, done, opts) {
  fresh_();
  const me = requireMember_();
  const t = withLock_(() => setDone_(taskById_(id), Boolean(done), me.name));
  const next = nextOf_(t);
  if (slim_(opts)) return slimReply_({ task: clientTask_(t), next });
  const state = state_();
  state.next = next;
  return state;
}

function setPrepDone(id, index, done, opts) {
  fresh_();
  requireMember_();
  const t = withLock_(() => {
    const task = taskById_(id);
    if (!task.prep[index]) throw new Error('That prep step no longer exists.');
    task.prep[index].done = Boolean(done);
    task.updated = new Date();
    saveTaskRow_(task);
    return task;
  });
  if (slim_(opts)) return slimReply_({ task: clientTask_(t) });
  return state_();
}

function deleteTask(id, opts) {
  fresh_();
  const me = requireMember_();
  withLock_(() => deleteTask_(id, me.name));
  if (slim_(opts)) return slimReply_({ deletedId: Number(id) });
  return state_();
}

function getActivity() {
  fresh_();
  requireMember_();
  const rows = table_(ACTIVITY).rows.slice(-40).reverse();
  return rows.map((a) => ({ when: a.When instanceof Date ? fmt_(a.When, 'EEE d MMM, HH:mm') : '', text: describeActivity_(a, null) }));
}

// ---------------------------------------------------------------- Chat assistant (in the app)

// The key lives in Apps Script's Script properties (Project Settings), never in the sheet or the page.
const CLAUDE_KEY_PROPERTY = 'ANTHROPIC_API_KEY';
const CLAUDE_MODEL = 'claude-opus-5-5';
const CHAT_HISTORY_MESSAGES = 6;
const OPERATION_TYPES = ['create', 'complete', 'reopen', 'reschedule', 'assign', 'unassign', 'rename', 'add_note', 'list'];

// How a task is described to Claude; shared by the chat, capture and edit prompts. These are
// functions, not constants, because they use CATEGORIES from Parser.gs, which Apps Script
// loads after this file.
function draftFields_() {
  return `{"title" (short, starting with a verb), "due_date" (YYYY-MM-DD or null), "due_time" (HH:MM 24h, or null when no time was said), "owner" (see Owners), "repeats" (one of: Never, Daily, Weekly, Every 2 weeks, Monthly, Quarterly, Every 6 months, Yearly), "category" (one of: ${CATEGORIES.join(', ')}), "notes" (phone numbers, names, quotes from the message, or ""), "prep_steps" ([{"title", "days_before"}]: things to do beforehand, only when clearly needed, usually 0 to 4), "reminders_minutes_before" (e.g. [1440, 60])}`;
}

const OWNER_RULES = `Owners: a member's exact name when they are named; "I", "me" or "I'll" means the person speaking; "you" means the other member (two-person household); "we", "us" or "let's" means "Shared"; when nothing says who, use null (unassigned). Possessives like "my mum" or "our car" don't decide the owner.`;

function chatPrompt_() {
  return `You are the assistant inside a shared household task app. Household members message you to manage their shared tasks. Reply with ONLY a JSON object, no other text, in this shape:
{"operations": [ ... ], "message": "..."}

Operations (use only these types):
- "create": a new task. Put its details in "draft": ${draftFields_()}.
- "complete" or "reopen": task_id.
- "reschedule": task_id, plus due_date and/or due_time for the new value (null keeps the current one).
- "assign": task_id and owner (exact member name, or "Shared" for both of them). "I", "me" and "mine" mean the person speaking.
- "unassign": task_id.
- "rename" or "add_note": task_id and text.

${OWNER_RULES}

Use only the task ids listed. Resolve relative dates ("next Tuesday", "in two weeks") from the current local date. If the message refers to the task being discussed ("it", "that one", "the reminder"), use the current task. If you can't tell which task is meant, or a needed detail is missing (such as the date for a new task), return no operations and ask one short question in "message". For questions about the list, answer in "message" and return no operations.

"message" is read on a phone and may be read aloud: keep it to one or two short, friendly sentences, addressed to the person who sent the message. Never invent tasks or members.`;
}

function capturePrompt_() {
  return `You turn what a household member said (often dictated, without punctuation) into tasks for a shared household task app. Reply with ONLY a JSON object, no other text: {"tasks": [ ... ], "shopping": [ ... ]}, each task being ${draftFields_()}, and each shopping entry one thing to buy for the household's shopping cart, in the words said, with any amount ("milk", "two packs of blueberries", "1.5 kilo chicken breast").

Groceries and household things they need ("we need milk", "we're out of eggs", "buy kitchen roll", "add oats to the list") go in "shopping", not in "tasks". Everything else is a task: errands with a time, place or person ("pick up the dry cleaning", "buy a present for Mum on Friday"), services ("we need a plumber"), and the errands a goal needs, which are its prep steps. When everything said is shopping, "tasks" is []. Nothing said may be dropped.

Titles are short: about 2 to 6 words, starting with a verb ("Cook the ragu", "Book the car service"). Never use the whole sentence as a title. Details that don't fit in the title (where, which one, names, numbers) go in "notes".

When the person describes one goal and the errands it needs ("I need to cook dinner, so I need to go to the shop and then..."), make ONE task for the goal and put the errands in its "prep_steps", in the order said. A step done the same day has days_before 0. Don't repeat the goal itself as a step ("and then cook the meal" is the task, not a step). Unrelated things become separate tasks. Never invent steps, details or tasks that weren't said.

Resolve relative dates from the current local date; leave due_date null if no day was said. "This evening" or "tonight" is today at 19:00 unless a time was said. Never ask questions.

${OWNER_RULES}

Examples (said on Sunday 2026-10-11, by Naser):

"I need to cook a ragu this evening, so I need to go to the grocery store, get the groceries, and then pick up the special sauce from the shop next to the grocery store, and then cook the meal"
→ {"tasks": [{"title": "Cook the ragu", "due_date": "2026-10-11", "due_time": "19:00", "owner": "Naser", "repeats": "Never", "category": "shopping", "notes": "", "prep_steps": [{"title": "Get groceries at the supermarket", "days_before": 0}, {"title": "Pick up the special sauce next door", "days_before": 0}]}]}

"Cook the ragu tonight, also book the car service next week and renew the gym membership"
→ {"tasks": [{"title": "Cook the ragu", "due_date": "2026-10-11", "due_time": "19:00", "owner": null, "prep_steps": []}, {"title": "Book the car service", "due_date": "2026-10-18", "due_time": null, "owner": null, "category": "vehicle", "prep_steps": []}, {"title": "Renew the gym membership", "due_date": "2026-10-18", "due_time": null, "owner": null, "category": "admin", "prep_steps": []}]}

"we need to get the boiler serviced on Thursday, the engineer is called Dave and his number is 07700 900123"
→ {"tasks": [{"title": "Get the boiler serviced", "due_date": "2026-10-15", "due_time": null, "owner": "Shared", "category": "maintenance", "notes": "Engineer: Dave, 07700 900123", "prep_steps": []}]}

"Sara can you pick up the dry cleaning tomorrow and I'll call the bank"
→ {"tasks": [{"title": "Pick up the dry cleaning", "due_date": "2026-10-12", "due_time": null, "owner": "Sara", "prep_steps": []}, {"title": "Call the bank", "due_date": null, "due_time": null, "owner": "Naser", "prep_steps": []}]}

"Cook the ragu tonight, and we need milk"
→ {"tasks": [{"title": "Cook the ragu", "due_date": "2026-10-11", "due_time": "19:00", "owner": null, "prep_steps": []}], "shopping": ["milk"]}

"we're out of eggs and toilet paper, oh and two packs of blueberries"
→ {"tasks": [], "shopping": ["eggs", "toilet paper", "two packs of blueberries"]}

(In the examples, "shopping" left out is [] and other fields left out take their defaults; always include every field in your reply.)`;
}

function editPrompt_() {
  return `A household member is changing one task in a shared task app by voice. Reply with ONLY a JSON object, no other text, holding only what they asked to change:
{"title", "due_date" (YYYY-MM-DD, or "" to remove the date), "due_time" (HH:MM 24h, or "" for any time), "owner" (see Owners; "" to unassign), "repeats" (Never, Daily, Weekly, Every 2 weeks, Monthly, Quarterly, Every 6 months or Yearly), "add_note", "add_prep_steps" ([{"title", "days_before"}]), "done" (true or false)}
Leave out everything they didn't mention. "Remind me to X the day before" is a prep step with days_before 1. "At 4" means 16:00 unless they say morning. Resolve relative dates from the current local date.

${OWNER_RULES}`;
}

function claudeKey_() {
  return PropertiesService.getScriptProperties().getProperty(CLAUDE_KEY_PROPERTY) || '';
}

/** Handles a chat message such as "done", "I'll take the gutters" or "move it to Friday". */
function chat(text) {
  fresh_();
  const me = requireMember_();
  // Kept per person in Script Properties (everyone runs as the owner now).
  const props = PropertiesService.getScriptProperties();
  const ck = `chatContext:${me.email}`;
  const hk = `chatHistory:${me.email}`;
  const context = JSON.parse(props.getProperty(ck) || '{}');
  const contextTaskId = context.at && Date.now() - context.at < 86400000 ? context.taskId : null;
  const history = JSON.parse(props.getProperty(hk) || '[]');
  const message = String(text || '').slice(0, 2000);
  const reply = withLock_(() => runChat_(message, me.name, contextTaskId, history));
  props.setProperty(ck, JSON.stringify({ taskId: reply.taskId || contextTaskId, at: Date.now() }));
  const kept = [...history, { role: 'user', content: message }, { role: 'assistant', content: reply.text }];
  props.setProperty(hk, JSON.stringify(kept.slice(-CHAT_HISTORY_MESSAGES)));
  return reply.text;
}

function runChat_(text, speaker, contextTaskId, history) {
  const members = members_();
  const open = tasks_().filter((t) => !t.done || t.id === contextTaskId);
  const now = fmt_(new Date(), "yyyy-MM-dd'T'HH:mm");
  let plan = null;
  let notice = '';
  if (claudeKey_()) {
    try {
      plan = askClaude_({ text, speaker, members, tasks: open, contextTaskId, now, history });
    } catch (err) {
      console.error('Claude chat failed:', err);
      notice = `Claude is unavailable right now, so I used the simple rules (${err.message}).`;
    }
  }
  if (!plan) {
    plan = interpretWithRules({
      text, speaker, members: members.map((m) => ({ name: m.name })),
      tasks: open.map((t) => ({ id: t.id, title: t.title })), contextTaskId, now,
    });
  }
  const lines = [];
  let taskId = contextTaskId;
  plan.operations.forEach((op) => {
    try {
      const r = applyOperation_(op, speaker, contextTaskId);
      if (r.line) lines.push(r.line);
      if (r.taskId) taskId = r.taskId;
    } catch (err) {
      lines.push(`Couldn't do that: ${err.message}`);
    }
  });
  if (plan.message) lines.push(plan.message);
  if (notice) lines.push(notice);
  return { text: lines.join('\n') || 'OK.', taskId };
}

/** Asks Claude for a plan. Throws on any failure so the caller can fall back to the rules. */
function askClaude_({ text, speaker, members, tasks, contextTaskId, now, history }) {
  const taskLines = tasks.slice(0, 80).map((t) => `- id ${t.id}: "${t.title}" | ${t.done ? 'done' : 'open'} | ${when_(t) || 'no date'} | owner: ${t.owner || 'nobody'}${t.repeats !== 'Never' ? ` | repeats ${t.repeats.toLowerCase()}` : ''}`);
  const content = [
    `Current local date/time: ${now}`,
    `Household members: ${members.map((m) => m.name).join(', ')}`,
    `Open tasks:\n${taskLines.join('\n') || '(none)'}`,
    `Current task: ${contextTaskId ? `id ${contextTaskId}` : 'none'}`,
    history.length ? `Recent conversation:\n${history.map((h) => `${h.role === 'user' ? 'Person' : 'Assistant'}: ${h.content}`).join('\n')}` : '',
    `Message from ${speaker}:\n${text}`,
  ].filter(Boolean).join('\n\n');
  return parseChatPlan_(callClaude_(chatPrompt_(), content), tasks);
}

/** One request to Claude; returns its text. Throws on any failure so callers can fall back to the rules. */
function callClaude_(system, content) {
  const res = UrlFetchApp.fetch('https://api.anthropic.com/v1/messages', {
    method: 'post',
    contentType: 'application/json',
    muteHttpExceptions: true,
    headers: {
      'x-api-key': claudeKey_(),
      'anthropic-version': '2023-06-01',
      'anthropic-beta': 'server-side-fallback-2026-07-01',
    },
    payload: JSON.stringify({
      model: CLAUDE_MODEL,
      max_tokens: 2000,
      fallbacks: 'default',
      system,
      messages: [{ role: 'user', content }],
    }),
  });
  if (res.getResponseCode() !== 200) throw new Error(`service returned ${res.getResponseCode()}`);
  const body = JSON.parse(res.getContentText());
  if (body.stop_reason === 'refusal') throw new Error('the request was declined');
  return (body.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
}

function jsonIn_(reply) {
  const match = /\{[\s\S]*\}/.exec(reply);
  if (!match) throw new Error('no answer in the reply');
  return JSON.parse(match[0]);
}

function claudeContext_(speaker) {
  return [
    `Current local date/time: ${fmt_(new Date(), "EEEE yyyy-MM-dd'T'HH:mm")}`,
    `Household members: ${members_().map((m) => m.name).join(', ')}`,
    `The person speaking: ${speaker}`,
  ].join('\n');
}

/** Claude's split of a recording into task drafts, and things to buy for the cart. */
function askClaudeCapture_(text, speaker) {
  const raw = jsonIn_(callClaude_(capturePrompt_(), `${claudeContext_(speaker)}\n\nWhat ${speaker} said:\n${text}`));
  const drafts = (Array.isArray(raw.tasks) ? raw.tasks : []).map(cleanDraft_).filter((d) => d.title).map(shortenDraft_);
  const shopping = (Array.isArray(raw.shopping) ? raw.shopping : [])
    .map((x) => String(x && typeof x === 'object' ? x.name || '' : x || '').trim().slice(0, 120)).filter(Boolean).slice(0, 30);
  if (!drafts.length && !shopping.length) throw new Error('no tasks in the reply');
  return { drafts, shopping };
}

/** Claude's reading of a spoken change to one task, in the shape editFromRules_ returns. */
function askClaudeEdit_(text, task, speaker) {
  const current = `Task: ${describeTask_(task)}${task.prep.length ? `. Prep steps: ${task.prep.map((p) => p.title).join('; ')}` : ''}`;
  const raw = jsonIn_(callClaude_(editPrompt_(), `${claudeContext_(speaker)}\n\n${current}\n\nWhat ${speaker} said:\n${text}`));
  const change = { addPrep: [] };
  if (typeof raw.title === 'string' && raw.title.trim()) change.title = raw.title.trim().slice(0, 200);
  if (typeof raw.due_date === 'string') change.dueDate = dateStr_(raw.due_date);
  if (typeof raw.due_time === 'string') change.time = timeStr_(raw.due_time);
  if (typeof raw.owner === 'string' || raw.owner === null) change.owner = ownerFromName_(raw.owner, speaker);
  if (Object.keys(REPEATS).includes(raw.repeats)) change.repeats = raw.repeats;
  if (typeof raw.add_note === 'string' && raw.add_note.trim()) change.addNote = raw.add_note.trim().slice(0, 1000);
  if (Array.isArray(raw.add_prep_steps)) {
    change.addPrep = raw.add_prep_steps.filter((p) => p && String(p.title || '').trim())
      .map((p) => ({ title: String(p.title).trim().slice(0, 200), daysBefore: Math.max(0, Number(p.days_before) || 0) }));
  }
  if (typeof raw.done === 'boolean') change.done = raw.done;
  return change;
}

/** Turns an owner as Claude wrote it into one the sheet accepts; unknown names become unassigned. */
function ownerFromName_(name, speaker) {
  const v = ownerValue_(name);
  if (!v) return '';
  if (v === OWNER_SHARED) return OWNER_SHARED;
  if (/^(me|i|myself)$/i.test(v)) return speaker || '';
  const m = memberByName_(v);
  return m ? m.name : '';
}

/** Checks Claude's JSON before anything is changed: unknown types and unknown task ids are dropped. */
function parseChatPlan_(reply, tasks) {
  const raw = jsonIn_(reply);
  const ids = new Set(tasks.map((t) => t.id));
  const proposed = (Array.isArray(raw.operations) ? raw.operations : []).filter((op) => op && OPERATION_TYPES.includes(op.type));
  // A task id that doesn't exist is dropped, not guessed at. A missing id means "the current task".
  const usable = proposed.filter((op) => op.task_id == null || ids.has(Number(op.task_id)));
  const operations = usable.map((op) => ({
      type: op.type,
      task_id: ids.has(Number(op.task_id)) ? Number(op.task_id) : null,
      due_date: dateStr_(op.due_date) || null,
      due_time: timeStr_(op.due_time) || null,
      owner: typeof op.owner === 'string' ? op.owner : null,
      text: typeof op.text === 'string' ? op.text.slice(0, 500) : null,
      draft: op.type === 'create' && op.draft ? cleanDraft_(op.draft) : null,
    }));
  let message = typeof raw.message === 'string' ? raw.message.slice(0, 500) : '';
  if (proposed.length && !operations.length && !message) message = "I'm not sure which task you mean. Could you say part of its name?";
  return { operations, message };
}

function cleanDraft_(d) {
  const list = (v) => (Array.isArray(v) ? v : []);
  return {
    title: String(d.title || '').trim().slice(0, 200),
    dueDate: dateStr_(d.due_date),
    time: timeStr_(d.due_time),
    owner: ownerFromName_(d.owner),
    repeats: Object.keys(REPEATS).includes(d.repeats) ? d.repeats : 'Never',
    category: CATEGORIES.includes(d.category) ? d.category : 'other',
    notes: String(d.notes || '').slice(0, 5000),
    prep: list(d.prep_steps).filter((s) => s && String(s.title || '').trim())
      .map((s) => ({ title: String(s.title).trim().slice(0, 200), daysBefore: Math.max(0, Number(s.days_before) || 0) })),
    // Undefined (not []) when Claude gave none, so the household default applies.
    reminders: list(d.reminders_minutes_before).map(Number).filter((n) => n >= 0 && n <= 525600).length
      ? list(d.reminders_minutes_before).map(Number).filter((n) => n >= 0 && n <= 525600) : undefined,
  };
}

/** The simple rules' reading of a sentence, in the same shape as a Claude draft. */
function draftFromRules_(text, speaker) {
  const draft = parseWithRules({
    text: text || '', now: fmt_(new Date(), "yyyy-MM-dd'T'HH:mm"), members: members_().map((m) => ({ name: m.name })), speaker,
  });
  const repeats = Object.keys(REPEATS).find((k) => REPEATS[k] && draft.recurrence
    && REPEATS[k].unit === draft.recurrence.unit && REPEATS[k].interval === draft.recurrence.interval) || 'Never';
  const time = draft.due_time || spokenTime_(text) || '';
  return {
    title: time ? draft.title.replace(/\s+(?:at|around|for) \d{1,2}(?:[.:]\d{2})?\b/i, '') : draft.title,
    dueDate: draft.due_date || '', time, owner: speechOwner_(text, speaker), repeats,
    category: draft.category, notes: '', reminders: draft.reminder_offsets_minutes,
    prep: draft.prep_steps.map((s) => ({ title: s.title, daysBefore: s.days_before })),
  };
}

function describeTask_(t) {
  return `"${t.title}", ${when_(t) || 'no date'}, ${t.owner ? t.owner.toLowerCase() === 'shared' ? 'shared' : t.owner : 'unassigned'}${t.repeats !== 'Never' ? `, repeats ${t.repeats.toLowerCase()}` : ''}`;
}

function applyOperation_(op, speaker, contextTaskId) {
  if (op.type === 'list') {
    const open = tasks_().filter((t) => !t.done).sort(byDue_).slice(0, 12);
    return { line: open.length ? `Coming up:\n${open.map((t) => `• ${describeTask_(t)}`).join('\n')}` : 'Nothing on the list.' };
  }
  if (op.type === 'create') {
    const d = op.draft || draftFromRules_(op.text, speaker);
    const t = createTask_({ ...d, repeats: d.dueDate ? d.repeats : 'Never' }, speaker);
    return { taskId: t.id, line: `Added ${describeTask_(t)}.${t.prep.length ? ` Prep: ${t.prep.map((s) => s.title).join('; ')}.` : ''}${t.dueDate ? '' : ' No date yet. Reply with one to set it.'}` };
  }

  const id = op.task_id || contextTaskId;
  const t = id ? tasks_().find((x) => x.id === Number(id)) : null;
  if (!t) return { line: 'Which task do you mean? Say part of its name.' };
  switch (op.type) {
    case 'complete': {
      const done = setDone_(t, true, speaker);
      const next = done.nextId ? taskById_(done.nextId) : null;
      return { taskId: next ? next.id : t.id, line: `Marked "${t.title}" as done.${next ? ` Next one: ${when_(next)}.` : ''}` };
    }
    case 'reopen':
      setDone_(t, false, speaker);
      return { taskId: t.id, line: `Reopened "${t.title}".` };
    case 'reschedule': {
      const updated = updateTask_(t.id, { dueDate: op.due_date || t.dueDate || fmt_(new Date(), 'yyyy-MM-dd'), time: op.due_time || t.time }, speaker);
      return { taskId: t.id, line: `Moved "${t.title}" to ${when_(updated)}.` };
    }
    case 'assign': {
      if (ownerValue_(op.owner) === OWNER_SHARED) {
        updateTask_(t.id, { owner: OWNER_SHARED }, speaker);
        return { taskId: t.id, line: `"${t.title}" is shared now.` };
      }
      const who = /^(me|i|myself)$/i.test(op.owner || '') ? memberByName_(speaker) : memberByName_(op.owner);
      if (!who) return { line: `I don't know who "${op.owner}" is.` };
      updateTask_(t.id, { owner: who.name }, speaker);
      const others = members_().filter((m) => m.name !== speaker).map((m) => m.name).join(' and ');
      return { taskId: t.id, line: who.name === speaker ? `"${t.title}" is yours.${others ? ` I'll let ${others} know.` : ''}` : `Assigned "${t.title}" to ${who.name}.` };
    }
    case 'unassign':
      updateTask_(t.id, { owner: '' }, speaker);
      return { taskId: t.id, line: `"${t.title}" is unassigned now.` };
    case 'rename':
      updateTask_(t.id, { title: op.text }, speaker);
      return { taskId: t.id, line: `Renamed to "${op.text}".` };
    case 'add_note':
      updateTask_(t.id, { notes: t.notes ? `${t.notes}\n${op.text}` : op.text }, speaker);
      return { taskId: t.id, line: `Added that to the notes on "${t.title}".` };
    default:
      return { line: '' };
  }
}

function byDue_(a, b) {
  const da = dueAt_(a);
  const db = dueAt_(b);
  if (!da && !db) return a.id - b.id;
  if (!da) return 1;
  if (!db) return -1;
  return da - db;
}

// ---------------------------------------------------------------- Edits made directly in the sheet

/** Installed by setup(): reacts to edits typed straight into the Tasks or Members tab. */
function onSheetEdit(e) {
  fresh_();
  const sh = e.range.getSheet();
  if (sh.getName() === SETTINGS) { forgetShared_('settings'); return; }
  if (sh.getName() === MEMBERS) { forgetShared_('members'); refreshOwnerChoices_(); return; }
  if (sh.getName() !== TASKS) return;
  const editorEmail = e.user && e.user.getEmail ? e.user.getEmail() : '';
  const actor = (findMember_(editorEmail) || {}).name || 'Someone (in the sheet)';
  const firstRow = Math.max(2, e.range.getRow());
  const lastRow = e.range.getRow() + e.range.getNumRows() - 1;
  const header = e.range.getNumColumns() === 1 ? TASK_COLUMNS[e.range.getColumn() - 1] : null;

  withLock_(() => {
    const table = tasksTable_();
    for (let row = firstRow; row <= lastRow; row++) {
      const r = table.rows.find((x) => x._row === row);
      if (!r || !String(r.Task || '').trim()) continue;
      const t = toTask_(r);
      if (!t.id) {
        // A task typed straight into the sheet: fill in the bookkeeping.
        Object.assign(t, { id: nextId_(), createdBy: actor, created: new Date(), updated: new Date() });
        if (!r.Reminders) t.reminders = parseReminders_(getSetting_('Default reminders'));
        saveTaskRow_(t);
        log_(actor, 'added', t, '');
        continue;
      }
      if (header === 'Done') {
        setDone_(t, t.done, actor);
        continue;
      }
      t.updated = new Date();
      saveTaskRow_(t);
      if (header === 'Owner') log_(actor, 'assigned', t, '');
      if (header === 'Due date' || header === 'Time') log_(actor, 'moved', t, '');
    }
  });
}

// ---------------------------------------------------------------- Reminders, emails, calendar

/** Runs every 5 minutes (installed by setup). */
function runScheduledJobs() {
  fresh_();
  // Not in a hurry here, so read Settings and Members afresh (this also refreshes the cache).
  forgetShared_('settings');
  forgetShared_('members');
  withLock_(() => {
    const props = PropertiesService.getScriptProperties();
    const now = new Date();
    const last = new Date(props.getProperty('lastRun') || now.getTime() - 5 * 60000);
    const since = new Date(Math.max(last.getTime(), now.getTime() - 24 * 3600000));
    const members = members_();
    const tasks = tasks_();
    const inbox = {};
    members.forEach((m) => { inbox[m.email] = { member: m, reminders: [], nudges: [], updates: [], summary: null }; });

    // 1. Reminders that fell due since the last run. A task with a date but no time gets one
    //    evening-before nudge instead, asking for a time: to its owner, or to everyone if it's
    //    shared or nobody has taken it.
    const nudgeTime = timeStr_(getSetting_('Evening nudge time')) || '18:00';
    tasks.filter((t) => !t.done && t.dueDate).forEach((t) => {
      const due = dueAt_(t);
      if (!t.time) {
        const at = parseLocal_(`${shiftDate_(t.dueDate, 'day', -1)} ${nudgeTime}`, 'yyyy-MM-dd HH:mm');
        if (at > since && at <= now) {
          nudgeRecipients_(t, members).forEach((m) => inbox[m.email].nudges.push({
            text: `"${t.title}" is tomorrow (${when_(t)}). No time set yet. ${ownerPhrase_(t, m)}`,
            link: taskLink_(t.id, 'time'),
            linkText: 'Pick a time',
          }));
        }
      }
      (t.time ? t.reminders : []).forEach((offset) => {
        const at = new Date(due.getTime() - offset * 60000);
        if (at > since && at <= now) members.forEach((m) => inbox[m.email].reminders.push(reminderText_(t, null, offset, m)));
      });
      t.prep.filter((s) => !s.done).forEach((s) => {
        const at = prepDueAt_(t, s);
        if (at > since && at <= now) members.forEach((m) => inbox[m.email].reminders.push(reminderText_(t, s, null, m)));
      });
    });

    // 2. Changes made by someone else.
    const activity = table_(ACTIVITY);
    const pending = activity.rows.filter((a) => !a.Emailed && a.What);
    pending.forEach((a) => {
      members.filter((m) => m.name !== a.Who).forEach((m) => inbox[m.email].updates.push(describeActivity_(a, m.name)));
    });

    // 3. Morning summary, once a day.
    const today = fmt_(now, 'yyyy-MM-dd');
    const summaryTime = timeStr_(getSetting_('Morning summary time')) || '07:00';
    if (props.getProperty('lastSummary') !== today && fmt_(now, 'HH:mm') >= summaryTime) {
      members.forEach((m) => { inbox[m.email].summary = summaryText_(tasks, m, today); });
      props.setProperty('lastSummary', today);
    }

    Object.values(inbox).forEach((box) => sendDigest_(box));
    pending.forEach((a) => activity.sh.getRange(a._row, ACTIVITY_COLUMNS.indexOf('Emailed') + 1).setValue(now));

    // 4. Google Calendar.
    if (yes_(getSetting_('Calendar sync') || 'No')) syncCalendar_(tasks, members, last, pending);

    props.setProperty('lastRun', now.toISOString());
  });
}

/** Who gets a task's nudge: its owner, or everyone when it's shared or nobody has taken it. */
function nudgeRecipients_(t, members) {
  const owner = members.find((m) => m.name === t.owner);
  return owner ? [owner] : members;
}

/** A link that opens the app on one task (and, with pick = 'time', straight to choosing a time). */
function taskLink_(id, pick) {
  const app = getSetting_('App address');
  if (!app) return '';
  return `${app}${app.includes('?') ? '&' : '?'}task=${id}${pick ? `&pick=${pick}` : ''}`;
}

function ownerPhrase_(t, member) {
  if (t.owner === OWNER_SHARED) return "It's shared.";
  if (!t.owner) return 'Nobody has taken it yet. Open the app to claim it.';
  return t.owner === member.name ? "You're on it." : `${t.owner} is on it.`;
}

function reminderText_(t, step, offset, member) {
  const what = step
    ? `Prep for "${t.title}" (${when_(t)}): ${step.title}.`
    : offset === 0 ? `"${t.title}" is due now.` : `"${t.title}" is due in ${formatReminders_([offset])} (${when_(t)}).`;
  return `${what} ${ownerPhrase_(t, member)}`;
}

/** One line about a change, worded for the person reading it (null = neutral). */
function describeActivity_(a, reader) {
  const who = a.Who;
  const task = `"${a.Task}"`;
  const owner = ownerValue_(a.Owner);
  switch (a.What) {
    case 'added':
      return `${who} added ${task}${a.Due ? ` for ${a.Due}` : ''}. ${!owner ? 'Nobody has taken it yet.' : owner === OWNER_SHARED ? "It's shared." : owner === reader ? "It's assigned to you." : `${owner} is on it.`}`;
    case 'assigned':
      if (!owner) return `${who} unassigned ${task}.`;
      if (owner === OWNER_SHARED) return `${who} made ${task} shared.`;
      if (owner === reader) return `${who} assigned ${task} to you.`;
      if (owner === who) return `${who} is taking care of ${task}.`;
      return `${task} is now with ${owner}.`;
    case 'moved': return `${who} moved ${task} to ${a.Due || 'no date'}.`;
    case 'finished': return `${who} finished ${task}.${a.Details ? ` ${a.Details}` : ''}`;
    case 'reopened': return `${who} reopened ${task}.`;
    case 'deleted': return `${who} deleted ${task}.`;
    case 'joined': return `${who} joined the household.`;
    default: return `${who} changed ${task}.`;
  }
}

function summaryText_(tasks, member, today) {
  const open = tasks.filter((t) => !t.done && t.dueDate && t.dueDate <= shiftDate_(today, 'day', 1)).sort(byDue_);
  if (!open.length) return '';
  return open.map((t) => `• ${t.dueDate < today ? 'OVERDUE: ' : ''}${t.title} (${when_(t)}). ${ownerPhrase_(t, member)}`).join('\n');
}

function sendDigest_(box) {
  const m = box.member;
  const reminders = m.emailReminders ? box.reminders.concat(box.nudges) : [];
  const updates = m.emailUpdates ? box.updates : [];
  const summary = m.morningSummary ? box.summary : '';
  if (!reminders.length && !updates.length && !summary) return;

  const household = getSetting_('Household name') || 'Household';
  const link = getSetting_('App address');
  const textOf = (l) => (typeof l === 'string' ? l : l.text);
  const sections = [];
  if (reminders.length) sections.push(['Reminders', reminders]);
  if (summary) sections.push(['Today and tomorrow', summary.split('\n').map((l) => l.replace(/^• /, ''))]);
  if (updates.length) sections.push(['Updates', updates]);

  const only = reminders.length === 1 && !updates.length && !summary ? reminders[0] : null;
  const subject = only
    ? (typeof only === 'string' ? `Reminder: ${only.split('.')[0]}` : `Tomorrow: ${textOf(only).split(' is tomorrow')[0]}. Pick a time`)
    : `${household}: ${[reminders.length && `${reminders.length} reminder${reminders.length > 1 ? 's' : ''}`,
      updates.length && `${updates.length} update${updates.length > 1 ? 's' : ''}`, summary && 'your day'].filter(Boolean).join(', ')}`;
  const linkOf = (l) => (typeof l === 'string' ? '' : l.link);
  const plainLine = (l) => `• ${textOf(l)}${linkOf(l) ? `\n  ${l.linkText}: ${l.link}` : ''}`;
  const body = sections.map(([title, lines]) => `${title}\n${lines.map(plainLine).join('\n')}`).join('\n\n') + (link ? `\n\nOpen the app: ${link}` : '');
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const htmlLine = (l) => `<li>${esc(textOf(l))}${linkOf(l) ? ` <a href="${esc(l.link)}" style="color:#24614F;font-weight:600">${esc(l.linkText)}</a>` : ''}</li>`;
  const html = sections.map(([title, lines]) => `<h3 style="margin:16px 0 6px;font:600 15px sans-serif;color:#24614F">${esc(title)}</h3><ul style="margin:0;padding-left:18px;font:15px/1.5 sans-serif">${lines.map(htmlLine).join('')}</ul>`).join('')
    + (link ? `<p style="margin-top:18px"><a href="${esc(link)}" style="font:600 15px sans-serif;color:#24614F">Open the app</a></p>` : '');
  MailApp.sendEmail({ to: m.email, subject, body, htmlBody: html, name: household });
}

function syncCalendar_(tasks, members, lastRun, activityRows) {
  const calendar = CalendarApp.getDefaultCalendar();
  const ownerEmail = String(Session.getEffectiveUser().getEmail() || '').toLowerCase();
  const guests = members.filter((m) => m.calendarInvites && m.email !== ownerEmail).map((m) => m.email).join(',');
  const remove = (id) => { try { const ev = calendar.getEventById(id); if (ev) ev.deleteEvent(); } catch (err) { /* already gone */ } };

  activityRows.filter((a) => a.What === 'deleted' && String(a.Details).startsWith('calendar:'))
    .forEach((a) => remove(String(a.Details).slice('calendar:'.length)));

  tasks.forEach((t) => {
    if ((t.done || !t.dueDate) && t.calendarEvent) {
      remove(t.calendarEvent);
      t.calendarEvent = '';
      saveTaskRow_(t);
      return;
    }
    if (t.done || !t.dueDate) return;
    const changed = !t.calendarEvent || (t.updated instanceof Date && t.updated >= lastRun);
    if (!changed) return;
    if (t.calendarEvent) remove(t.calendarEvent);
    const title = `${t.title}${t.owner ? ` (${t.owner})` : ''}`;
    const description = [t.prep.length ? `Prep:\n${t.prep.map((s) => `- ${s.title}`).join('\n')}` : '', t.notes].filter(Boolean).join('\n\n');
    const options = { description, guests, sendInvites: false };
    const event = t.time
      ? calendar.createEvent(title, dueAt_(t), new Date(dueAt_(t).getTime() + 3600000), options)
      : calendar.createAllDayEvent(title, parseLocal_(t.dueDate, 'yyyy-MM-dd'), options);
    event.removeAllReminders();
    t.reminders.slice(0, 5).forEach((m) => event.addPopupReminder(Math.min(m, 40320)));
    t.calendarEvent = event.getId();
    saveTaskRow_(t);
  });
}
