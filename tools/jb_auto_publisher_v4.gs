/**
 * JB Auto Publisher v3 — free publisher for Jhunjhunu Blog.
 * Reads the "Fact Posts" tab and publishes rows whose STATUS is READY and whose
 * Date + Time (IST) has arrived, to Instagram (feed + story) and the Facebook Page
 * (feed + story) through Meta's Graph API. Runs every 5 minutes from a time trigger.
 * Token lives in Script Properties (META_TOKEN), never in this file.
 * v3: pauses itself when Meta's app rate limit is near or hit (code 4/17/32/613),
 *     without using up a row's retry attempts.
 * v4: never fails silently. Every run writes its result to the "Publisher Health" tab.
 *     A blocking Meta error (API access blocked, expired/invalid token, missing permission)
 *     pauses publishing for 60 min instead of failing every 5 min, and sends ONE email per
 *     new error. READY rows more than STALE_HOURS past due are marked MISSED instead of
 *     being posted late in a burst.
 */
const SHEET_ID = '1sfm2NLk17aFrLLXyRv5UP3_SBXPDXb3GPGtG1L8HUCI';
const TAB = 'Fact Posts';
const PAGE_ID = '1407358355786995';
const IG_ID = '17841433821521896';
const GV = 'https://graph.facebook.com/v21.0/';
const MAX_ROWS_PER_RUN = 3;      // gentle on Meta's hourly app limit
const MAX_ATTEMPTS = 3;
const PAUSE_MIN = 30;            // minutes to wait after a rate-limit signal
const RATE_CODES = [4, 17, 32, 613];
const FATAL_PAUSE_MIN = 60;      // minutes to wait after a blocking (non rate-limit) Meta error
const STALE_HOURS = 6;           // READY rows older than this are marked MISSED, not posted
const ALERT_EMAIL = 'vipin.janu77@gmail.com';
const HEALTH_TAB = 'Publisher Health';

const C = {ID:0, DATE:1, TIME:2, CAT:3, HEAD:4, BODY:5, CAPTION:6, SRC:7, SRCURL:8, CHECK:9,
           FEED:10, STORY:11, STATUS:12, LINKS:13, LOG:14, AS:15, ATTEMPTS:16};

function RateLimit_(msg) { const e = new Error(msg); e.rateLimit = true; return e; }

function pausedUntil_() {
  const v = PropertiesService.getScriptProperties().getProperty('PAUSE_UNTIL');
  return v ? Number(v) : 0;
}
function pause_(minutes) {
  PropertiesService.getScriptProperties().setProperty('PAUSE_UNTIL', String(Date.now() + (minutes || PAUSE_MIN) * 60000));
}

/** Writes one status line to the "Publisher Health" tab (row 2 = latest run). */
function health_(state, detail) {
  try {
    const ss = SpreadsheetApp.openById(SHEET_ID);
    let h = ss.getSheetByName(HEALTH_TAB);
    if (!h) {
      h = ss.insertSheet(HEALTH_TAB);
      h.getRange(1, 1, 1, 4).setValues([['Last run (IST)', 'State', 'Detail', 'Last successful publish (IST)']]);
    }
    const stamp = Utilities.formatDate(new Date(), 'Asia/Kolkata', 'yyyy-MM-dd HH:mm');
    const lastOk = state === 'POSTED' ? stamp : (h.getRange(2, 4).getValue() || '');
    h.getRange(2, 1, 1, 4).setValues([[stamp, state, String(detail || '').slice(0, 900), lastOk]]);
  } catch (e) { Logger.log('health write failed: ' + e.message); }
}

/** Emails the owner once per distinct error message (not every 5 minutes). */
function alertOnce_(msg) {
  const props = PropertiesService.getScriptProperties();
  if (props.getProperty('LAST_ALERT') === msg) return;
  props.setProperty('LAST_ALERT', msg);
  try {
    MailApp.sendEmail(ALERT_EMAIL, 'JB Auto Publisher stopped: ' + msg.slice(0, 80),
      'JB Auto Publisher could not post to Instagram/Facebook.\n\nMeta error: ' + msg +
      '\n\nIt will retry every ' + FATAL_PAUSE_MIN + ' minutes on its own. To fix: open developers.facebook.com > My Apps > ' +
      'your publishing app and clear any alert or restriction shown there; if the token is the problem, ' +
      'Meta Business Suite > Settings > System users > JB Publisher Bot > Generate new token, then paste it into ' +
      'Apps Script > Project Settings > Script Properties > META_TOKEN. Then run the function checkToken once.\n\n' +
      'Status is always visible in the "Publisher Health" tab of the sheet.');
  } catch (e) { Logger.log('alert mail failed: ' + e.message); }
}

function publishDue() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) return;
  try {
    publishDueInner_();
  } catch (e) {
    // Blocking error (e.g. "API access blocked (code 200)", expired token code 190): record it,
    // back off for an hour, alert once - never throw, so Google does not log 288 failures a day.
    const msg = (e && e.message) ? e.message : String(e);
    if (e && e.rateLimit) { pause_(); health_('RATE_LIMITED', msg); }
    else { pause_(FATAL_PAUSE_MIN); health_('BLOCKED', msg); alertOnce_(msg); }
    Logger.log('publishDue error: ' + msg);
  } finally {
    lock.releaseLock();
  }
}

function publishDueInner_() {
  {
    if (Date.now() < pausedUntil_()) { Logger.log('paused until ' + new Date(pausedUntil_())); return; }
    const sys = PropertiesService.getScriptProperties().getProperty('META_TOKEN');
    if (!sys || !sys.trim()) { health_('BLOCKED', 'No META_TOKEN in Script Properties'); alertOnce_('No META_TOKEN in Script Properties'); return; }
    const token = pageToken_();
    try {
      const q = graph_('GET', IG_ID + '/content_publishing_limit', {fields: 'quota_usage,config'}, token);
      const used = (q.data && q.data[0] && q.data[0].quota_usage) || 0;
      Logger.log('IG quota used: ' + used);
      if (used >= 90) { health_('IG_QUOTA_FULL', 'Instagram 24h publishing quota used: ' + used); return; }
    } catch (e) {
      if (e.rateLimit) { pause_(); Logger.log('rate limited at quota check: ' + e.message); return; }
    }
    const sh = SpreadsheetApp.openById(SHEET_ID).getSheetByName(TAB);
    const rows = sh.getDataRange().getValues();
    const now = new Date();
    const today = Utilities.formatDate(now, 'Asia/Kolkata', 'yyyy-MM-dd');
    const cand = [];
    for (let i = 1; i < rows.length; i++) {
      const r = rows[i];
      if (String(r[C.STATUS]).trim().toUpperCase() !== 'READY') continue;
      const due = dueDate_(r[C.DATE], r[C.TIME]);
      if (!due || due > now) continue;
      if (now - due > STALE_HOURS * 3600000) {        // too late: do not post in a burst
        const stamp = Utilities.formatDate(now, 'Asia/Kolkata', 'yyyy-MM-dd HH:mm') + ' IST';
        sh.getRange(i + 1, C.STATUS + 1).setValue('MISSED');
        sh.getRange(i + 1, C.LOG + 1).setValue(String(r[C.LOG] || '') + ' | ' + stamp +
          ': MISSED - more than ' + STALE_HOURS + ' h past due, not posted (set back to READY with a new date/time to post)');
        continue;
      }
      cand.push({i: i, today: Utilities.formatDate(due, 'Asia/Kolkata', 'yyyy-MM-dd') === today});
    }
    cand.sort((a, b) => (b.today - a.today) || (a.i - b.i));   // today's posts first, then backlog oldest-first
    if (!cand.length) { health_('OK', 'Meta reachable, nothing due'); return; }
    let done = 0;
    for (const c of cand) {
      if (done >= MAX_ROWS_PER_RUN) break;
      const i = c.i, r = rows[i];
      done++;
      Logger.log('publishing row ' + (i + 1) + ' ' + r[C.ID]);
      const limited = publishRow_(sh, i + 1, r, token);
      if (limited) { pause_(); health_('RATE_LIMITED', 'Meta rate limit - pausing ' + PAUSE_MIN + ' min'); break; }
    }
    const after = sh.getRange(1, C.STATUS + 1, sh.getLastRow(), 1).getValues();
    const ids = cand.slice(0, done).map(c => rows[c.i][C.ID] + '=' + after[c.i][0]);
    const anyOk = cand.slice(0, done).some(c => after[c.i][0] === 'POSTED');
    health_(anyOk ? 'POSTED' : 'ERROR', ids.join(', '));
    PropertiesService.getScriptProperties().deleteProperty('LAST_ALERT');
  }
}

/** Returns true if Meta's rate limit stopped this row (row stays READY, attempt not counted). */
function publishRow_(sh, rowNum, r, token) {
  const stamp = Utilities.formatDate(new Date(), 'Asia/Kolkata', 'yyyy-MM-dd HH:mm') + ' IST';
  const wantFeed = String(r[C.AS]).toUpperCase().indexOf('FEED') >= 0 && r[C.FEED];
  const links = [];
  const errors = [];
  let limited = false;
  const doneParts = String(r[C.LINKS] || '');

  const part = (name, cond, fn) => {
    if (limited || !cond || doneParts.indexOf(name) >= 0) return;
    try { links.push(name + ': ' + fn()); }
    catch (e) { if (e.rateLimit) limited = true; else errors.push(name + ': ' + e.message); }
  };

  part('IG feed', wantFeed, () => igPublish_({image_url: fbJpegUrl_(r[C.FEED], token), caption: String(r[C.CAPTION] || '')}, token));
  part('FB feed', wantFeed, () => {
    const res = graph_('POST', PAGE_ID + '/photos', {url: r[C.FEED], caption: String(r[C.CAPTION] || ''), published: 'true'}, token);
    return 'https://facebook.com/' + (res.post_id || res.id);
  });
  part('IG story', r[C.STORY], () => igPublish_({image_url: fbJpegUrl_(r[C.STORY], token), media_type: 'STORIES'}, token));
  part('FB story', r[C.STORY], () => {
    const ph = graph_('POST', PAGE_ID + '/photos', {url: r[C.STORY], published: 'false'}, token);
    const st = graph_('POST', PAGE_ID + '/photo_stories', {photo_id: ph.id}, token);
    return st.post_id || 'ok';
  });

  const allLinks = [doneParts, links.join(' | ')].filter(String).join(' | ');
  let attempts = Number(r[C.ATTEMPTS] || 0);
  let status, note;
  if (limited) {
    status = 'READY';
    note = 'Meta rate limit hit, will retry automatically';
  } else {
    attempts += 1;
    if (errors.length === 0) status = 'POSTED';
    else if (attempts >= MAX_ATTEMPTS) status = 'PUBLISH_FAILED';
    else status = 'READY';
    note = errors.length ? 'publish attempt ' + attempts + ' errors: ' + errors.join('; ') : 'published by JB Auto Publisher (Meta API)';
  }
  const log = String(r[C.LOG] || '') + ' | ' + stamp + ': ' + note + (links.length ? ' [' + links.join(', ') + ']' : '');
  sh.getRange(rowNum, C.STATUS + 1).setValue(status);
  sh.getRange(rowNum, C.LINKS + 1).setValue(allLinks);
  sh.getRange(rowNum, C.LOG + 1).setValue(log);
  sh.getRange(rowNum, C.ATTEMPTS + 1).setValue(attempts || '');
  return limited;
}

function pageToken_() {
  const cache = CacheService.getScriptCache();
  const hit = cache.get('PAGE_TOKEN');
  if (hit) return hit;
  const sys = PropertiesService.getScriptProperties().getProperty('META_TOKEN').trim();
  const p = graph_('GET', PAGE_ID, {fields: 'access_token'}, sys);
  cache.put('PAGE_TOKEN', p.access_token, 3600);
  return p.access_token;
}

/** Instagram accepts only JPEG URLs: let Facebook convert the image and return its CDN JPEG. */
function fbJpegUrl_(imageUrl, token) {
  const ph = graph_('POST', PAGE_ID + '/photos', {url: imageUrl, published: 'false', temporary: 'true'}, token);
  const info = graph_('GET', ph.id, {fields: 'images'}, token);
  const imgs = (info.images || []).sort((a, b) => b.width - a.width);
  if (!imgs.length) throw new Error('no CDN image for ' + imageUrl);
  return imgs[0].source;
}

function igPublish_(params, token) {
  const c = graph_('POST', IG_ID + '/media', params, token);
  Utilities.sleep(6000);
  for (let k = 0; k < 8; k++) {                  // fewer, slower polls (max ~60 s)
    const s = graph_('GET', c.id, {fields: 'status_code'}, token);
    if (s.status_code === 'FINISHED') break;
    if (s.status_code === 'ERROR' || s.status_code === 'EXPIRED') throw new Error('container ' + s.status_code);
    Utilities.sleep(7000);
  }
  const pub = graph_('POST', IG_ID + '/media_publish', {creation_id: c.id}, token);
  try {
    const m = graph_('GET', pub.id, {fields: 'permalink'}, token);
    return m.permalink || pub.id;
  } catch (e) { if (e.rateLimit) return pub.id; return pub.id; }
}

function graph_(method, path, params, token) {
  params = Object.assign({}, params, {access_token: token});
  let res;
  if (method === 'GET') {
    const q = Object.keys(params).map(k => k + '=' + encodeURIComponent(params[k])).join('&');
    res = UrlFetchApp.fetch(GV + path + '?' + q, {muteHttpExceptions: true});
  } else {
    res = UrlFetchApp.fetch(GV + path, {method: 'post', payload: params, muteHttpExceptions: true});
  }
  const body = JSON.parse(res.getContentText() || '{}');
  if (body.error) {
    const msg = body.error.message + ' (code ' + body.error.code + ')';
    if (RATE_CODES.indexOf(Number(body.error.code)) >= 0) throw RateLimit_(msg);
    throw new Error(msg);
  }
  // Meta reports app usage in a header; pause early if it is close to the limit.
  try {
    const h = res.getHeaders();
    const u = h['x-app-usage'] || h['X-App-Usage'];
    if (u) {
      const o = JSON.parse(u);
      if (Math.max(o.call_count || 0, o.total_time || 0, o.total_cputime || 0) >= 90) pause_();
    }
  } catch (e) {}
  return body;
}

function dueDate_(d, t) {
  if (!d) return null;
  const ds = (d instanceof Date) ? Utilities.formatDate(d, 'Asia/Kolkata', 'yyyy-MM-dd') : String(d).trim();
  let hh = 0, mm = 0;
  if (t instanceof Date) {
    hh = Number(Utilities.formatDate(t, 'Asia/Kolkata', 'H'));
    mm = Number(Utilities.formatDate(t, 'Asia/Kolkata', 'm'));
  } else if (t) {
    const p = String(t).trim().split(':');
    hh = Number(p[0]); mm = Number(p[1] || 0);
  }
  const iso = ds + 'T' + ('0' + hh).slice(-2) + ':' + ('0' + mm).slice(-2) + ':00+05:30';
  const out = new Date(iso);
  return isNaN(out) ? null : out;
}

function clearPause() { PropertiesService.getScriptProperties().deleteProperty('PAUSE_UNTIL'); }

function installTrigger() {
  ScriptApp.getProjectTriggers().forEach(t => { if (t.getHandlerFunction() === 'publishDue') ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger('publishDue').timeBased().everyMinutes(5).create();
}

function checkToken() {
  CacheService.getScriptCache().remove('PAGE_TOKEN');
  const p = graph_('GET', PAGE_ID, {fields: 'name'}, pageToken_());
  const q = graph_('GET', IG_ID, {fields: 'username'}, pageToken_());
  clearPause();
  PropertiesService.getScriptProperties().deleteProperty('LAST_ALERT');
  health_('OK', 'checkToken: Facebook Page "' + p.name + '" and Instagram @' + q.username + ' reachable');
  Logger.log('Token OK for page: ' + p.name + ' / IG @' + q.username);
}
