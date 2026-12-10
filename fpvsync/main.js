/* FPV Sync panel: asks Premiere for the open sequence, runs fpvsync.py, moves the DVR clips. */
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');

const panelDir = fs.realpathSync(path.dirname(
  decodeURIComponent(location.pathname).replace(/^\/([A-Za-z]:)/, '$1')));
// installed copy: fpvsync.py sits next to the panel; development copy: one folder up
const APP_DIR = fs.existsSync(path.join(panelDir, 'fpvsync.py')) ? panelDir : path.join(panelDir, '..');
const SCRIPT = path.join(APP_DIR, 'fpvsync.py');
const LOG = path.join(APP_DIR, 'panel_log.txt');
let cfg;
function loadConfig() {          // re-read on every click, so config edits apply without reopening
  cfg = { python: 'python', dvr: 'orqa', action: '', lead: 1, prior_window: 30 };
  try { Object.assign(cfg, JSON.parse(fs.readFileSync(path.join(panelDir, 'config.json'), 'utf8'))); } catch (e) {}
  if (cfg.python !== 'python' && !fs.existsSync(cfg.python)) cfg.python = 'python';
}
loadConfig();

function logLine(s) {
  try { fs.appendFileSync(LOG, new Date().toISOString() + '  ' + s + '\n'); } catch (e) {}
}

const $ = (id) => document.getElementById(id);
// the version at the top, from the panel's own manifest (so it can't go out of date)
try {
  const mv = /ExtensionBundleVersion="([^"]+)"/.exec(fs.readFileSync(path.join(panelDir, 'CSXS', 'manifest.xml'), 'utf8'));
  if (mv) $('ver').textContent = 'v' + mv[1].replace(/\.0$/, '');
} catch (e) {}
const evalES = (code, quiet) => new Promise((res) => window.__adobe_cep__.evalScript(code, (out) => {
  if (!quiet) {
    logLine('> ' + code.slice(0, 200));
    logLine('< ' + String(out).slice(0, 2000));
  }
  res(out);
}));
const status = (msg, cls) => {
  $('status').textContent = msg; $('status').className = TONE[cls] || cls || ''; warnLine('');
  // right under the progress bar while it shows (the run's summary first, the files after); else where it was
  const st = $('status'), wl = $('warnline'), pr = $('progress');
  const anchor = pr.hidden ? pr : pr.querySelector('.meta');
  if (st.previousElementSibling !== anchor) { anchor.after(st); st.after(wl); }
};
// a yellow heads-up on its own line under the result (worth knowing, nothing failed)
const warnLine = (msg) => { $('warnline').innerHTML = msg ? WARN_SVG + `<span>${esc(msg)}</span>` : ''; };
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const reEsc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const base = (p) => path.basename(p || '');
// help: the GitHub page, in the default browser (not inside Premiere)
const HELP_URL = 'https://github.com/platy4/fpv-sync';
$('helpbtn').addEventListener('click', () => {
  try {
    if (window.cep && cep.util && cep.util.openURLInDefaultBrowser) { cep.util.openURLInDefaultBrowser(HELP_URL); return; }
  } catch (e) {}
  cp.exec(process.platform === 'darwin' ? `open "${HELP_URL}"` : `start "" "${HELP_URL}"`);
});

// the analysis that's running (a button's run): Stop talks to it.
// First click: a "stop" file tells it to read no more footage and line up what it has.
// Second click: cancel - the analysis is ended and nothing in the sequence changes.
let active = null;
function showStop(on) {
  $('stop').hidden = !on;
  $('stoptxt').textContent = 'Stop';
  $('stop').title = "Stop: line up what's analysed so far";
}
$('stop').addEventListener('click', () => {
  if (!active) return;
  if (active.stop === 0) {
    active.stop = 1;
    try { fs.writeFileSync(path.join(active.dir, 'stop'), '1'); } catch (e) {}
    $('stoptxt').textContent = 'Stopping… click to cancel';
    $('stop').title = 'Click again to cancel everything: nothing in the sequence changes';
    bar(undefined, "Stopping: lining up what's analysed so far");
  } else if (active.stop === 1) {
    active.stop = 2;
    $('stoptxt').textContent = 'Cancelling…';
    cp.exec(`taskkill /pid ${active.child.pid} /T /F`, { windowsHide: true }, () => {});
  }
});

function runPython(job, onLine) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpvsync-'));
  const jobFile = path.join(dir, 'job.json'), outFile = path.join(dir, 'out.json');
  fs.writeFileSync(jobFile, JSON.stringify(job));
  const tracked = !!onLine;
  return new Promise((resolve, reject) => {
    // UTF-8 both ways: Python on Windows would otherwise write its output in the old ANSI code page
    // (a "·" in a progress label turned into "�")
    const child = cp.spawn(cfg.python, ['-u', SCRIPT, '--job', jobFile, outFile],
      { windowsHide: true, env: Object.assign({}, process.env, { PYTHONIOENCODING: 'utf-8' }) });
    if (tracked) { active = { child, dir, stop: 0 }; showStop(true); }
    let err = '', buf = '';
    child.stdout.setEncoding('utf8');            // a character split between two chunks stays whole
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      buf += d;
      const lines = buf.split(/\r?\n/); buf = lines.pop();
      lines.forEach((l) => l && onLine && onLine(l));
    });
    child.stderr.on('data', (d) => { err += d.toString(); });
    child.on('error', (e) => reject(e));
    child.on('close', () => {
      if (tracked) {
        const cancelled = active && active.child === child && active.stop === 2;
        active = null;
        showStop(false);
        drawLive();                         // skip / undo only while the analysis runs
        if (cancelled) return reject(new Error('Cancelled: nothing in the sequence was changed.'));
      }
      if (fs.existsSync(outFile)) return resolve(JSON.parse(fs.readFileSync(outFile, 'utf8')));
      reject(new Error(err || 'no result from fpvsync.py'));
    });
  });
}

function probeSize(file) {
  return new Promise((resolve) => {
    cp.execFile('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height',
      '-of', 'csv=p=0', file], { windowsHide: true }, (err, out) => {
      const m = !err && /(\d+),(\d+)/.exec(out || '');
      resolve(m ? [Number(m[1]), Number(m[2])] : null);
    });
  });
}

const TONE = { move: 'ok', moved: 'ok', 'in sync': 'ok', placed: 'ok', matched: 'ok',
               check: 'warn', 'no match': 'warn', blocked: 'warn', skipped: 'bad', error: 'bad' };
// a run's outcome per file, as the last chip on its row in the live list (no separate results list):
// what happened to it in the sequence, and anything worth a look (blocked, check by eye, why skipped)
function render(rows) {
  const tone = { ok: 'ok', warn: 'warn', bad: 'bad' };
  rows.forEach((r) => {
    if (!r.path || r.why === 'skipped by you') return;       // its row already shows it's skipped
    const t = TONE[r.status] || 'warn';
    const move = r.move_frames !== undefined && r.status === 'moved'
      ? ` ${r.move_frames > 0 ? '+' : ''}${r.move_frames} fr` : '';
    let text = r.status + move;
    if (r.status === 'skipped' || r.status === 'blocked' || r.status === 'error') text += ': ' + (r.why || '');
    else if (r.status === 'check') {
      text = 'check by eye';
      const f = live.byPath[r.path];
      if (f) f.checkWhy = CHECK_WHY[r.detail] || r.detail || '';
    }
    if (r.note) text += ' · ' + r.note;
    if (r.status === 'matched' || r.status === 'no match' || r.status === 'not analysed') return;   // already said
    finalChip(r.path, tone[t] || 'warn', text);
  });
  drawLiveNow();
}

async function readSequence(quiet) {
  if (!quiet) status('Reading sequence…');
  const raw = await evalES('fpv_dump()', quiet);
  let seq;
  try { seq = JSON.parse(raw); } catch (e) { throw new Error('Premiere returned: ' + raw); }
  if (seq.error) throw new Error(seq.error);
  return seq;
}

// ---- progress bar: percentage only (how long a session takes can't be told in advance)
const prog = { t0: 0, last: 0, lo: 0, hi: 1 };
const fmt = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
function stage(lo, hi) { Object.assign(prog, { lo, hi }); }
function bar(frac, label) {
  let f = frac === undefined ? prog.last : prog.lo + (prog.hi - prog.lo) * frac;
  f = Math.max(prog.last, Math.min(0.995, f));                // never goes back; 100 % only when done
  prog.last = f;
  $('fill').style.width = `${(f * 100).toFixed(1)}%`;
  $('pct').textContent = `${Math.round(f * 100)}%`;
  if (label !== undefined) $('plabel').innerHTML = label;
}

// ---- live file list + counters, fed by the analysis ("@@files [...]", "@@ev {...}")
const ROLE_NAME = { dvr: 'DVR', hd: 'HD', stick: 'Stickcam', gc: 'Ground cam' };
// ground cams: any number of other cameras synced by sound like the stickcam (a tripod filming the pilot...),
// "gc1", "gc2"... ("gc" in the live lists, where they share one column)
const isGround = (r) => /^gc\d*$/.test(r || '');
const isSound = (r) => r === 'stick' || isGround(r);          // lined up by sound
// a ground cam's number only shows once another number is in use (in the selection or laid out in PiP Layout):
// with just one, it's "Ground cam"
const groundNo = (r) => (typeof pipSet === 'object' && groundNums().some((n) => n !== 1) ? ' ' + r.slice(2) : '');
const roleName = (r) => ROLE_NAME[r] || (isGround(r) ? 'Ground cam' + groundNo(r) : String(r || ''));
const boxName = (r) => ({ hd: 'HD', dvr: 'DVR', stick: 'Stick' })[r] || (isGround(r) ? 'Ground' + groundNo(r) : r);
const live = { files: [], byPath: {}, cur: null, synced: 0, mode: 'build', skip: new Set(), sel: null, curBy: {}, view: null };
function resetLive() {
  Object.assign(live, { files: [], byPath: {}, cur: null, synced: 0, mode: typeof action === 'string' ? action : 'build',
                        skip: new Set(), sel: null, selWas: null, curBy: {}, view: null });
  $('tiles').innerHTML = ''; $('files').innerHTML = ''; $('livebox').hidden = true;
}
function setFiles(list) {
  live.files = list.map((f) => ({ p: f.p, r: f.r, chips: [], done: null }));
  live.byPath = {};
  live.files.forEach((f) => { live.byPath[f.p] = f; });
  // PiP Layout alone: the bar and the line under it say it all, no file list
  $('livebox').hidden = !live.files.length || live.mode === 'place';
  drawLive();
}
function onEvent(e) {
  const f = live.byPath[e.p];
  if (!f) return;
  if (e.c) {
    const old = f.chips.find((c) => c.c === e.c);
    // o: the full path of the file the text names (names repeat across folders: two sessions, two cards)
    if (old) Object.assign(old, { s: e.s, t: e.t, o: e.o }); else f.chips.push({ c: e.c, s: e.s, t: e.t, o: e.o });
    if (e.s === 'run') { live.cur = f.p; live.curBy[f.r] = f.p; bar(undefined); }
  }
  if (e.d) f.done = e.d;
  if (e.d === 'matched') f.chips = f.chips.filter((c) => !(c.c === 'match' && c.s === 'bad'));   // matched after all
  if (e.d === 'skipped') {                                  // its step stopped there: nothing runs on it now
    f.chips = f.chips.filter((c) => c.s !== 'run');
    if (live.cur === f.p) live.cur = null;
    if (e.final) live.skip.add(f.p);                        // the run is over and it was left out
    else if (!live.skip.has(f.p)) { f.done = null; f.chips = []; }  // un-skipped meanwhile: waits to be processed again
  }
  if (e.d === 'part' && /^continues /.test(e.t || '')) { f.head = e.t.slice(10); f.headPath = e.o || null; }
  if (e.d && e.d !== 'skipped' && e.c === null && !live.skip.has(f.p)) {
    f.chips = f.chips.filter((c) => c.s !== 'run');          // processed again after an un-skip
  }
  drawLive();
}
// The base footage: what the other clips sync to (HD; the DVR when there's no HD).
const baseOf = (rows) => (rows.some((f) => f.r === 'hd') ? 'hd' : 'dvr');
// Red only where it cost a clip its sync: a DVR / stickcam clip that ended with no match or unread. A
// step that failed on a clip synced another way (✗ clock, then matched by motion), anything on a base
// clip, and a step still waiting on the outcome are warnings (yellow). Errors from Premiere (the final
// and PiP chips) stay as they are.
function soften(f, c, baseRole) {
  if (c.s !== 'bad' || c.c === 'final' || c.c === 'pip') return c;
  const critical = f.r !== baseRole && (f.done === 'nomatch' || f.done === 'unread');
  return critical ? c : { ...c, s: 'warn' };
}

let drawPending = false;
function drawLive() {                       // at most ~10 redraws a second
  if (drawPending) return;
  drawPending = true;
  setTimeout(() => { drawPending = false; drawLiveNow(); }, 100);
}
const DONE_WORD = { hd: 'takeoff heard', dvr: 'ARMED found', stick: 'lined up', gc: 'lined up' };
const STEP_DONE = (f) => !!f.done || f.chips.some((c) => c.c === 'arm' && c.s && c.s !== 'run');
function lanesHtml(rows0, order) {            // while it runs: each camera's own progress, step and file
  return '<div class="lanes">' + order.map((r) => {
    const fs_ = rows0.filter((f) => f.r === r), done = fs_.filter(STEP_DONE).length, pc = Math.round(100 * done / Math.max(1, fs_.length));
    const cf = live.byPath[live.curBy[r]], run0 = cf && cf.chips.find((c) => c.s === 'run');
    const run = run0 && run0.c === 'more' ? { t: 'listening for the takeoff' } : run0;   // (listening further: same step to you)
    const st = run ? `${esc(run.t.charAt(0).toUpperCase() + run.t.slice(1))} · <b>${esc(base(cf.p).replace(/\.(mp4|mov|avi)(\.mp4)?$/i, ''))}</b>`
      : done >= fs_.length ? 'Done' : live.skip.size && fs_.every((f) => STEP_DONE(f) || live.skip.has(f.p)) ? 'Done' : 'Waiting';
    return `<div class="lane"><span class="nm"><span class="sw ${r}"></span>${roleName(r)}</span><div class="b"><i class="${r}" style="width:${pc}%"></i></div>` +
      `<span class="pc">${done} / ${fs_.length}</span><div class="st">${st}</div></div>`;
  }).join('') + '</div>';
}
function flightsHtml(rows0, baseRole, order, needsCheck) {   // one row per base clip, its partners beside it
  const nm = (p) => esc(base(p).replace(/\.(mp4|mov|avi)(\.mp4)?$/i, ''));
  const plain = (p) => base(p).replace(/\.(mp4|mov|avi)(\.mp4)?$/i, '');
  const names = (f) => {                       // one recording: its file, or all its pieces when it was split
    const ns = piecesOf(f).map((x) => plain(x.p));
    return ns.length > 1 ? `<span class="nm" data-names="${esc(JSON.stringify(ns))}">${esc(ns.join(' + '))}</span>`
      : `<span class="nm">${nm(f.p)}</span>`;
  };
  const others = order.filter((r) => r !== baseRole);
  const cols = `grid-template-columns:22px repeat(${1 + others.length}, minmax(0, 1fr))`;
  const cell = (f, partners) => {
    if (!partners.length) return '<span class="c none">—</span>';
    return partners.map((m) => {
      // only what's matched with what: how it was done is in Files, and what's worth a look in Report
      return `<span class="c" data-p="${esc(m.p)}"><span class="sw ${m.r}"></span>${names(m)}</span>`;
    }).join('');
  };
  const bases = rows0.filter((f) => f.r === baseRole);
  const withMates = bases.map((f) => [f, [...matesOf(f.p)].map((p) => live.byPath[p]).filter(Boolean)]).filter(([, ms]) => ms.length);
  const paired = new Set(withMates.flatMap(([f, ms]) => [f.p, ...ms.map((m) => m.p)]));
  const left = rows0.filter((f) => !paired.has(f.p));
  return `<div class="fhead" style="${cols}"><span></span><span>${roleName(baseRole)}</span>${others.map((r) => `<span>${roleName(r)}</span>`).join('')}</div>` +
    withMates.map(([f, ms], i) => `<div class="frow row${live.sel && (live.sel === f.p || ms.some((m) => m.p === live.sel)) ? ' picked' : ''}" ` +
      `style="${cols}" data-p="${esc(f.p)}"><span class="k">${i + 1}</span>` +
      `<span class="c" data-p="${esc(f.p)}"><span class="sw ${f.r}"></span>${names(f)}</span>` +
      others.map((r) => `<span class="cellwrap">${cell(f, ms.filter((m) => m.r === r))}</span>`).join('') + '</div>').join('') +
    (withMates.length ? '' : '<div class="nothing">Nothing was synced.</div>') +
    (left.length ? `<details class="left"><summary>${left.length} clip${left.length === 1 ? '' : 's'} with nothing synced, left in recording order</summary>` +
      `<div class="names">${left.map((f) => `<span class="${f.r !== baseRole ? 'bad' : ''}" data-p="${esc(f.p)}"><span class="sw ${f.r}"></span>${nm(f.p)}</span>`).join('')}</div></details>` : '');
}
// Report: what went wrong, grouped by problem (each explained once, as its hover card says it), one line per clip.
// Synced but worth a look first, then not synced, then notes on the base clips (nothing was lost there).
// how bad it is: not synced (red), synced but worth a look (yellow), a note on a base clip (grey)
const sevOf = (f, baseRole) => (f.r !== baseRole && (f.done === 'nomatch' || f.done === 'unread') ? 'bad' : f.r === baseRole ? 'info' : 'warn');
function checkHtml(rows0, baseRole, needsCheck) {
  const nm = (p) => esc(base(p).replace(/\.(mp4|mov|avi)(\.mp4)?$/i, ''));
  const items = rows0.filter(needsCheck).map((f) => {
    const sev = sevOf(f, baseRole);
    const cs = f.chips.filter((c) => c.c !== 'more').map((c) => soften(f, c, baseRole));
    const miss = cs.find((x) => /no match|not analysed/.test(x.t || ''));
    const c = (sev === 'bad' && miss) || cs.find((x) => x.c === 'final' && (x.s === 'bad' || x.s === 'warn')) ||
              cs.find((x) => (x.s === 'bad' || x.s === 'warn') && !/no match/.test(x.t || '')) ||
              (cs.some((x) => /check by eye/.test(x.t || '')) ? { c: 'final', s: 'warn', t: 'check by eye' } : { c: 'final', s: sev, t: 'no match' });
    const tt = tipText(f, c) || { title: 'Worth a look', body: '' };
    const failed = cs.filter((x) => x.s === 'bad' && x !== c && !/no match/.test(x.t || '')).map((x) => howShort(String(x.t).split(/\s*[→←]/)[0]));
    const mate = [...matesOf(f.p)].map((p) => nm(p))[0];
    return { f, sev, title: tt.title, body: tt.body, causes: tt.causes, out: tipOutcome(f, c) || '', mate, failed };
  });
  if (!items.length) return '<div class="nothing">Nothing to report: every clip went through cleanly.</div>';
  const TIER = { warn: ['Synced but worth a look', '⚠'], bad: ['Not synced', '✗'], info: ['Notes', 'ⓘ'] };
  let h = '<div class="ck">';
  ['warn', 'bad', 'info'].forEach((s) => {
    const its0 = items.filter((i) => i.sev === s);
    if (!its0.length) return;
    h += `<div class="gh ${s}"><b>${TIER[s][0]}</b> · ${its0.length}</div>`;
    const groups = {};
    its0.forEach((i) => { (groups[i.title] = groups[i.title] || []).push(i); });
    Object.values(groups).sort((a, b) => b.length - a.length).forEach((its) => {
      h += `<div class="pgrp ${s}"><div class="h"><span class="t">${TIER[s][1]} ${esc(its[0].title)}</span>` +
        `<span class="n">${its.length} clip${its.length > 1 ? 's' : ''}</span></div><div class="ex">${esc(its[0].body)}${causesHtml(its[0].causes)}</div>` +
        its.map((i) => `<div class="ln${live.sel === i.f.p ? ' picked' : ''}" data-p="${esc(i.f.p)}" title="Click to show it in the timeline"><span class="nm"><span class="sw ${i.f.r}"></span>` +
          `${nm(i.f.p)}${i.mate ? ` <span class="to">→ ${i.mate}</span>` : ''}</span><span class="rs">` +
          (s === 'bad' ? `${i.failed.length ? esc(i.failed.map((x) => x + ' ✗').join(' · ')) + ' · ' : ''}left in recording order`
            : esc(i.out.replace(/\.$/, ''))) + '</span></div>').join('') + '</div>';
    });
  });
  return h + '</div>';
}
function drawLiveNow() {
  const rows0 = live.files.filter((f) => f.done !== 'part');
  const baseRole0 = baseOf(rows0);
  // "listening further" is the tool's own business (hidden in the list too): it never makes a clip worth a look
  const needsCheck = (f) => f.chips.some((c) => { const s = soften(f, c, baseRole0).s; return c.c !== 'more' && (s === 'warn' || s === 'bad'); }) ||
    f.chips.some((c) => /check by eye/.test(c.t || '')) || (f.r !== baseRole0 && (f.done === 'nomatch' || f.done === 'unread'));
  const corner0 = live.mode === 'place';
  const view = corner0 || prog.running ? 'files' : live.view || 'flights';
  const rows = view === 'check' ? rows0.filter(needsCheck) : rows0;
  const of = (r) => rows.filter((f) => f.r === r);
  const armed = (r) => of(r).filter((f) => f.chips.some((c) => c.c === 'arm' && c.s === 'ok')).length;
  const tile = (v, tot, k, cls, role) => `<div class="tile ${cls || ''}"><div class="v">${v}` +
    (tot !== undefined ? `<small> / ${tot}</small>` : '') + `</div><div class="k">` +
    (role ? `<span class="sw ${role}"></span>` : '') + `${k}</div></div>`;
  // the base footage (what the others sync to) on the far left: HD, or the DVR when there's no HD
  const baseRole = baseRole0;
  const roles = (baseRole === 'hd' ? ['hd', 'stick', 'gc', 'dvr'] : ['dvr', 'stick', 'gc', 'hd']).filter((r) => of(r).length);
  const matched = rows.filter((f) => f.done === 'matched' && f.r !== baseRole).length;
  // only a DVR / stickcam clip left without a match is a failure; a base clip with nothing to sync isn't
  const nomatch = rows.filter((f) => f.done === 'nomatch' && f.r !== baseRole).length;
  const corner = live.mode === 'place';       // DVR in the Corner: no matching, so no counters
  void matched; void nomatch;                  // (the summary line under the bar says these)
  const order0 = (baseRole === 'hd' ? ['hd', 'stick', 'gc', 'dvr'] : ['dvr', 'stick', 'gc', 'hd']).filter((r) => rows0.some((f) => f.r === r));
  const flagged = rows0.filter(needsCheck), nW = flagged.filter((f) => sevOf(f, baseRole) === 'warn').length;
  const nX = flagged.filter((f) => sevOf(f, baseRole) === 'bad').length;
  const repLabel = 'Report' + (nW ? ` · <i class="w">⚠ ${nW}</i>` : '') + (nX ? ` · <i class="x">✗ ${nX}</i>` : '');
  $('tiles').innerHTML = corner ? '' : prog.running ? lanesHtml(rows0, order0)
    : `<div class="vtabs">${[['flights', 'Flights'], ['files', 'Files'], ['check', repLabel]].map(([v, t]) =>
      `<span data-v="${v}" class="${v === view ? 'on' : ''}">${t}</span>`).join('')}</div>`;
  if (view === 'flights') { $('files').innerHTML = flightsHtml(rows0, baseRole, order0, needsCheck); fitNames(); return; }
  if (view === 'check') { $('files').innerHTML = checkHtml(rows0, baseRole, needsCheck); return; }
  const short = (t) => String(t).replace(/\.(mp4|mov|avi)(\.mp4)?/gi, '');
  const chip = (c) => `<span class="chip ${c.s}" data-c="${esc(c.c || '')}" data-t="${esc(c.t || '')}">` +
    `${c.s === 'ok' ? '✓ ' : c.s === 'bad' ? '✗ ' : c.s === 'warn' ? '⚠ ' : ''}${esc(short(chipText(c)))}</span>`;
  // one column per kind of footage (side by side when the panel is wide enough), headed by its
  // "arming detected" count; the file being worked on is highlighted where it is (no scrolling)
  // each row: click it to jump to the clip in the timeline; the skip icon (any file, any time while it
  // runs) leaves it out, and turns into undo to process it again
  const icons = (f, sk) => (prog.running && active && !corner
    ? `<div class="acts">${sk ? `<span class="ib undo" title="Skipped: click to process it again">${ICON_UNDO}</span>`
                              : `<span class="ib skip" title="Skip this clip">${ICON_SKIP}</span>`}</div>` : '');
  $('files').innerHTML = `<div class="cols">` + roles.map((r) => `<div class="col">` +
    (corner ? `<div class="grp"><span class="sw ${r}"></span>${roleName(r)}</div>`
      : tile(armed(r), of(r).length, `${roleName(r)} · ${DONE_WORD[r]}`, '', r)) + of(r).map((f) => {
      const sk = live.skip.has(f.p) || (f.done === 'skipped' && !prog.running);
      // skipped: a step still shown as running says "skipped" instead (it stops on the click)
      // a "listening further" that heard nothing more is the tool's own business: not shown
      const real = f.chips.filter((c) => (c.c !== 'final' || !sk) && !(c.c === 'more' && c.s === 'bad'))
        .map((c) => (sk && c.s === 'run' ? { c: c.c, s: '', t: 'skipped' } : c));
      return `<div class="row${f.p === live.cur && !f.done && !sk ? ' cur' : ''}${sk ? ' skipped' : ''}` +
        `${f.p === live.sel ? ' picked' : ''}" data-p="${esc(f.p)}">` +
        `<div class="n" title="${esc(f.p)}">${esc(base(f.p).replace(/\.(mp4|mov|avi)(\.mp4)?$/i, ''))}</div><div class="chips">` +
        (real.length ? real.map((c) => chip(soften(f, c, baseRole))).join('')
                     : `<span class="chip">${sk || f.done === 'skipped' ? 'skipped' : 'waiting'}</span>`) +
        `</div>${icons(f, sk)}</div>`;
    }).join('') + `</div>`).join('') + `</div>`;
}
// the other way round: one clip selected in the timeline -> its row is outlined and scrolled to
// (only when the selection changes; selecting several clips does nothing)
let selBusy = false;
function rowFor(p) {                          // a split file: its first file's row (by full path; by name for old results)
  let f = live.byPath[p], n = 0;
  while (f && f.done === 'part' && n++ < 50) {
    f = (f.headPath && live.byPath[f.headPath]) ||
        live.files.find((x) => base(x.p) === f.head && path.dirname(x.p) === path.dirname(f.p)) ||
        live.files.find((x) => base(x.p) === f.head);
  }
  return f ? f.p : null;
}
// all the files of one recording (a split one has several), in recording order
const piecesOf = (f) => live.files.filter((x) => x === f || (x.done === 'part' && rowFor(x.p) === f.p));
// names that don't fit their column: as many as fit, then "+ N others"; a tooltip with them all only then
function fitNames() {
  $('files').querySelectorAll('.frow .nm[data-names]').forEach((el) => {
    const ns = JSON.parse(el.dataset.names);
    let k = ns.length;
    for (; k >= 1; k--) {
      const more = ns.length - k;
      el.textContent = ns.slice(0, k).join(' + ') + (more ? ` + ${more} other${more > 1 ? 's' : ''}` : '');
      if (el.scrollWidth <= el.clientWidth + 1) break;
    }
    if (k < ns.length || el.scrollWidth > el.clientWidth + 1) el.title = ns.join(' + ');
    else el.removeAttribute('title');
  });
}
let fitTimer = null;
window.addEventListener('resize', () => { clearTimeout(fitTimer); fitTimer = setTimeout(fitNames, 120); });
async function followSelection() {
  if (document.hidden || !live.files.length || selBusy) return;
  selBusy = true;                                     // one question to Premiere at a time
  let p;
  try { p = String(await evalES('fpv_selOne()', true)); } finally { selBusy = false; }
  if (p === live.selWas) return;                      // (a new run resets it: what's selected shows again)
  live.selWas = p;
  const r = p ? rowFor(p) : null;
  if (r === live.sel) return;
  live.sel = r;
  drawLiveNow();
  // its line in any view: its own row (Files), the flight it's part of (Flights), its line (Report)
  const el = r && ($('files').querySelector('.row.picked, .ln.picked') ||
    [...$('files').querySelectorAll('.row, .ln')].find((x) => x.dataset.p === r));
  if (el) el.scrollIntoView({ block: 'center', behavior: 'smooth' });
}
setInterval(followSelection, 1000);
const ICON_SKIP = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M5 5l9 7-9 7zM16 5h3v14h-3z"/></svg>';
// the crop and rotation toggles of a camera in PiP Layout
// the width box's mark: a two-way arrow (the box is a width, in % of the frame's)
const ICON_WIDTH = '<svg class="wi" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12h18M7 8l-4 4 4 4M17 8l4 4-4 4"/></svg>';
const ICON_CROP = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M6 2v14a2 2 0 0 0 2 2h14"/><path d="M18 22V8a2 2 0 0 0-2-2H2"/></svg>';
// in front of the folder names under each camera (so they read as folders, not as a camera nickname)
const ICON_FOLDER = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M3 6h6l2 2h10v11H3z"/></svg>';
const ICON_SPK = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 9h4l5-4v14l-5-4H4z"/><path d="M16.5 8.5a5 5 0 0 1 0 7M19 6a8.5 8.5 0 0 1 0 12"/></svg>';
const ICON_MUTE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 9h4l5-4v14l-5-4H4z"/><path d="M17 9l5 6M22 9l-5 6"/></svg>';
const ICON_REVERT = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/></svg>';
const ICON_UNDO = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M9 14L4 9l5-5"/><path d="M4 9h10a6 6 0 0 1 0 12h-3"/></svg>';
// the analysis reads skip.json (in its job folder) whenever it changes
function writeSkip() {
  if (!active) return;
  try { fs.writeFileSync(path.join(active.dir, 'skip.json'), JSON.stringify([...live.skip])); } catch (e) {}
}
async function showInTimeline(p) {
  const out = String(await evalES(`fpv_show(${JSON.stringify(p)})`));
  if (out === 'missing') status(`${base(p)} isn't in the sequence right now.`, 'blocked');
}
// How a flight was synced, as the analysis names it -> a short label for the chips and cards
const HOW_SHORT = {
  clock: 'clock', motion: 'motion', order: 'file order', sound: 'sound', 'goggles mic': 'goggles mic',
  're-armed': 'clock, re-armed', 'clock, re-armed': 'clock, re-armed', 'clock, re-armed (motion)': 'clock + motion, re-armed',
  'clock, no prop sound': 'clock + motion', 'clock, no ARMED (motion)': 'clock + motion', 'clock (motion)': 'clock + motion',
  'motion only': 'motion', 'clock, same DVR': 'clock, 2nd flight in the DVR', 'mic sound': 'goggles mic', 'mic sound only': 'goggles mic',
  mic: 'goggles mic',
};
const howShort = (h) => HOW_SHORT[String(h || '').trim()] || String(h || '').trim();
// the ones synced on weaker evidence ("check by eye"): why, in plain words
const CHECK_WHY = {
  'clock, no ARMED (motion)': "This DVR clip never shows ARMED, so its takeoff couldn't set the sync to the frame. " +
    'The clocks placed it and the motion lined it up.',
  'motion only': 'The HD clip has no prop sound, so this flight was lined up from the motion alone.',
  order: 'Nothing else worked, so it was paired by file order only: it may not even be the right flight.',
};
// a "how → file" chip in short words ("clock, no ARMED (motion) → GOPR5202" -> "clock + motion → GOPR5202")
const chipText = (c) => (/→/.test(c.t || '') && c.s === 'ok'
  ? c.t.replace(/^(.*?)\s*→\s*/, (m, how) => `${howShort(how)} → `) : c.t);

// ---- hover card on a warning / failed / grey chip: what happened, the usual causes, and how this clip
// ended up (from its other chips and its outcome)
const shortName = (t) => String(t).replace(/\.(mp4|mov|avi)(\.mp4)?/gi, '');
// { title, body: what happened, causes: [usual causes] (optional) } for a chip, or null (no card)
function tipText(f, c) {
  const t = String(c.t || ''), dvr = f.r === 'dvr', stick = isSound(f.r), word = f.r === 'gc' ? 'ground cam' : 'stickcam';
  if (c.c === 'clock') {
    return { title: "Clocks didn't line up", body: "This DVR clip's recording time and the HD footage's don't agree with " +
      'the other flights of this session.',
      causes: ["The goggles' or the camera's clock was reset (firmware update, dead RTC)",
               'A clock was changed mid-session'] };
  }
  if (c.c === 'motion') {
    return { title: "Motion didn't match", body: "The movement in this DVR clip didn't clearly match any HD clip's.",
      causes: ["The HD clip of this flight isn't in the selection", 'A very short or very calm flight'] };
  }
  if (/no ARMED/.test(t)) {
    return { title: 'No ARMED found', body: "FPV Sync couldn't find Betaflight's ARMED message in this DVR clip's OSD.",
      causes: ['The recording started after arming', 'The goggles recorded with no quad plugged',
               "An OSD font other than Betaflight's stock “Default”"] };
  }
  if (/no props/.test(t)) {
    const mic = "The camera's mic is off or covered (ND filter, case, tape)";
    return c.c === 'props'
      ? { title: 'No props heard', body: 'The HD clip under this DVR clip has no motors spinning up near its start.',
          causes: ['The HD clip starts mid-flight', mic, 'Loud wind or other parasitic sound'] }
      : { title: 'No props heard', body: "No motors spinning up in the first 45 s of this HD clip's sound.",
          causes: ['The clip starts mid-flight (a split file)', mic, 'Loud wind or other parasitic sound'] };
  }
  if (/no sound match/.test(t)) {
    return { title: "Sound didn't line up", body: `This ${word} clip's sound doesn't match the start of any HD recording` +
      (f.r === 'gc' ? ' or the stickcam.' : '.'),
      causes: ['No HD camera was recording at that time', "The HD camera's mic was off or covered",
               'Loud wind or other parasitic sound'] };
  }
  if (/no HD clip under it/.test(t)) {
    return { title: 'No HD clip under it', body: `Sync lines a ${word} clip up with the HD clip it sits over in the ` +
      "timeline, and there's none under this one. Drop it roughly over its HD clip first." };
  }
  if (/no HD at that time/.test(t)) {
    return { title: 'No HD at that time', body: `The ${word}'s clock (proven right on other clips) says no HD camera was ` +
      "recording then, so there's nothing to sync it to." };
  }
  if (/not analysed/.test(t)) return { title: 'Not analysed', body: 'The run was stopped before this clip was read.' };
  if (t === 'no DVR') {
    return { title: 'No DVR for this clip', body: 'No DVR or stickcam in the selection was recording at the same time as ' +
      "this HD clip, so there's nothing to sync to it. That's normal for flights the goggles didn't record." };
  }
  if (t === 'no stickcam') {
    return { title: 'No stickcam for this clip', body: "No stickcam clip's sound lined up with this DVR clip's goggles mic, " +
      'or this clip has no mic sound. It is the main picture here, so nothing failed.' };
  }
  if (/^no match/.test(t)) {
    if (dvr) {
      return { title: 'Not matched', body: 'None of the signals worked for this DVR clip: no ARMED and prop start that fit ' +
        "together, the clocks didn't place it, and its motion didn't clearly match an HD clip.",
        causes: ['No HD camera recorded this flight (another quad, a battery that ran out)', "Its HD clip isn't in the selection"] };
    }
    return { title: 'Not matched', body: stick ? `This ${word} clip's sound didn't line up with any HD recording.`
                                               : 'Nothing could pair this clip with another.' };
  }
  if (c.c === 'pip') return { title: "PiP layout didn't apply", body: 'Premiere said: ' + t };
  if (t === 'check by eye') {
    return { title: 'Check it by eye', body: (f.checkWhy ? f.checkWhy + ' ' : 'It was synced on weaker evidence. ') +
      'Usually right, but take a quick look in the timeline.' };
  }
  if (/^skipped: /.test(t)) return { title: 'Skipped', body: t.slice(9) };
  if (/^blocked: /.test(t)) return { title: 'Not moved', body: t.slice(9) };
  if (/^error: /.test(t)) return { title: 'Error', body: t.slice(7) };
  return null;
}
const causesHtml = (cs) => (cs && cs.length
  ? `<div class="k">Usual causes</div><ul>${cs.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : '');
function tipOutcome(f, c) {                   // the last line: how this clip ended up
  if (prog.running && !f.done) return '';
  // the last one that worked: a clip moved to another flight later (its goggles mic) ends up with that one
  const ok = [...f.chips].reverse().find((x) => x !== c && x.s === 'ok' && /[→←]/.test(x.t || ''));
  if (f.done === 'matched' || (ok && f.done !== 'nomatch')) {
    if (!ok) return 'Synced.';
    const t = shortName(ok.t), m = /^(.*?)\s*→\s*(.+)$/.exec(t), other = m ? m[2] : t.replace(/^←\s*/, '');
    const how = m ? ` (${howShort(m[1])})` : '';
    // "anyway" only after a step that went wrong; a check-by-eye clip is simply synced, on weaker evidence
    return `Synced${(c.s === 'warn' || c.s === 'bad') && c.t !== 'check by eye' ? ' anyway' : ''} with ${other}${how}.`;
  }
  if (f.done === 'nomatch') return 'Not synced: left in recording order. Line it up by hand.';
  if (f.done === 'alone') return f.r === 'hd' ? 'Left as it is, in recording order.' : 'Left as it is: it is the main picture.';
  if (f.done === 'unread') return 'Placed in recording order. Run again to analyse it.';
  if (f.done === 'skipped') return 'Skipped by you: placed in recording order.';
  return '';
}
const tipEl = document.createElement('div');
tipEl.className = 'tip';
tipEl.hidden = true;
document.body.appendChild(tipEl);
let tipFor = null;
function hideTip() { tipEl.hidden = true; tipFor = null; }
function showTip(chipEl) {
  if (chipEl === tipFor) return;
  const row = chipEl.closest('[data-p]'), f = row && live.byPath[row.dataset.p];
  const cls = chipEl.classList.contains('bad') ? 'bad' : chipEl.classList.contains('warn') ? 'warn' : '';
  if (!f || chipEl.classList.contains('ok') || chipEl.classList.contains('run')) { hideTip(); return; }
  const c = f.chips.find((x) => (x.c || '') === chipEl.dataset.c && String(x.t || '') === chipEl.dataset.t) ||
            { c: chipEl.dataset.c, t: chipEl.dataset.t, s: cls };
  const txt = tipText(f, c);
  if (!txt) { hideTip(); return; }
  const out = tipOutcome(f, Object.assign({}, c, { s: cls || c.s }));
  tipEl.innerHTML = `<div class="t ${cls}">${cls === 'bad' ? '✗ ' : cls === 'warn' ? '⚠ ' : ''}${esc(txt.title)}</div>` +
    `<div>${esc(txt.body)}</div>` + causesHtml(txt.causes) + (out ? `<div class="o">${esc(out)}</div>` : '');
  tipEl.hidden = false;
  tipFor = chipEl;
  const r = chipEl.getBoundingClientRect(), w = tipEl.offsetWidth, h = tipEl.offsetHeight;
  const left = Math.max(6, Math.min(r.left - 14, document.documentElement.clientWidth - w - 6));
  const below = r.bottom + 8 + h < window.innerHeight || r.top - 8 - h < 0;   // above when there's no room below
  tipEl.classList.toggle('up', !below);
  tipEl.style.left = `${left + window.scrollX}px`;
  tipEl.style.top = `${(below ? r.bottom + 8 : r.top - 8 - h) + window.scrollY}px`;
  tipEl.style.setProperty('--ax', `${Math.max(8, Math.min(w - 18, r.left - left + 8))}px`);
}
// ---- hovering a file also tints the file(s) it was matched with: its chips say "clock → DJI_0002.MP4",
// "← ORQA2534.MP4", "sound → DJI_0006.MP4"... (a split file's parts all point to its first row)
function matesOf(p) {
  const byBase = {};
  live.files.forEach((f) => { byBase[base(f.p)] = f.p; });
  const out = new Set();
  // a clip's "→" chips: only its last one that worked counts (matched by motion, then moved to another flight
  // by its goggles mic: the first one is stale); "←" chips on the base clip all count (several partners)
  const lastTo = (f) => [...f.chips].reverse().find((c) => /→/.test(c.t || '') && c.s !== 'bad' && c.s !== 'run');
  live.files.forEach((f) => { const lt = lastTo(f); f.chips.forEach((c) => {
    if (/→/.test(c.t || '') && c !== lt) return;
    const m = /[→←]\s*(.+?)\s*$/.exec(c.t || ''), t = m && ((c.o && live.byPath[c.o] && c.o) || byBase[m[1]]);
    if (!t) return;
    const a = rowFor(f.p) || f.p, b = rowFor(t) || t;
    if (a === p && b !== p) out.add(b);
    if (b === p && a !== p) out.add(a);
  }); });
  return out;
}
let mateRow = null;
function showMates(row) {
  if (row === mateRow) return;
  mateRow = row;
  $('files').querySelectorAll('.row.mate').forEach((x) => x.classList.remove('mate'));
  if (!row) return;
  const ms = matesOf(row.dataset.p);
  $('files').querySelectorAll('.row').forEach((x) => { if (ms.has(x.dataset.p)) x.classList.add('mate'); });
}
$('files').addEventListener('mouseover', (e) => {
  const ch = e.target.closest('.chip');
  if (ch) showTip(ch); else hideTip();
  showMates(e.target.closest('.row'));
});
$('files').addEventListener('mouseleave', () => { hideTip(); showMates(null); });
window.addEventListener('scroll', hideTip, true);

$('tiles').addEventListener('click', (e) => {
  const t = e.target.closest('.vtabs span');
  if (!t) return;
  live.view = t.dataset.v;
  drawLiveNow();
});
$('files').addEventListener('click', (e) => {
  if (e.target.closest('summary')) return;
  const row = e.target.closest('[data-p]');
  if (!row) return;
  const p = row.dataset.p;
  if (e.target.closest('.ib.skip, .ib.undo')) {
    if (live.skip.has(p)) {
      live.skip.delete(p);
      const f = live.byPath[p];
      if (f && f.done === 'skipped') { f.done = null; f.chips = []; }    // back to waiting: processed again later
    } else live.skip.add(p);
    writeSkip();
    drawLiveNow();
    return;
  }
  showInTimeline(p);
});
// the run's last word on a file, as one more chip (what the old results list said)
function finalChip(p, s, t, key = 'final') {
  const f = live.byPath[p];
  if (!f) return;
  const old = f.chips.find((c) => c.c === key);
  if (old) Object.assign(old, { s, t }); else f.chips.push({ c: key, s, t });
}
function onPython(line) {
  try {                                       // a line that can't be read is logged, not fatal
    if (line.startsWith('@@files ')) return setFiles(JSON.parse(line.slice(8)));
    if (line.startsWith('@@ev ')) return onEvent(JSON.parse(line.slice(5)));
  } catch (e) { logLine('unreadable line from the analysis: ' + line.slice(0, 300)); return; }
  const m = /^@@ ([\d.]+) (-?\d+) (.*)$/.exec(line);     // "@@ 0.4231 312 HD DJI_0011.MP4"
  if (m && live.files.length && live.mode !== 'place' && /^(Listening|Finding ARMED|Checking a split|Reading)/.test(m[3])) {
    bar(Number(m[1]), 'Reading the footage');               // which file each camera is on: its lane
  } else if (m) bar(Number(m[1]), esc(m[3]).replace(/ · ([^·]+)$/, ' · <b>$1</b>'));   // the file after the last "·" in bold
}

async function busy(fn) {
  loadConfig();
  $('sync').disabled = $('place').disabled = $('build').disabled = true;
  $('log').textContent = ''; status('');
  Object.assign(prog, { t0: Date.now(), lo: 0, hi: 1, last: 0, running: true, stopped: false });
  $('camgo').disabled = true;                                  // the camera list is locked while it runs
  closeRoleMenu();
  document.querySelectorAll('#camlist button.role, #pipbox input, #pipbox button.mode').forEach((s_) => { s_.disabled = true; });
  resetLive();
  $('progress').hidden = false;
  $('progress').className = '';
  $('ready').innerHTML = '';                                    // (what's ready comes back with the next selection read)
  bar(0, 'Starting…');
  const tick = () => { $('ptime').textContent = ' · ' + fmt((Date.now() - prog.t0) / 1000); };   // elapsed only
  tick();
  const timer = setInterval(tick, 1000);
  let ok = false;
  try { await fn(); ok = true; } catch (e) { status(e.message, 'error'); }
  finally {
    clearInterval(timer);
    $('ptime').textContent = '';
    prog.running = false;
    // the run is over: nothing on the list is still working (a step shown as running would be stuck there)
    live.files.forEach((f) => { f.chips = f.chips.filter((c) => c.s !== 'run'); });
    showStop(false);
    $('sync').disabled = $('place').disabled = $('build').disabled = false;
    live.cur = null; drawLiveNow();
    cams.sig = null; refreshCams(true);                         // the selection has changed: read it again
    if (ok) {
      $('fill').style.width = '100%'; $('pct').textContent = '100%'; $('progress').className = 'done';
      $('plabel').textContent = (prog.stopped ? 'Stopped early · done in ' : 'Done in ') + fmt((Date.now() - prog.t0) / 1000);
    }
    else { $('progress').className = 'failed'; $('plabel').textContent = 'Stopped'; }
  }
}

// ---- actions: the three buttons are a menu (the picked one is blue); Start is the only way to run one.
const ACTIONS = {
  build: { start: 'Start matching', short: 'Select your footage, check the cameras below, then Start.',
    help: 'Select your HD, DVR and stickcam footage in the timeline (Ctrl+A for everything), set what each camera ' +
          'is below, then Start. Flights are matched, synced and laid out in recording order where the selection ' +
          "was; clips you didn't select are never changed." },
  sync: { start: 'Start syncing', short: 'Place each DVR or stickcam clip roughly over its HD footage, select them, then Start.',
    help: 'Place each DVR and stickcam clip roughly over its HD footage, select them in the timeline, set what each ' +
          "camera is below, then Start. Each clip is synced to the HD footage it overlaps; clips you didn't select " +
          'are never changed.' },
  place: { start: 'Start PiP layout', short: 'Select the clips, set the layout below, then Start.',
    help: 'Select the clips in the timeline, set what each camera is below, then Start. Each DVR and stickcam ' +
          "clip is resized and moved as set below; clips you didn't select are never changed." },
};
let action = 'build';

// ---- cameras: which footage is DVR, HD or stickcam. The list shows the cameras in the selection (from the
// files' metadata, one row per camera and resolution) and follows the selection in Premiere. The user sets
// each one's role, which is remembered for that camera; nothing is guessed (a new camera starts on "Choose…").
// ground cams number themselves: the dropdown lists the ones cameras in the selection use, plus one spare (the
// lowest free number). Pick the spare and the next one shows up; nothing on a number any more and it's gone.
function usedGround() {
  const ns = new Set();
  Object.values(typeof cams === 'object' ? rolesNow() : {}).forEach((r) => { if (isGround(r) && r.length > 2) ns.add(Number(r.slice(2))); });
  return [...ns].filter((n) => n > 0).sort((a, b) => a - b);
}
function groundNums() {                       // PiP Layout rows: in the selection, or laid out (kept for later runs)
  const ns = new Set(usedGround());
  Object.keys(pipSet.lay || {}).forEach((k) => { if (isGround(k) && k.length > 2 && pipSet.lay[k].mode !== 'unchanged') ns.add(Number(k.slice(2))); });
  return [...ns].sort((a, b) => a - b);
}
function roleMenu() {                          // [[value, label] | '-'] for the role dropdown
  const used = usedGround();
  let spare = 1;
  while (used.includes(spare)) spare++;
  const gs = used.concat(spare).sort((a, b) => a - b);
  return [['dvr', 'DVR'], ['hd', 'HD'], ['stick', 'Stickcam'], '-'].concat(gs.map((n) => ['gc' + n, n === spare && used.length ? 'Ground cam ' + n : roleName('gc' + n)]), ['-', ['leave', 'None']]);
}
const ICON_CHEV = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"/></svg>';
// the role dropdown (drawn by hand: Premiere's panels can't style a native one)
// Native-like: opens on mouse down, and a press, drag and release on an item picks it in one gesture (a plain
// click works too); arrow keys + Enter; the menu goes and the label changes at once, the redraw after that frame.
// The same menu for a PiP row's layout (Fill frame / Fit frame / Free, then None on its own at the bottom, as
// in the role menu).
const rm = { el: null, btn: null, key: null, t0: 0 };
const DD_SEL = '#camlist button.role, #pipbox button.mode';
const MODE_MENU = [['fill', 'Fill frame'], ['fit', 'Fit frame'], ['width', 'Free'], '-', ['unchanged', 'None']];
function openRoleMenu(btn) {
  closeRoleMenu();
  const isMode = btn.classList.contains('mode');
  const key = isMode ? btn.dataset.kind : cams.groups[Number(btn.dataset.k)].key;
  const cur = isMode ? pipSet.lay[key].mode : rolesNow()[key];
  const m = document.createElement('div');
  m.className = 'rmenu';
  m.innerHTML = (isMode ? MODE_MENU : roleMenu()).map((o) => (o === '-' ? '<i class="sep"></i>'
    : `<a data-v="${o[0]}" class="${o[0] === cur ? 'on hot' : ''}">${o[1]}</a>`)).join('');
  document.body.appendChild(m);
  const r = btn.getBoundingClientRect(), h = m.offsetHeight;
  m.style.minWidth = r.width + 'px';
  m.style.left = Math.max(4, Math.min(r.left, innerWidth - m.offsetWidth - 4)) + 'px';
  m.style.top = (r.bottom + 2 + h > innerHeight && r.top - 2 - h > 0 ? r.top - 2 - h : r.bottom + 2) + 'px';   // flips up near the bottom
  btn.classList.add('open');
  Object.assign(rm, { el: m, btn, key, t0: Date.now() });
  m.addEventListener('mouseover', (e) => { const a_ = e.target.closest('a[data-v]'); if (a_) hotItem(a_); });
  m.addEventListener('mouseup', (e) => { const a_ = e.target.closest('a[data-v]'); if (a_) pickRole(a_.dataset.v); });
}
function hotItem(a_) {
  rm.el.querySelectorAll('a.hot').forEach((x) => x.classList.remove('hot'));
  a_.classList.add('hot');
}
function pickRole(v) {
  const btn = rm.btn, key = rm.key;
  closeRoleMenu();
  if (btn && btn.classList.contains('mode')) {           // a PiP row's layout: edited by hand, the preset is "(modified)"
    const L = pipSet.lay[key];
    if (!L || L.mode === v) return;
    L.mode = v;
    delete L.pullFrom;
    if (pipSet.preset.name) pipSet.preset.changed = true;
    pipUi.del = false;
    btn.querySelector('span').textContent = MODE_NAME[v];
    requestAnimationFrame(() => setTimeout(() => { savePip(); drawPip(); readyCheck(); }, 0));
    return;
  }
  if (!btn || rolesNow()[key] === v) return;
  cams.chosen[key] = v;
  btn.className = 'role ' + (isGround(v) ? 'gc' : v);             // the label now, the rest after this frame
  btn.querySelector('span').textContent = v === 'leave' ? 'None' : roleName(v);
  requestAnimationFrame(() => setTimeout(drawPicker, 0));          // the sound button and PiP rows follow the role
}
function closeRoleMenu() {
  if (rm.el) rm.el.remove();
  if (rm.btn) rm.btn.classList.remove('open');
  Object.assign(rm, { el: null, btn: null, key: null });
}
// a press on the button opens it (a second press closes it); a release on the button right after keeps it open
document.addEventListener('mousedown', (e) => {
  const b = e.target.closest(DD_SEL);
  if (b && !b.disabled && e.button === 0) {
    e.preventDefault();
    if (rm.btn === b) closeRoleMenu(); else openRoleMenu(b);
    return;
  }
  if (!e.target.closest('.rmenu')) closeRoleMenu();
});
document.addEventListener('keydown', (e) => {
  if (!rm.el) {
    const b = document.activeElement && document.activeElement.closest && document.activeElement.closest(DD_SEL);
    if (b && ['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(e.key)) { e.preventDefault(); openRoleMenu(b); }
    return;
  }
  const items = [...rm.el.querySelectorAll('a[data-v]')], at = items.findIndex((x) => x.classList.contains('hot'));
  if (e.key === 'Escape') { e.preventDefault(); closeRoleMenu(); }
  else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    hotItem(items[(at + (e.key === 'ArrowDown' ? 1 : items.length - 1) + (at < 0 && e.key === 'ArrowUp' ? 1 : 0)) % items.length]);
  } else if ((e.key === 'Enter' || e.key === ' ') && at >= 0) { e.preventDefault(); pickRole(items[at].dataset.v); }
});
window.addEventListener('resize', closeRoleMenu);
document.addEventListener('scroll', (e) => { if (!rm.el || !rm.el.contains(e.target)) closeRoleMenu(); }, true);
const EMPTY_MSG = 'Select the clips in the timeline (Ctrl+A for everything).';
const cams = { groups: [], ctx: null, sig: null, busy: false, again: false, startAfter: false, chosen: {}, note: '' };

function rolesNow() {                       // { camera key: role } as the list shows it
  return Object.fromEntries(cams.groups.map((g) => [g.key, cams.chosen[g.key] || g.role || '']));
}
// Every DVR file goes to the analysis as a possible goggles-mic recording: it checks each file's sound and
// uses it only where there is a mic (an external mic can be on for some flights and not others). The sound
// buttons only decide what stays in the timeline.
function micPaths() {
  const roles = rolesNow();
  return cams.groups.filter((g) => roles[g.key] === 'dvr').flatMap((g) => g.paths || []);
}
// the files whose sound you removed from the timeline (any camera with a role)
function mutedPaths() {
  const roles = rolesNow();
  return cams.groups.filter((g) => (['hd', 'dvr'].includes(roles[g.key]) || isSound(roles[g.key])) && !audioKept(g.key))
    .flatMap((g) => g.paths || []);
}
function roleOfPath() {                     // { file: role } for the files in the selection
  const roles = rolesNow(), out = {};
  cams.groups.forEach((g) => (g.paths || []).forEach((p) => { out[p] = roles[g.key]; }));
  return out;
}
// What would make a run pointless or fail, checked before Start (style A: the reason under the button,
// the control to change outlined). A heads-up that doesn't block shows the same way, Start stays on.
const env = { ok: null, msg: '' };            // Python + ffmpeg, checked once when the panel opens
const WARN_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M12 3l10 18H2z"/><path d="M12 10v5M12 18v.5"/></svg>';
const INFO_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7.5v.5"/></svg>';
const plural = (k, w) => `${k} ${w}${k === 1 ? '' : 's'}`;
function overlapsHD(ctx, R) {                 // Sync: a stickcam or DVR clip sits over some HD footage
  const role = {};
  cams.groups.forEach((g) => (g.paths || []).forEach((p) => { role[p] = R[g.key]; }));
  const clips = (ctx.video || []).filter((c) => ctx.paths.includes(c.path));
  const hd = clips.filter((c) => role[c.path] === 'hd');
  return clips.some((c) => (role[c.path] === 'dvr' || isSound(role[c.path])) &&
    hd.some((x) => Math.min(x.end, c.end) > Math.max(x.start, c.start)));
}
function startCheck() {
  const R = rolesNow(), groups = cams.groups, ctx = cams.ctx;
  const roles = Object.values(R);
  const kinds = new Set(roles.filter((v) => v && v !== 'none'));
  const sound = [...kinds].some(isSound);        // a stickcam or a ground cam
  const of = (v) => groups.map((g, k) => [g, k]).filter(([g]) => R[g.key] === v);
  const fix = [];
  const block = (text, ...f) => ({ why: text, fix: fix.concat(...f) });
  if (env.ok === false) return block(`Python or ffmpeg isn't working: run install.bat again, then restart Premiere. (${env.msg})`);
  if (!roles.length) return { why: '', fix };
  if (roles.some((v) => !v)) return block('Choose what each camera is.', groups.map((g, k) => (R[g.key] ? null : 'sel' + k)).filter(Boolean));
  const offline = (ctx ? ctx.paths : []).filter((p) => !fs.existsSync(p));
  if (offline.length) {
    return block(`${plural(offline.length, 'clip')} offline (${offline.slice(0, 3).map(base).join(', ')}` +
      `${offline.length > 3 ? '…' : ''}): reconnect the media in Premiere first.`);
  }
  if (action === 'place') {
    return [...kinds].some((kd) => laid(kd)) ? { why: '', fix }
      : block('Nothing to lay out: select the HD, stickcam or DVR clips.');
  }
  if ((ctx ? ctx.nsel : 0) < 2) {
    return block("Only 1 clip selected: there's nothing to sync it with. Select its HD, stickcam or DVR footage too (Ctrl+A for everything).");
  }
  const ofSound = groups.map((g, k) => [g, k]).filter(([g]) => isSound(R[g.key]));
  const silent = ofSound.filter(([g]) => g.noaudio && g.noaudio >= g.clips);
  if (silent.length) {
    return block(`The ${roleName(R[silent[0][0].key]).toLowerCase()} (${silent[0][0].name}) has no sound track, so it can't be synced. Set it to None.`,
      silent.map(([, k]) => 'sel' + k));
  }
  if (!kinds.has('hd')) {
    if (action === 'build' && kinds.has('dvr') && sound) {
      return { why: '', fix, note: "No HD camera: each stickcam clip is lined up with its DVR by the goggles' mic only " +
        '(goggles without a mic are skipped).' };
    }
    if (action === 'sync') return block('Sync needs HD footage: select the HD clips under your stickcam or DVR clips too.');
    return block('No HD camera: select your HD footage too, or set a camera to HD below (the stickcam and DVR are synced to it).', groups.map((g, k) => 'sel' + k));
  }
  if (!kinds.has('dvr') && !sound) {
    return block('Only HD footage selected: select the stickcam or DVR clips too.');
  }
  if (action === 'sync' && ctx && !overlapsHD(ctx, R)) {
    return block('Nothing to sync: drop each stickcam or DVR clip roughly over its HD footage first.');
  }
  const notes = [];                           // heads-ups: Start stays on
  of('hd').forEach(([g]) => {
    if (g.noaudio) notes.push(`${plural(g.noaudio, 'HD clip')} (${g.name}) ${g.noaudio === 1 ? 'has' : 'have'} no sound track ` +
      '(stabilised exports?): the props can\'t be heard, so those flights are matched by clock and motion only.');
  });
  ofSound.forEach(([g]) => {
    if (g.noaudio) notes.push(`${plural(g.noaudio, roleName(R[g.key]).toLowerCase().replace(/ \d+$/, '') + ' clip')} ${g.noaudio === 1 ? 'has' : 'have'} no sound track: ` +
      `${g.noaudio === 1 ? 'it' : 'they'} can't be lined up.`);
  });
  return { why: '', fix, note: notes.join(' ') };
}
function readyCheck() {
  const c = startCheck();
  if (c.openPip && !pipSet.open && !prog.running && typeof drawPip === 'function') { pipSet.open = true; drawPip(); }
  const roles = Object.values(rolesNow());
  $('camgo').disabled = prog.running || !roles.length || !!c.why;
  $('camgo').title = !roles.length ? EMPTY_MSG : c.why || '';
  const R_ = rolesNow(), cnt = { dvr: 0, hd: 0, stick: 0, gc: 0 };
  cams.groups.forEach((g) => { const r = isGround(R_[g.key]) ? 'gc' : R_[g.key]; if (cnt[r] !== undefined) cnt[r] += g.clips; });
  const have = [['dvr', 'DVR'], ['hd', 'HD'], ['stick', 'stickcam'], ['gc', 'ground cam']].filter(([k]) => cnt[k]).map(([k, n]) => `${cnt[k]} ${n}`);
  const listed = have.length > 1 ? have.slice(0, -1).join(', ') + ' and ' + have[have.length - 1] : have.join('');
  $('ready').innerHTML = prog.running ? '' : !roles.length ? esc(EMPTY_MSG) : c.why ? ''
    : `<b>Ready</b> · ${esc(listed)} clip${have.length === 1 && (cnt.dvr + cnt.hd + cnt.stick + cnt.gc) === 1 ? '' : 's'}`;
  const text = c.why || c.note || '';
  $('camwhy').innerHTML = text ? `<div class="bwhy${c.why ? '' : ' note'}">${c.why ? WARN_SVG : INFO_SVG}<span>${esc(text)}</span></div>` : '';
  document.querySelectorAll('#camlist .fixme').forEach((el) => el.classList.remove('fixme'));
  if (!prog.running) {
    (c.fix || []).forEach((f) => {
      const el = document.querySelector(f.startsWith('snd') ? `#camlist button.snd[data-k="${f.slice(3)}"]`
        : f.startsWith('mode') ? `#pipbox button.mode[data-kind="${f.slice(4)}"]`       // a PiP row's layout
        : `#camlist button.role[data-k="${f.slice(3)}"]`);
      if (el) el.classList.add('fixme');
    });
  }
}
function drawPicker() {
  if (!cams.groups.length) {
    $('camlist').innerHTML = `<div class="empty"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor"
      stroke-width="2" stroke-linecap="round"><path d="M4 4l7 16 2.5-6.5L20 11z"/></svg><div><b>${esc(cams.note || EMPTY_MSG)}</b>
      <span>The cameras in the selection show up here.</span></div></div>`;
  } else {
    const roles = rolesNow();
    $('camlist').innerHTML = cams.groups.map((g, k) => {
      const role = roles[g.key];
      return `<div class="cam"><span class="nm"><b>${esc(g.name)}</b>
      <span class="sub">${g.clips} clip${g.clips === 1 ? '' : 's'} · ${esc(g.formats.join(', '))}</span>
      <span class="why" title="The folder${g.folders.length === 1 ? '' : 's'} these clips are in">${ICON_FOLDER}${esc(g.folders.join(', '))}${g.known ? '' : ' · <i>new camera</i>'}</span></span>
      ${['hd', 'dvr'].includes(role) || isSound(role) ? `<button class="snd ico${audioKept(g.key) ? '' : ' off'}" data-k="${k}"${prog.running ? ' disabled' : ''}
        title="${audioKept(g.key) ? "Sound kept in the timeline: click to take it out" : "Sound removed from the timeline: click to keep it"}">` +
        `${audioKept(g.key) ? ICON_SPK : ICON_MUTE}</button>` : ''}
      <button class="role ${isGround(role) ? 'gc' : role || 'none'}" data-k="${k}"${prog.running ? ' disabled' : ''}>` +
      `<span>${role ? esc(role === 'leave' ? 'None' : roleName(role)) : 'Choose…'}</span>${ICON_CHEV}</button></div>`;
    }).join('');
    $('camlist').querySelectorAll('button.snd').forEach((b) => b.addEventListener('click', () => {
      const key = cams.groups[Number(b.dataset.k)].key;
      pipSet.audio[key] = !audioKept(key);
      savePip();
      drawPicker();
    }));
  }
  if (typeof drawPip === 'function') drawPip();
  readyCheck();                               // after the PiP box: its rows can be what's outlined
}
// still images (logos, title cards): never part of a run, and left where they are in the timeline
const IMAGE_RE = '\\.(png|jpe?g|tiff?|psd|bmp|gif|webp|exr|dpx)$';
const isImage = (p) => new RegExp(IMAGE_RE, 'i').test(p || '');
// the files whose cameras matter for the picked action: the selection (Sync: and the clips it overlaps)
async function collect() {
  const seq = await readSequence(true);
  const video = seq.clips.filter((c) => c.kind === 'video' && c.path && !isImage(c.path));
  const sel = video.filter((c) => c.selected);
  const files = action === 'sync'
    ? video.filter((c) => sel.some((s) => Math.min(s.end, c.end) > Math.max(s.start, c.start)))
    : sel;
  return { seq, paths: sel.length ? [...new Set(files.map((c) => c.path))] : [], nsel: sel.length, sel, video };
}
// re-read the cameras when the selection changed (checked every 1.5 s), or right away (force)
async function refreshCams(force) {
  if (prog.running || document.hidden) return;
  if (cams.busy) { if (force) cams.again = true; return; }
  cams.busy = true;
  let changed = false;                       // redraw only then (a redraw would cut a drag or a width being typed)
  try {
    const sig = String(await evalES('fpv_selSig()', true));
    if (!force && sig === cams.sig) return;
    changed = true;
    cams.sig = sig;
    const c = await collect();
    autoPreset(c.seq);                         // the sequence's shape picks its preset (16:9 / 9:16)
    const r = c.paths.length ? await runPython({ mode: 'cameras', paths: c.paths, dvr: cfg.dvr }) : { groups: [] };
    if (r.error) throw new Error(r.error);
    Object.assign(cams, { groups: r.groups, ctx: c, note: '' });
  } catch (e) {
    changed = true;
    logLine('cameras: ' + e.message);
    Object.assign(cams, { groups: [], ctx: null, sig: null,
      note: /sequence/i.test(e.message) ? 'Open a sequence, then select the clips in the timeline.' : '' });
  } finally {
    cams.busy = false;
    if (changed) { drawPicker(); cropEditorClips(); }
    if (cams.again) { cams.again = false; refreshCams(true); }
    else if (cams.startAfter) { cams.startAfter = false; if (!$('camgo').disabled) $('camgo').click(); }
  }
}
setInterval(() => refreshCams(false), 1500);

// ---- PiP Layout: what each camera becomes in the sequence (left as it is, filling or fitting the frame, or a
// width in px at one of 9 spots, dragged in the preview) and its crop on the four sides. One set of settings
// for the PiP Layout action and the tickbox in Match & Sync / Sync, saved next to the panel, with presets:
// named layouts loaded in one go (e.g. "Corner", "Centre big"). Presets keep widths relative to the
// sequence, so a 4K preset works in 1080p; one made for another shape (9:16 in 16:9) says so when loaded.
// (Presets, the Fill / Fit modes and the four-side crop follow Marvv90's pull request #2.)
const SETTINGS_FILE = path.join(APP_DIR, 'panel_settings.json');
const ANCHORS = { tl: [0, 0], tc: [0.5, 0], tr: [1, 0], ml: [0, 0.5], c: [0.5, 0.5], mr: [1, 0.5],
                  bl: [0, 1], bc: [0.5, 1], br: [1, 1] };
const ANCHOR_NAME = { tl: 'Top-left', tc: 'Top-centre', tr: 'Top-right', ml: 'Middle-left', c: 'Centre',
                      mr: 'Middle-right', bl: 'Bottom-left', bc: 'Bottom-centre', br: 'Bottom-right', free: 'Custom' };
const BASE_KINDS = ['hd', 'stick', 'dvr'];                  // listed in this order, the ground cams after them
const GROUND_LAY = { mode: 'unchanged', at: 'tr', width: null, crop: null };
const defLay = (k) => DEFAULT_LAY[k] || GROUND_LAY;
function layKinds() {
  const gs = groundNums().map((n) => 'gc' + n);
  gs.forEach((k) => { if (!pipSet.lay[k]) pipSet.lay[k] = copyOf(GROUND_LAY); });
  return BASE_KINDS.concat(gs);
}
const MODES = [['unchanged', 'None'], ['fill', 'Fill frame'], ['fit', 'Fit frame'], ['width', 'Free']];   // Free: placed and sized by hand (its width in px)
const MODE_NAME = Object.fromEntries(MODES);
// width null: the default (DVR: pip.dvr_width px; stickcam: as wide as the DVR; HD: the frame's width);
// crop null: the default (none; the DVR: pip.crop_top / crop_right in config.json, 0 unless set there)
const DEFAULT_LAY = { hd: { mode: 'fill', at: 'c', width: null, crop: null },
                      stick: { mode: 'width', at: 'bc', width: null, crop: { t: 12, r: 0, b: 12, l: 0 } },
                      dvr: { mode: 'width', at: 'br', width: null, crop: null, lock: true } };
const copyOf = (o) => JSON.parse(JSON.stringify(o));
const pipSet = { on: { build: true, sync: true }, audio: {}, lay: copyOf(DEFAULT_LAY), cropOpt: {}, seen: {},
                 presets: {}, preset: { name: 'Default', changed: false }, lastBy: {}, open: true };   // open: unfolded (all 3 tabs)
try {
  const saved = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')).pip || {};
  ['on', 'audio', 'presets', 'preset', 'cropOpt', 'seen', 'lastBy'].forEach((k) => Object.assign(pipSet[k], saved[k] || {}));
  if (typeof saved.open === 'boolean') pipSet.open = saved.open;
  if (Array.isArray(saved.layFor)) pipSet.layFor = saved.layFor;   // the sequence size its px widths are measured on
  if (saved.lay) layKinds().forEach((k) => {
    Object.assign(pipSet.lay[k], saved.lay[k] || {});
    if (saved.lay[k] && !saved.lay[k].lock) delete pipSet.lay[k].lock;   // unticked stays unticked (Default ticks the DVR's)
  });
  else ['dvr', 'stick'].forEach((k) => {     // settings from before the layouts: a spot and a width
    if (!saved[k]) return;
    Object.assign(pipSet.lay[k], { at: saved[k].at || pipSet.lay[k].at, width: saved[k].width || null });
    if (pipSet.lay[k].at !== DEFAULT_LAY[k].at || pipSet.lay[k].width) pipSet.preset.changed = true;   // not quite Default
  });
} catch (e) {}
const pipUi = { saveAs: false, del: false, msg: '', menu: false };   // the preset bar's state (not saved)
// sound in the timeline, per camera: what you set, else kept for HD and stickcam, removed for the DVR
const audioKept = (key) => (key in pipSet.audio ? pipSet.audio[key] !== false : rolesNow()[key] !== 'dvr');
function savePip() { try { fs.writeFileSync(SETTINGS_FILE, JSON.stringify({ pip: pipSet }, null, 1)); } catch (e) {} }
const pipCfg = () => Object.assign({ dvr_width: 480, crop_top: 0, crop_right: 0, dvr_size_fallback: [1280, 960] }, cfg.pip || {});
// pixel size of the selection's camera with that role; with none selected, the last one seen (remembered, so the
// preview keeps its shapes when the clips are deselected), else a guess
function srcSize(kind) {
  const roles = rolesNow();
  const g = cams.groups.find((x) => roles[x.key] === kind && x.size && x.size[0] && x.size[1]);
  if (g) {
    const was = pipSet.seen[kind];
    if (!was || was[0] !== g.size[0] || was[1] !== g.size[1]) { pipSet.seen[kind] = [g.size[0], g.size[1]]; savePip(); }
    return g.size;
  }
  if (pipSet.seen[kind]) return pipSet.seen[kind];
  return kind === 'dvr' ? pipCfg().dvr_size_fallback : kind === 'hd' ? [3840, 2160] : [1920, 1080];
}
// the same on-screen width whatever the DVR's resolution: dvr_width px on a 1920 px wide frame, in proportion on others
const dvrDefault = (W) => Math.round(pipCfg().dvr_width * (W || (pipSet.layFor && pipSet.layFor[0]) || 1920) / 1920);
const laid = (kind) => !!pipSet.lay[kind] && pipSet.lay[kind].mode !== 'unchanged';
function cropOf(kind, raw, size) {           // { t, r, b, l } in % of the clip (raw: as set, before the tilt check;
                                             // size: the clip's own [w, h], else the camera's usual size)
  const c0 = pipSet.lay[kind].crop, pc = pipCfg();
  const c = c0 ? Object.assign({ t: 0, r: 0, b: 0, l: 0 }, c0)
    : kind === 'dvr' ? { t: pc.crop_top, r: pc.crop_right, b: 0, l: 0 } : { t: 0, r: 0, b: 0, l: 0 };
  const deg = raw ? 0 : tiltOf(kind);
  if (!deg) return c;
  // tilted: the window is kept inside the turned picture (never an empty corner), whatever set the crop
  const L = pipSet.lay[kind], q = ((Math.round((Number(L.rot) || 0) / 90) % 4) + 4) % 4, [w, h] = size || srcSize(kind);
  return toOwn(cropFit(toScreen(c, q), q % 2 ? h : w, q % 2 ? w : h, deg), q);
}
// ---- fine tilt (a crooked stickcam): the picture turns by a few degrees inside its own frame (in Premiere a
// Transform effect before the Crop), then the crop cuts a straight window out of it. That window has to stay
// inside the turned picture, or its empty corners would show: it shrinks around its centre (its shape kept) until
// it fits, so the picture is zoomed in instead.
const TILT_MAX = 45;
const tiltOf = (kind) => { const L = pipSet.lay[kind]; return L.mode === 'unchanged' ? 0 : Number(L.tilt) || 0; };
// c: a crop as the picture shows (%, quarter turns done), on a picture aw x ah px; deg: the tilt (clockwise)
function cropInside(c, aw, ah, deg) {
  if (!deg) return true;
  const a = deg * Math.PI / 180, cs = Math.cos(a), sn = Math.sin(a), e = 1e-6;
  const xs = [c.l / 100 * aw - aw / 2, (1 - c.r / 100) * aw - aw / 2], ys = [c.t / 100 * ah - ah / 2, (1 - c.b / 100) * ah - ah / 2];
  return xs.every((x) => ys.every((y) => Math.abs(x * cs + y * sn) <= aw / 2 + e && Math.abs(-x * sn + y * cs) <= ah / 2 + e));
}
function cropFit(c, aw, ah, deg) {
  if (cropInside(c, aw, ah, deg)) return c;
  const w = 100 - c.l - c.r, h = 100 - c.t - c.b;
  let cx = c.l + w / 2, cy = c.t + h / 2;
  const at = (f) => ({ t: cy - h * f / 2, r: 100 - cx - w * f / 2, b: 100 - cy - h * f / 2, l: cx - w * f / 2 });
  if (!cropInside(at(0.001), aw, ah, deg)) { cx = 50; cy = 50; }   // its centre off the picture: back to the middle
  let lo = 0, hi = 1;
  for (let k = 0; k < 40; k++) { const m = (lo + hi) / 2; if (cropInside(at(m), aw, ah, deg)) lo = m; else hi = m; }
  return at(lo);
}
// a width as the panel shows it: % of the frame's width, to 0.1 (84.2, 50)
const pctOf = (px, W) => String(Math.round(px / W * 1000) / 10);
function widthOf(kind, W) {                  // on-screen width in px (Width mode), before the crop
  const v = pipSet.lay[kind].width;
  if (v) return v;
  if (kind === 'dvr') return dvrDefault(W);
  if (isSound(kind)) return pipSet.lay.dvr.mode === 'width' ? widthOf('dvr', W) : dvrDefault(W);
  return W;
}
// Where a clip of w x h px goes in a W x H frame: the scale (1 = 100 %), the centre x / y (Premiere's
// Position), its size on screen vw x vh, the crop and the visible rectangle vis [left, top, width, height].
// A spot puts the visible part (after the crop) flush with the frame's edges. The preview and Premiere both
// use it.
function placement(kind, w, h, W, H, at) {
  const L = pipSet.lay[kind], mode = L.mode;
  const deg = mode === 'unchanged' ? 0 : Number(L.rot) || 0, q = ((Math.round(deg / 90) % 4) + 4) % 4;
  const W0 = q % 2 ? h : w, H0 = q % 2 ? w : h;            // the clip as it shows, turned
  const c = mode === 'unchanged' ? { t: 0, r: 0, b: 0, l: 0 } : cropOf(kind, false, [w, h]);
  // Fill / Fit work on what's left after the crop: that part fills / fits the frame exactly (Width: the px are
  // the clip's width before the crop)
  const cs = toScreen(c, q), keepX = Math.max(0.02, 1 - (cs.l + cs.r) / 100), keepY = Math.max(0.02, 1 - (cs.t + cs.b) / 100);
  // Width and tilted: the window the tilt shrank (to stay inside the turned picture) is zoomed back up, so the box
  // is as big as its crop says and only the picture zooms in (it snapped short of its targets: 530 px for 539)
  const raw = mode === 'width' && tiltOf(kind) ? toScreen(cropOf(kind, true), q) : null;
  const tz = raw ? keepX / Math.max(0.02, 1 - (raw.l + raw.r) / 100) : 1;
  const sc = mode === 'fill' ? Math.max(W / (W0 * keepX), H / (H0 * keepY))
    : mode === 'width' ? widthOf(kind, W) / W0 / tz : Math.min(W / (W0 * keepX), H / (H0 * keepY));
  const vw = sc * W0, vh = sc * H0;
  // the crop is on the clip's own sides (Premiere crops before it turns the clip): on screen they turn with it
  const own = [c.t / 100 * sc * h, c.r / 100 * sc * w, c.b / 100 * sc * h, c.l / 100 * sc * w];
  const [mT, mR, mB, mL] = [0, 1, 2, 3].map((i) => own[(i - q + 4) % 4]);
  const spot = mode === 'unchanged' ? 'c' : at || L.at;
  const [fx, fy] = ANCHORS[spot] || ANCHORS.c;
  const free = spot === 'free' && L.pos;      // anywhere (Magnet): the visible part's centre is at pos
  const x = free ? L.pos[0] * W + (mR - mL) / 2 : fx === 0 ? vw / 2 - mL : fx === 1 ? W - vw / 2 + mR : W / 2 + (mR - mL) / 2;
  const y = free ? L.pos[1] * H + (mB - mT) / 2 : fy === 0 ? vh / 2 - mT : fy === 1 ? H - vh / 2 + mB : H / 2 + (mB - mT) / 2;
  return { sc, x, y, vw, vh, deg, q, crop: c, m: [mT, mR, mB, mL], tilt: mode === 'unchanged' ? 0 : tiltOf(kind),
           vis: [x - vw / 2 + mL, y - vh / 2 + mT, vw - mL - mR, vh - mT - mB] };
}
// For Premiere: the visible window put on whole pixels, the way Premiere really draws it (measured with
// tests/crop_probe.py and checked frame by frame with tests/pip_pixel_check.py):
// - its Crop cuts whole source pixels (each side rounded, .5 up), so the panel sends whole pixels itself and
//   places the picture around them (a 37.3 % crop of a 720-line DVR, 268.56 lines, was drawn 0.8 px off);
// - an edge inside the frame goes to the NEAREST whole pixel (never always outward: two shots that touch, or
//   overlap by a hair, would then overlap by up to 2 px and the lower one lose a row under the other); an edge
//   within a pixel of the frame's border goes to the border (a layout 1919 px high left a black row);
// - a crop edge is a soft pixel (Premiere scales after it crops): on the frame's border it was blended with
//   black (a dark line), so a cropped side there shows BORDER_PAD px more, past the border;
// - an axis with one edge inside the frame gets it exactly (the other side runs off the frame); one with both
//   inside gets the scale that puts a whole number of source pixels on it (well under 1 % off the layout's);
//   with both axes like that the pair of whole numbers that fits best is used (a fraction of a pixel left);
// - a tilted clip's crops are rounded up, never down, and the part of the window inside the frame is checked
//   against the turned picture (no empty corner); if a corner would show, it's zoomed in a hair and done again.
// p: placement(); w, h: the clip's own size; W, H: the frame.
const BORDER_PAD = 2;
function snapPx(p, w, h, W, H) {
  const [vx, vy, vwid, vhei] = p.vis;
  if (!(vwid > 0 && vhei > 0 && p.sc > 0)) return p;
  const q = p.q || 0, Sx = q % 2 ? h : w, Sy = q % 2 ? w : h, deg = p.tilt || 0;
  const box = (a0, a1, L) => {
    let A0 = Math.round(a0), A1 = Math.round(a1);
    if (A0 > 0 && A0 <= 1) A0 = 0;
    if (A1 < L && A1 >= L - 1) A1 = L;
    return [A0, A1, A0 > 0, A1 < L];
  };
  const bx = box(vx, vx + vwid, W), by = box(vy, vy + vhei, H);
  // the crops the layout wants, in source px on the screen's sides (T R B L)
  const c0 = p.m.map((v) => v / p.sc);
  const up = (v) => Math.ceil(v - 1e-6), near = (v) => Math.round(v);
  const rnd = deg ? up : near;
  // one axis: [start crop, end crop, the picture's start on screen] for scale sc (null: the picture can't reach)
  const axis = (S, [A0, A1, in0, in1], ca0, cb0, L, sc) => {
    let ca, cb, P;
    if (in0 && in1) {
      const n = Math.round((A1 - A0) / sc);
      if (deg) {                                   // never less cropped than the tilt needs; any spare split
        const nmax = S - up(ca0) - up(cb0);
        if (n > nmax) return null;
        ca = up(ca0) + Math.floor((nmax - n) / 2);
      } else ca = Math.max(0, Math.min(S - n, near(ca0 + (S - ca0 - cb0 - n) / 2)));
      cb = S - n - ca;
      if (cb < 0) return null;
      P = A0 - ca * sc;
    } else if (in0) {
      ca = rnd(ca0);
      ca = Math.min(ca, Math.floor(S - (L - A0) / sc + 1e-9));        // the picture still reaches the border
      if (ca < 0) return null;
      P = A0 - ca * sc;
      cb = Math.max(0, Math.floor((P + S * sc - L - BORDER_PAD) / sc + 1e-9));
    } else if (in1) {
      cb = rnd(cb0);
      cb = Math.min(cb, Math.floor(S - A1 / sc + 1e-9));
      if (cb < 0) return null;
      P = A1 + cb * sc - S * sc;
      ca = Math.max(0, Math.floor((-P - BORDER_PAD) / sc + 1e-9));
    } else {                                                     // over the whole frame: the picture's centre kept
      P = (A0 + A1) / 2 - ((S - ca0 - cb0) / 2 + ca0) * sc;
      if (P > 0 || P + S * sc < L) return null;
      ca = Math.max(0, Math.floor((-P - BORDER_PAD) / sc + 1e-9));
      cb = Math.max(0, Math.floor((P + S * sc - L - BORDER_PAD) / sc + 1e-9));
    }
    return [ca, cb, P];
  };
  // the scale: the layout's, or the one an axis with both edges inside the frame needs
  const pinned = (S, [A0, A1], ca0, cb0) => {
    const n0 = (A1 - A0) / p.sc;
    return deg ? (A1 - A0) / Math.max(1, S - up(ca0) - up(cb0)) : (A1 - A0) / Math.max(1, Math.round(n0));
  };
  let sc = p.sc;
  const bothX = bx[2] && bx[3], bothY = by[2] && by[3];
  if (bothX && bothY) {
    let best = null;
    const nxMax = deg ? Sx - up(c0[3]) - up(c0[1]) : Infinity, nyMax = deg ? Sy - up(c0[0]) - up(c0[2]) : Infinity;
    for (let d = -3; d <= 3; d++) {
      const nx = Math.min(Math.round((bx[1] - bx[0]) / p.sc), nxMax) + d;
      if (nx < 1 || nx > nxMax) continue;
      const s1 = (bx[1] - bx[0]) / nx, ny = Math.round((by[1] - by[0]) / s1), err = Math.abs(ny * s1 - (by[1] - by[0]));
      if (ny > nyMax) continue;
      const cost = err + Math.abs(s1 / p.sc - 1) * 10;
      if (!best || cost < best[0]) best = [cost, s1];
    }
    sc = best ? best[1] : pinned(Sx, bx, c0[3], c0[1]);
  } else if (bothX) sc = pinned(Sx, bx, c0[3], c0[1]);
  else if (bothY) sc = pinned(Sy, by, c0[0], c0[2]);
  for (let tries = 0; tries < 40; tries++, sc *= 1.001) {
    const ax = axis(Sx, bx, c0[3], c0[1], W, sc), ay = axis(Sy, by, c0[0], c0[2], H, sc);
    if (!ax || !ay) continue;
    let [cl, cr, Px] = ax, [ct, cb, Py] = ay;
    if (bothX && bothY) {                            // the second axis: a fraction of a pixel left, split both ways
      const n = Sy - ct - cb, err = n * sc - (by[1] - by[0]);
      Py -= err / 2;
    }
    if (deg) {                                        // the part inside the frame: no empty corner of the tilt
      const l = Math.max(cl, -Px / sc), r = Math.max(cr, Sx - (W - Px) / sc);
      const t = Math.max(ct, -Py / sc), b = Math.max(cb, Sy - (H - Py) / sc);
      if (!cropInside({ t: t / Sy * 100, r: r / Sx * 100, b: b / Sy * 100, l: l / Sx * 100 }, Sx, Sy, deg)) continue;
    }
    const m = [ct * sc, cr * sc, cb * sc, cl * sc];                        // screen T R B L, px
    const own = [0, 1, 2, 3].map((j) => [ct, cr, cb, cl][(j + q) % 4]);    // back on the clip's sides, source px
    const crop = { t: own[0] / h * 100, r: own[1] / w * 100, b: own[2] / h * 100, l: own[3] / w * 100 };
    const vw = Sx * sc, vh = Sy * sc;
    return { ...p, sc, vw, vh, crop, m, x: Px + vw / 2, y: Py + vh / 2,
             vis: [Px + cl * sc, Py + ct * sc, (Sx - cl - cr) * sc, (Sy - ct - cb) * sc] };
  }
  return p;
}
// ---- presets: { name: { seq: [w, h], lay: { kind: { mode, at, wrel (width / sequence width), crop } } } }
const sameShape = (a, b) => Math.abs(a[0] / a[1] - b[0] / b[1]) < 0.01;
function shapeName([w, h]) {
  const r = w / h, known = [[16 / 9, '16:9'], [9 / 16, '9:16'], [1, '1:1'], [4 / 3, '4:3'], [4 / 5, '4:5'], [21 / 9, '21:9']];
  const k = known.find(([v]) => Math.abs(v - r) < 0.01);
  return k ? k[1] : `${w}×${h}`;
}
function presetFrom(W, H) {
  return { seq: [W, H], lay: Object.fromEntries(layKinds().map((k) => {
    const L = pipSet.lay[k];
    return [k, { mode: L.mode, at: L.at, pos: L.at === 'free' && L.pos ? L.pos.slice() : null,
                 wrel: L.width ? L.width / W : null, crop: L.crop ? copyOf(L.crop) : null,
                 rot: L.rot === undefined ? null : L.rot, tilt: Number(L.tilt) || null, lock: !!L.lock || null }];
  })) };
}
function presetLay(name, W) {                  // the layout a preset gives on a sequence W px wide (null: no such preset)
  const p = pipSet.presets[name];
  if (name !== 'Default' && !p) return null;
  return Object.fromEntries(layKinds().map((k) => {
    const q = p ? p.lay[k] || defLay(k) : defLay(k);
    return [k, { mode: q.mode, at: q.at, pos: q.pos ? q.pos.slice() : null, width: q.wrel ? Math.round(q.wrel * W) : q.width || null,
                 crop: q.crop ? copyOf(q.crop) : null, rot: q.rot === undefined ? null : q.rot, tilt: Number(q.tilt) || null,
                 ...(q.lock ? { lock: true } : {}) }];
  }));
}
function loadPreset(name, W, H) {
  const lay = presetLay(name, W);
  if (!lay) return;
  layKinds().forEach((k) => { pipSet.lay[k] = lay[k]; });
  pipSet.preset = { name, changed: false };
  if (W && H) pipSet.layFor = [W, H];
  notePreset(name);
}
// "(modified)" on this sequence; where the layout is just as the preset gives it, this size is the one its
// px widths are measured on (layFor). Seen on another size it looks edited, so layFor stays where it was
function markChanged(W, H) {
  pipSet.preset.changed = presetChanged(W, H);
  if (!pipSet.preset.changed) pipSet.layFor = [W, H];
}
// the preset last used for each sequence shape (lastBy: { "1.78": "Platy Yt", "0.56": "Reel 9:16" }), so a
// sequence of the other shape gets its own preset back (autoPreset)
const shapeKey = ([w, h]) => (w / h).toFixed(2);
function notePreset(name) {
  const p = pipSet.presets[name];
  if (p && p.seq) pipSet.lastBy[shapeKey(p.seq)] = name;
}
// at panel open and when the sequence changes shape (16:9 <-> 9:16): if the preset in use was made for the
// other shape, quietly load the preset last used for this one (else one made for it); nothing if the
// preset in use has unsaved changes, is Default / not saved, or no preset fits (the shape warning says so)
let shapeWas = null;
// The widths are px of the sequence the layout was set on (layFor). On a sequence of another size they're scaled
// with its width, so the layout looks the same on 1080p and 4K (positions are fractions of the frame already;
// a 1617 px stickcam stayed 1617 px on 4K: half as big)
function fitLayTo(W, H) {
  const F = pipSet.layFor;
  if (F && F[0] === W && F[1] === H) return;
  if (F && F[0] && F[0] !== W) {
    const f = W / F[0];
    Object.values(pipSet.lay).forEach((L) => { if (L && L.width) L.width = Math.round(L.width * f); });
    logLine(`layout: widths scaled x${f.toFixed(3)} (${F[0]}x${F[1]} -> ${W}x${H})`);
  }
  pipSet.layFor = [W, H];
  savePip();
}
function autoPreset(seq) {
  if (!seq || !seq.width || !seq.height || prog.running) return false;
  fitLayTo(seq.width, seq.height);
  const S = [seq.width, seq.height], key = shapeKey(S);
  if (key === shapeWas) return false;
  shapeWas = key;
  const P = pipSet.preset, cur = pipSet.presets[P.name];
  if (cur && cur.seq && !pipSet.lastBy[shapeKey(cur.seq)]) notePreset(P.name);   // settings from before lastBy
  const why = (m) => { logLine(`preset: kept ${P.name || '(not saved)'} on ${seq.width}x${seq.height}: ${m}`); return false; };
  if (!cur || !cur.seq) return why('Default or not saved');
  if (sameShape(cur.seq, S)) return why('made for this shape');
  // edited since loaded? Measured on the sequence the layout was last shown on (its widths are px of that
  // one; measured on another size every width would look edited)
  const F = pipSet.layFor;
  if (F ? presetChanged(F[0], F[1]) : P.changed) return why('it has unsaved changes');
  const fits = (n) => !!(n && pipSet.presets[n] && pipSet.presets[n].seq && sameShape(pipSet.presets[n].seq, S));
  const name = fits(pipSet.lastBy[key]) ? pipSet.lastBy[key]
    : Object.keys(pipSet.presets).sort((a, b) => a.localeCompare(b)).find(fits);
  if (!name) return why('no preset made for this shape');
  loadPreset(name, seq.width, seq.height);
  savePip();
  logLine(`preset: ${P.name} -> ${name} (sequence ${seq.width}x${seq.height})`);
  return true;
}
// "(modified)" is worked out, not remembered: put a box back where it was and the preset is itself again
function presetChanged(W, H) {
  const lay = pipSet.preset.name && presetLay(pipSet.preset.name, W);
  if (!lay) return false;
  H = H || Math.round(W * 9 / 16);
  // what a camera looks like with layout L: where its visible part is, its crop and its turn (None: nothing)
  const look = (kind, L) => {
    if (!L || L.mode === 'unchanged') return null;
    const keep = pipSet.lay[kind];
    pipSet.lay[kind] = L;
    try {
      const [w, h] = srcSize(kind), p = placement(kind, w, h, W, H);
      return { mode: L.mode, rot: Number(L.rot) || 0, tilt: Number(L.tilt) || 0, vis: p.vis, crop: cropOf(kind) };
    } finally { pipSet.lay[kind] = keep; }
  };
  // the same to the eye: snapping rounds edges to whole px and trims a Fit frame crop by hundredths of a %, so a box
  // moved away and back is the preset again, not "(modified)"
  const same = (a, b) => (!a || !b ? a === b : a.mode === b.mode && a.rot === b.rot && Math.abs(a.tilt - b.tilt) < 0.05 &&
    a.vis.every((v, i) => Math.abs(v - b.vis[i]) <= 1.5) && ['t', 'r', 'b', 'l'].every((f) => Math.abs(a.crop[f] - b.crop[f]) <= 0.25));
  return layKinds().some((kd) => !same(look(kd, pipSet.lay[kd]), look(kd, lay[kd])));
}
// ---- stills of each camera's footage, for the Crop & rotate popup (taken with ffmpeg when it opens, cached in
// the temp folder)
const STILL_DIR = path.join(os.tmpdir(), 'fpvsync-stills');
const STILL_AT = [0.2, 0.4, 0.6, 0.8];          // where in a clip the stills are taken ("another frame" steps on)
const stills = {};                              // clip path -> file URL, 'loading', or null (couldn't)
function probeDuration(p) {
  return new Promise((res) => cp.execFile('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', p],
    { windowsHide: true }, (e, out) => res(e ? 0 : Number(String(out).trim()) || 0)));
}
function grabStill(p, t) {                      // a JPEG of the clip at t s (cached), or null
  return new Promise((res) => {
    try { fs.mkdirSync(STILL_DIR, { recursive: true }); } catch (e) {}
    const out = path.join(STILL_DIR, `${base(p).replace(/[^\w.-]/g, '_')}_${fs.existsSync(p) ? fs.statSync(p).size : 0}_${Math.round(t * 10)}.jpg`);
    if (fs.existsSync(out)) return res(out);
    cp.execFile('ffmpeg', ['-v', 'error', '-y', '-ss', t.toFixed(2), '-i', p, '-frames:v', '1', '-vf', 'scale=1280:-2', '-q:v', '3', out],
      { windowsHide: true }, (e) => res(!e && fs.existsSync(out) ? out : null));
  });
}
const fileUrl = (f) => 'file:///' + f.replace(/\\/g, '/');
function cameraPaths(kind) {                    // the selection's clips of the camera(s) with that role
  const roles = rolesNow();
  return cams.groups.filter((g) => roles[g.key] === kind).flatMap((g) => g.paths || []);
}
// the crop on screen (as the clip shows, turned) <-> on the clip's own sides (what Premiere's Crop gets)
const toScreen = (c, q) => { const o = [c.t, c.r, c.b, c.l], s = [0, 1, 2, 3].map((i) => o[(i - q + 4) % 4]); return { t: s[0], r: s[1], b: s[2], l: s[3] }; };
const toOwn = (c, q) => { const s = [c.t, c.r, c.b, c.l], o = [0, 1, 2, 3].map((j) => s[(j + q) % 4]); return { t: o[0], r: o[1], b: o[2], l: o[3] }; };
function crSummary(kind) {                      // what the Crop & rotate button says
  const L = pipSet.lay[kind], parts = [];
  if (L.crop) parts.push('Crop');
  const t = Number(L.tilt) || 0;
  if (Number(L.rot) || t) parts.push((Number(L.rot) ? `${L.rot}°` : '') + (t ? `${Number(L.rot) ? ' ' : ''}${t > 0 ? '+' : '−'}${Math.abs(t).toFixed(1)}°` : ''));
  return parts.join(' · ');
}
function crTip(kind) {                          // the Crop & rotate icon's tooltip: what's set
  const L = pipSet.lay[kind], parts = [], t = Number(L.tilt) || 0;
  if (L.crop) parts.push('cropped');
  if (Number(L.rot)) parts.push(`turned ${L.rot}°`);
  if (t) parts.push(`tilted ${t > 0 ? '+' : '−'}${Math.abs(t).toFixed(1)}°`);
  return `Crop & rotate: ${parts.length ? parts.join(', ') : 'nothing set'}`;
}
let pipMenuClose = false;
// which side of a visible rectangle [l, t, w, h] spans the whole frame: 'w' (as wide: only its top and bottom can
// move), 'h' (as tall: its left and right), or null
let fullSide = () => null;
function drawPip() {
  const box = $('pipbox');
  const noSel = !cams.groups.length;          // nothing selected: still there, to set up the next runs
  const tick = action !== 'place';
  const on = !tick || pipSet.on[action];
  const seq = cams.ctx && cams.ctx.seq;
  const SW = (seq && seq.width) || 1920, SH = (seq && seq.height) || 1080;
  const PW = 236, PH = Math.round(PW * SH / SW), k = PW / SW;
  fullSide = (v) => (Math.abs(v[2] - SW) < 1 ? 'w' : Math.abs(v[3] - SH) < 1 ? 'h' : null);
  const roles = Object.values(rolesNow()), here = (kind) => noSel || roles.includes(kind);
  const dis = prog.running ? ' disabled' : '';
  // folded: closed, or off on this tab (open is one for all 3 tabs and saved; on / off is per tab: a tab where it's
  // off shows it folded, the others as they were left). Folded is the header alone: the
  // preset can still be picked, and a preset made for the other shape still says so; Edit unfolds the editor
  const folded = !pipSet.open || !on;
  // header: the tickbox, the preset in use ("(modified)" once edited), Save when there's something to save, ⋯ menu
  if (pipSet.preset.name && seq) markChanged(SW, SH);
  const P = pipSet.preset, names = Object.keys(pipSet.presets).sort((a, b) => a.localeCompare(b));
  const named = P.name && P.name !== 'Default';
  const optLabel = (n) => esc(n) + (pipSet.presets[n] && !sameShape(pipSet.presets[n].seq, [SW, SH])
    ? ` (${shapeName(pipSet.presets[n].seq)})` : '') + (n === P.name && P.changed ? ' (modified)' : '');
  const menu = pipUi.menu ? '<div class="pmenu">' +
    '<a data-m="saveas">Save as…</a>' + (named ? '<a data-m="rename">Rename…</a><i class="sep"></i>' +
    `<a data-m="delete" class="red">${pipUi.del ? `Click again to delete “${esc(P.name)}”` : `Delete “${esc(P.name)}”`}</a>` : '') +
    '</div>' : '';
  const presetCtl = pipUi.saveAs
    ? `<input id="prename" class="prename" placeholder="${pipUi.saveAs === 'rename' ? 'New name' : 'Name, e.g. Corner'}" value="${
        pipUi.saveAs === 'rename' ? esc(P.name) : ''}"${dis}><button class="pb pri" id="preok"${dis}>${pipUi.saveAs === 'rename' ? 'Rename' : 'Save'}</button>` +
      '<button class="pb" id="precancel">Cancel</button>'
    : `<select id="prepick" title="Preset"${dis}>` + (P.name ? '' : '<option value="" selected disabled>Not saved</option>') +
      ['Default', ...names].map((n) => `<option value="${esc(n)}"${n === P.name ? ' selected' : ''}>${optLabel(n)}</option>`).join('') +
      '</select>' + (P.name && P.changed ? `<button class="pb rev" id="prerevert" title="Back to the saved “${esc(P.name)}”"${dis}>${ICON_REVERT}</button>` : '') +
      (named && P.changed ? `<button class="pb pri" id="presave" title="Keep these changes in “${esc(P.name)}”"${dis}>Save</button>` : '') +
      `<button class="pb more" id="premenu" title="Save as, rename, delete"${dis}>⋯</button>${menu}`;
  const head = `<div class="phead">` + (tick ? `<label><input type="checkbox" id="pipon"${on ? ' checked' : ''}${dis}>PiP Layout</label>`
    : '<span class="ptitle">PiP Layout</span>') + `<div class="pre">${presetCtl}</div>` +
    (folded ? `<button class="pb fold" id="pipedit"${dis || (on ? ' title="Edit the layout"'
      : ' disabled title="Tick PiP Layout to edit it"')}>Edit ▾</button>`
      : `<button class="pb fold" id="pipfold" title="Fold to one line">▴</button>`) + '</div>';
  const ap = pipSet.presets[P.name];
  const warn = ap && !sameShape(ap.seq, [SW, SH])
    ? `“${P.name}” was made for a ${shapeName(ap.seq)} sequence and this one is ${shapeName([SW, SH])}: sizes and spots may look off.` : '';
  // one line per camera: what it becomes, its width, Keep shape, and Crop & rotate (an icon: blue when something's set, the tooltip says what)
  const rows = layKinds().filter((kind) => !isGround(kind) || here(kind) || laid(kind)).map((kind) => {
    const L = pipSet.lay[kind], off = !here(kind), un = L.mode === 'unchanged';
    const [sw0, sh0] = srcSize(kind), p = placement(kind, sw0, sh0, SW, SH), sum = un ? '' : crSummary(kind);
    return `<div class="crow lay${off ? ' off' : ''}"${off ? ' title="Not in this selection: set it up for later runs"' : ''}><div class="l1"><span class="who"><span class="sw ${kind}"></span>${roleName(kind)}</span>` +
      `<button class="mode${un ? ' un' : ''}" data-kind="${kind}"${dis}><span>${MODE_NAME[L.mode]}</span>${ICON_CHEV}</button>` +
      (L.mode === 'width' ? `<span class="num" title="Width in % of the frame's width (${Math.round(p.vw)} px on this ${SW} px wide sequence): type it, or drag a corner of the box in the preview. The same % on 1080p and 4K">` +
        `${ICON_WIDTH}<input class="w" data-kind="${kind}" value="${pctOf(p.vw, SW)}"${dis}><em>%</em></span>`
        // Fill / Fit frame / None: the frame decides the size; an empty spot, so Keep shape lines up on every row
        : '<span class="wslot"></span>') +
      (L.mode === 'width' || L.mode === 'fit' ? `<label class="keep" title="${L.mode === 'fit'
        ? 'Ticked: its sides can’t be pulled in the preview (they would crop the clip)'
        : 'Ticked: it only grows / shrinks from its corners. Unticked: its sides can be pulled too (they crop the clip)'}">` +
        `<input type="checkbox" class="keepck" data-kind="${kind}"${L.lock ? ' checked' : ''}${dis}>Keep shape</label>` : '') +

      `<button class="crbtn${sum ? ' on' : ''}" data-kind="${kind}" title="${un ? 'Crop & rotate: choose a layout for this camera first'
        : crTip(kind)}"${dis || (un ? ' disabled' : '')}>${ICON_CROP}</button>` +
      '</div></div>';
  });
  // a box in the preview on whole screen pixels (each edge rounded on its own, so two boxes that touch still do):
  // at fractions of a pixel its border and its handles were rounded apart, and jumped a pixel as it moved
  const onPx = ([l, t, w, h]) => {
    const r = (v) => Math.round(v * (window.devicePixelRatio || 1)) / (window.devicePixelRatio || 1), L0 = r(l), T0 = r(t);
    return [L0, T0, r(l + w) - L0, r(t + h) - T0];
  };
  const SIDE_ROOM = 36;                        // preview px: two corner handles plus a side handle with some air
  const rect = (kind, at) => {                // the visible part of a box in the preview
    const [sw0, sh0] = srcSize(kind);
    return placement(kind, sw0, sh0, SW, SH, at).vis.map((v) => v * k);
  };
  // the preview: each camera's visible part, where and how big it will be (turned)
  const boxes = layKinds().filter((kind) => laid(kind)).map((kind) => {     // HD first: it lies underneath; None: no box
    const [sw0, sh0] = srcSize(kind), p = placement(kind, sw0, sh0, SW, SH);
    const [l, t, w, h] = onPx(p.vis.map((v) => v * k)), off = !here(kind), fixed = !laid(kind), L = pipSet.lay[kind];
    const fa = L.mode === 'fit' ? fullSide(p.vis) : null;
    // Free: corners scale it (its shape kept), sides crop it like Fit frame; Fit frame: its two free sides (all four
    // when it fills the frame), pulled as far as the frame (past its picture: zoomed in, the other two sides cropped).
    // its row's Keep shape ticked: corners only
    const lk = !!L.lock;
    // a side's handle only where the side has room for it between the corners (a small box: corners only, so it
    // can always be pulled bigger again); corners last, on top
    const room = (x) => ((x === 't' || x === 'b') ? w : h) >= SIDE_ROOM;
    const hs = (fixed || prog.running ? [] : L.mode === 'width' ? (lk ? [] : ['t', 'b', 'l', 'r']).concat(['tl', 'tr', 'bl', 'br'])
      : lk ? [] : fa === 'w' ? ['t', 'b'].concat(Math.abs(p.vis[3] - SH) < 1 ? ['l', 'r'] : []) : fa === 'h' ? ['l', 'r'] : []).filter((x) => x.length === 2 || room(x));
    return `<div class="pip ${kind}${off ? ' off' : ''}${fixed ? ' fixed' : ''}" data-kind="${kind}" ` +
      `style="left:${l}px;top:${t}px;width:${w}px;height:${h}px"><span>` +           // just the name: the dashed edge says
      `${boxName(kind)}</span>` +                     // "not in selection", its row the turn
      hs.map((x) => `<i class="hd_ h-${x}" data-h="${x}"></i>`).join('') + '</div>';
  });
  if (folded) {
    box.className = 'pipbox folded' + (on ? '' : ' off');
    box.innerHTML = head + (on && warn ? `<div class="pipwarn">${WARN_SVG}<span>${esc(warn)}</span></div>` : '');
  } else {
  // opened with Edit while PiP is off: the settings show (dimmed) so they can be set up before ticking it
  box.className = 'pipbox' + (on ? '' : ' offopen');   // (PiP Layout: the same frame, no tickbox)
  box.innerHTML = head + '<div class="body">' +
    (warn ? `<div class="pipwarn">${WARN_SVG}<span>${esc(warn)}</span></div>` : '') +
    `<div class="pipgrid"><div class="piprows">${rows.join('')}</div>` +
    `<div class="pcol"><div class="preview" id="pipprev" title="Drag a box to move it, a corner or a side to resize it: it snaps to the frame and the other cameras (hold Alt to place it freely)" style="width:${PW}px;height:${PH}px">${boxes.join('')}</div>` +
    `<div class="pipnote" id="pipnote">${esc(pipUi.msg || `${SW}×${SH}`)}</div></div></div>` +
    (noSel ? '<div class="pipnote">Nothing selected: set the layout up for your next runs.</div>' : '') + '</div>';
  }
  pipUi.msg = '';
  if ($('pipedit')) $('pipedit').addEventListener('click', () => { pipSet.open = true; savePip(); drawPip(); });
  if ($('pipfold')) $('pipfold').addEventListener('click', () => { pipSet.open = false; savePip(); drawPip(); });
  if (tick) $('pipon').addEventListener('change', (e) => { pipSet.on[action] = e.target.checked; savePip(); drawPip(); readyCheck(); });
  const edited = () => {                      // a change by hand: the preset in use is "(modified)"
    if (pipSet.preset.name) pipSet.preset.changed = true;
    pipUi.del = false;
    savePip(); drawPip(); readyCheck();
  };
  // the names as wide as the widest one ("Ground cam 2"), so every row's menu, width and Keep shape line up
  const whos = [...box.querySelectorAll('.crow.lay .who')], whoW = Math.max(0, ...whos.map((e) => e.offsetWidth));
  if (whoW) whos.forEach((e) => { e.style.flexBasis = whoW + 'px'; });
  box.querySelectorAll('input.w').forEach((inp) => inp.addEventListener('change', () => {
    // typed in % of the frame's width; kept as px of this sequence (scaled with it on another size: fitLayTo)
    const v = Math.round(Number(String(inp.value).replace(',', '.').replace('%', '')) / 100 * SW), kind = inp.dataset.kind;
    if (v > 0) pipSet.lay[kind].width = kind === 'dvr' && v === dvrDefault() ? null : v;   // the default stays "default"
    edited();
  }));
  box.querySelectorAll('input.keepck').forEach((b) => b.addEventListener('change', () => {
    const L = pipSet.lay[b.dataset.kind];
    if (b.checked) L.lock = true; else delete L.lock;   // how the box is handled, not how it looks: not "(modified)"
    savePip(); drawPip();
  }));
  box.querySelectorAll('button.crbtn').forEach((b) => b.addEventListener('click', () => openCropEditor(b.dataset.kind)));
  // presets
  const say = (m) => { pipUi.msg = m; pipUi.menu = false; savePip(); drawPip(); readyCheck(); };
  if (pipUi.saveAs) {
    const ok = () => {
      const name = $('prename').value.trim();
      if (!name) return say('Type a name for the preset first.');
      if (name.toLowerCase() === 'default') return say('“Default” is built in: pick another name.');
      if (pipUi.saveAs === 'rename') {
        const old = P.name;
        if (name !== old) {
          pipSet.presets[name] = pipSet.presets[old];
          delete pipSet.presets[old];
          pipSet.preset.name = name;
          Object.keys(pipSet.lastBy).forEach((k) => { if (pipSet.lastBy[k] === old) pipSet.lastBy[k] = name; });
        }
        pipUi.saveAs = false;
        return say(`Renamed to “${name}”.`);
      }
      const had = !!pipSet.presets[name];
      pipSet.presets[name] = presetFrom(SW, SH);
      pipSet.preset = { name, changed: false };
      notePreset(name);
      pipUi.saveAs = false;
      say(had ? `Preset “${name}” replaced.` : `Saved as “${name}”.`);
    };
    $('preok').addEventListener('click', ok);
    $('precancel').addEventListener('click', () => { pipUi.saveAs = false; drawPip(); });
    $('prename').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') ok();
      if (e.key === 'Escape') { pipUi.saveAs = false; drawPip(); }
    });
    $('prename').focus();
  } else {
    $('prepick').addEventListener('change', (e) => {
      loadPreset(e.target.value, SW, SH);
      pipUi.del = false;
      say(`Preset “${e.target.value}” loaded.`);
    });
    if ($('prerevert')) $('prerevert').addEventListener('click', () => {   // every camera back as the preset has it
      loadPreset(P.name, SW, SH);
      pipUi.del = false;
      say(`Back to “${P.name}”.`);
    });
    if ($('presave')) $('presave').addEventListener('click', () => {
      pipSet.presets[P.name] = presetFrom(SW, SH);
      pipSet.preset.changed = false;
      notePreset(P.name);
      say(`Saved in “${P.name}”.`);
    });
    $('premenu').addEventListener('click', (e) => { e.stopPropagation(); pipUi.menu = !pipUi.menu; pipUi.del = false; drawPip(); });
    box.querySelectorAll('.pmenu a').forEach((a) => a.addEventListener('click', (e) => {
      e.stopPropagation();
      const m = a.dataset.m;
      if (m === 'saveas' || m === 'rename') { pipUi.saveAs = m === 'rename' ? 'rename' : 'new'; pipUi.menu = false; drawPip(); return; }
      if (m === 'delete') {
        if (!pipUi.del) { pipUi.del = true; drawPip(); return; }     // asks once more
        const name = P.name;
        delete pipSet.presets[name];
        Object.keys(pipSet.lastBy).forEach((k) => { if (pipSet.lastBy[k] === name) delete pipSet.lastBy[k]; });
        pipSet.preset = { name: '', changed: false };                // the layout stays, under no name
        pipUi.del = false;
        say(`Preset “${name}” deleted.`);
      }
    }));
  }
  if (!pipMenuClose) {                          // a click anywhere else closes the ⋯ menu
    pipMenuClose = true;
    document.addEventListener('click', (e) => {
      if (pipUi.menu && !e.target.closest('.pmenu, #premenu')) { pipUi.menu = false; pipUi.del = false; drawPip(); }
    });
  }
  if (folded) return;                           // (no preview to drag in)
  // Drag a box to move it, a handle to resize it: anywhere, snapping to the frame's edges and centre lines and to
  // the other cameras' edges and centres (hold Alt: no snapping).
  // Resizing keeps what the box is lined up with: centred, it grows from its centre on that axis; touching an
  // edge of the frame, that edge stays; else the side opposite the one pulled stays. Fit frame: the clip spans the
  // frame one way, so only its other two sides move, cropping the clip by the same amount on both of its sides (its
  // picture stays centred). Fill frame: the 9 spots.
  const prev = $('pipprev'), SNAP = 6 / k;     // 6 preview px, in sequence px
  const visOf = (kind) => { const [sw0, sh0] = srcSize(kind); return placement(kind, sw0, sh0, SW, SH).vis; };
  // What a box snaps to. Its edges: the frame's edges and centre lines and the other boxes' edges (xs / ys); its
  // centre: the frame's centre lines and the other boxes' centres (cxs / cys). An edge never snaps to a centre or
  // the other way round: each pairing is a position of its own a few px away, and those flickered near a spot.
  const targets = (kind) => {
    const xs = [0, SW / 2, SW], ys = [0, SH / 2, SH], cxs = [SW / 2], cys = [SH / 2];
    layKinds().forEach((o) => {
      if (o === kind || !laid(o)) return;          // every box, dashed (not in the selection) too; None has none
      const [l, t, w, h] = visOf(o);
      xs.push(l, l + w); ys.push(t, t + h); cxs.push(l + w / 2); cys.push(t + h / 2);
    });
    // (not where the preset in use has this camera: an edge nobody can see, that looked like a phantom)
    return { xs, ys, cxs, cys };
  };
  // The snap for one axis: edges = the box's [start, centre, end], each [value, offset to apply]; ts: the edge
  // targets, cs: the centre ones. { d, at: [targets], hold: [[edge, target]] } or null. An edge in reach wins over
  // the centre (one position near a corner, wherever the box was grabbed). Snaps landing within 2 px of each other
  // are one position (a box that fits a gap: its top and bottom both hold): it goes by the first edge (top / left),
  // and every edge that holds there gets its guide.
  // a resize's snap, from the targets in reach ({ d, t, dir }): the closest one; targets a hair apart (the HD's
  // bottom at 810, the DVR's top at 810.75): the one that makes the box bigger, so it reaches both and no line of
  // background shows (snapped to the lower one, the box stopped short of the HD)
  const pickSize = (cands) => {
    if (!cands.length) return null;
    const r0 = cands.reduce((x, y) => (y.d < x.d ? y : x)), size = (c) => (c.nt !== undefined ? c.nt : c.fc);
    return cands.filter((c) => c.dir === r0.dir && Math.abs(c.t - r0.t) <= 1.5).reduce((x, y) => (size(y) > size(x) ? y : x));
  };
  const nearest = (edges, ts, cs) => {
    let all = [];
    edges.forEach(([e, f], i) => (i === 1 ? cs : ts).forEach((t) => {
      const dist = Math.abs(t - e);
      if (dist <= SNAP) all.push({ i, dist, d: f(t), t });
    }));
    if (all.some((c) => c.i !== 1)) all = all.filter((c) => c.i !== 1);
    if (!all.length) return null;
    const best = all.reduce((a, b) => (b.dist < a.dist ? b : a));
    const same = all.filter((c) => Math.abs(c.d - best.d) <= 2);
    const pick = same.reduce((a, b) => (b.i < a.i || (b.i === a.i && b.dist < a.dist) ? b : a));
    // where it lands, every target an edge meets holds and shows its guide, in reach or not (the same spot always
    // shows the same guides); centre lines only when it went by its centre
    const hold = [];
    edges.forEach(([e], i) => {
      if ((i === 1) !== (pick.i === 1)) return;
      (i === 1 ? cs : ts).forEach((t) => { if (Math.abs(t - (e + pick.d)) <= 2) hold.push([i, t]); });
    });
    return { d: pick.d, at: [...new Set(hold.map(([, t]) => t))], hold };
  };
  const clear = () => prev.querySelectorAll('.guide, .snap, .ghost, .sz').forEach((g) => g.remove());
  const guide = (dir, v) => {
    const g = document.createElement('div');
    g.className = 'guide ' + dir;
    // on the last pixel inside at the frame's right / bottom edge (one past it would be clipped)
    g.style[dir === 'v' ? 'left' : 'top'] = `${Math.max(0, Math.min(v * k, (dir === 'v' ? PW : PH) - 1))}px`;
    prev.appendChild(g);
  };
  const tag = (el, txt, on) => {               // on: what it stuck to (pink, like the snap lines)
    const s = document.createElement('div');
    s.className = 'sz' + (on ? ' on' : ''); s.textContent = txt;
    s.style.left = `${el.offsetLeft + 3}px`; s.style.top = `${el.offsetTop + 3}px`;
    prev.appendChild(s);
  };
  const show = (el, kind) => {
    const [l, t, w, h] = onPx(visOf(kind).map((v) => v * k));
    Object.assign(el.style, { left: `${l}px`, top: `${t}px`, width: `${w}px`, height: `${h}px` });
  };
  // a free box that lands exactly on one of the 9 spots takes its name
  const settle = (kind) => {
    const L = pipSet.lay[kind];
    if (L.at !== 'free') return;
    const v = visOf(kind);
    for (const at of Object.keys(ANCHORS)) {
      L.at = at;
      if (visOf(kind).every((x, i) => Math.abs(x - v[i]) < 0.5)) { delete L.pos; return; }
    }
    L.at = 'free';
  };
  const drag = (move, up) => {
    const stop = () => { document.removeEventListener('mousemove', move); document.removeEventListener('mouseup', stop); clear(); up(); };
    document.addEventListener('mousemove', move);
    document.addEventListener('mouseup', stop);
  };
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const snapshot = (L) => [L.at, L.pos || null, L.width || null, L.crop || null];
  const finish = (kind, before) => {
    settle(kind);
    if (!same(before, snapshot(pipSet.lay[kind]))) edited(); else drawPip();
  };
  // Fill frame: the 9 spots (it follows the mouse, the nearest spot lights up, and it lands there on release)
  const spotMove = (el, kind, e) => {
    const x0 = e.clientX, y0 = e.clientY, l0 = el.offsetLeft, t0 = el.offsetTop, before = snapshot(pipSet.lay[kind]);
    const rect = (at) => { const [sw0, sh0] = srcSize(kind); return placement(kind, sw0, sh0, SW, SH, at).vis.map((v) => v * k); };
    let best = pipSet.lay[kind].at in ANCHORS ? pipSet.lay[kind].at : 'c';
    const move = (ev) => {
      clear();
      const ghost = document.createElement('div');
      ghost.className = 'ghost';
      prev.appendChild(ghost);
      Object.keys(ANCHORS).forEach((at) => {
        const d = document.createElement('div'), [fx, fy] = ANCHORS[at];
        d.className = 'snap' + (at === best ? ' on' : '');
        d.style.left = `${fx * PW}px`; d.style.top = `${fy * PH}px`;
        prev.appendChild(d);
      });
      const l = l0 + ev.clientX - x0, t = t0 + ev.clientY - y0;
      el.style.left = `${l}px`; el.style.top = `${t}px`;
      best = Object.keys(ANCHORS).reduce((b, at) => {
        const [al, aT] = rect(at), [bl_, bt] = rect(b);
        return Math.hypot(al - l, aT - t) < Math.hypot(bl_ - l, bt - t) ? at : b;
      }, best);
      const [gl, gt, gw, gh] = rect(best);
      Object.assign(ghost.style, { left: `${gl}px`, top: `${gt}px`, width: `${gw}px`, height: `${gh}px` });
      prev.querySelectorAll('.snap').forEach((d, i) => d.classList.toggle('on', Object.keys(ANCHORS)[i] === best));
    };
    drag(move, () => { pipSet.lay[kind].at = best; delete pipSet.lay[kind].pos; finish(kind, before); });
    move(e);
  };
  // anywhere, its edges and centre held by the frame's and the other cameras'
  // Snapped edges cover their target with no gap in the render: an edge meeting another box or a frame edge on a
  // fraction of a pixel leaves a faint line of background there. So a start edge goes to the pixel at or before
  // its target, an end edge to the pixel at or after it, and a box that fits a gap (both edges hold) grows by up
  // to a pixel to cover it: neighbours overlap by under a pixel instead.
  const cover = (s_, lo, len) => {           // [new start, new length] on one axis, or null (no edge held)
    if (!s_) return null;
    const st = s_.hold.filter(([i]) => i === 0).map(([, t]) => t), en = s_.hold.filter(([i]) => i === 2).map(([, t]) => t);
    if (st.length && en.length) {
      const a = Math.floor(Math.min(...st) + 1e-6), b = Math.ceil(Math.max(...en) - 1e-6);
      return [a, b - a, true];                 // the gap: grown to it if smaller, centred on it either way
    }
    if (st.length) return [Math.floor(Math.min(...st) + 1e-6), len, false, 'start'];
    if (en.length) return [Math.ceil(Math.max(...en) - 1e-6) - len, len, false, 'end'];
    return null;                                // the centre only
  };
  // anywhere, its edges and centre held by the frame's and the other cameras'
  const freeMove = (el, kind, e) => {
    const L = pipSet.lay[kind], before = snapshot(L), v0 = visOf(kind), T = targets(kind);
    // a box as wide (tall) as the frame only slides the other way: no snapping or guides across
    const lockX = v0[2] >= SW - 1, lockY = v0[3] >= SH - 1;
    const x0 = e.clientX, y0 = e.clientY, [, , w, h] = v0;
    const wb = widthOf(kind, SW), crop0 = L.crop ? copyOf(L.crop) : null, pf0 = L.pullFrom ? copyOf(L.pullFrom) : null;
    const [sw0, sh0] = srcSize(kind), p0 = placement(kind, sw0, sh0, SW, SH);
    const q = ((Math.round((Number(L.rot) || 0) / 90) % 4) + 4) % 4, cs0 = toScreen(cropOf(kind), q);
    const move = (ev) => {
      clear();
      L.width = before[2]; L.crop = crop0 ? copyOf(crop0) : null;   // as it was: a fit below may grow it
      if (pf0) L.pullFrom = copyOf(pf0);
      let l = lockX ? v0[0] : v0[0] + (ev.clientX - x0) / k, t = lockY ? v0[1] : v0[1] + (ev.clientY - y0) / k;
      let W_ = w, H_ = h;
      // kept in the frame before snapping: pushed past an edge, it sits on that edge and snaps (guide shown) there
      l = Math.min(Math.max(l, Math.min(0, SW - w)), Math.max(0, SW - w));
      t = Math.min(Math.max(t, Math.min(0, SH - h)), Math.max(0, SH - h));
      if (!ev.altKey) {
        const sx = lockX ? null : nearest([[l, (x) => x - l], [l + w / 2, (x) => x - l - w / 2], [l + w, (x) => x - l - w]], T.xs, T.cxs);
        const sy = lockY ? null : nearest([[t, (y) => y - t], [t + h / 2, (y) => y - t - h / 2], [t + h, (y) => y - t - h]], T.ys, T.cys);
        if (sx) { l += sx.d; sx.at.forEach((v) => guide('v', v)); }
        if (sy) { t += sy.d; sy.at.forEach((v) => guide('h', v)); }
        const cx = cover(sx, l, w), cy = cover(sy, t, h);
        const g = Math.max(cx && cx[2] ? cx[1] / w : 1, cy && cy[2] ? cy[1] / h : 1);
        if (g > 1 + 1e-9 && L.mode === 'width') {          // Free: a little wider (its shape kept)
          L.width = Math.ceil(wb * g - 1e-6);
          const g2 = L.width / wb;
          W_ = w * g2; H_ = h * g2;
        } else if (g > 1 + 1e-9 && L.mode === 'fit') {    // Fit frame: a little less crop on its free sides
          const vert = lockX, [a_, b_] = vert ? ['t', 'b'] : ['l', 'r'], full = vert ? p0.vh : p0.vw;
          const need = (vert ? cy : cx)[1], total = Math.max(0, 100 * (1 - need / full)), dl = (total - cs0[a_] - cs0[b_]) / 2;
          let na = Math.max(0, cs0[a_] + dl), nb = Math.max(0, total - na);
          na = Math.max(0, total - nb);
          const fl = (v) => Math.floor(v * 100) / 100;      // rounded down: never less than the gap
          L.crop = toOwn(Object.assign({}, cs0, { [a_]: fl(na), [b_]: fl(nb) }), q);
          delete L.pullFrom;
          const nv = visOf(kind);
          W_ = nv[2]; H_ = nv[3];
        }
        // where each axis starts now: a held edge where cover says, else grown around where it was
        // grown (a gap on the other axis): a held start stays, a held end stays
        if (cx) l = cx[2] ? cx[0] + (cx[1] - W_) / 2 : cx[3] === 'start' ? cx[0] : cx[0] + w - W_;
        else l -= (W_ - w) / 2;
        if (cy) t = cy[2] ? cy[0] + (cy[1] - H_) / 2 : cy[3] === 'start' ? cy[0] : cy[0] + h - H_;
        else t -= (H_ - h) / 2;
      }
      l = Math.min(Math.max(l, Math.min(0, SW - W_)), Math.max(0, SW - W_));   // stays in the frame
      t = Math.min(Math.max(t, Math.min(0, SH - H_)), Math.max(0, SH - H_));
      L.at = 'free'; L.pos = [(l + W_ / 2) / SW, (t + H_ / 2) / SH];
      show(el, kind);
    };
    drag(move, () => finish(kind, before));
  };
  // What stays while a box is resized, on one axis (lo: its start, len: its length, S: the frame's): 0.5 its centre
  // (centred in the frame), 0 its start, 1 its end (touching that edge of the frame), else the side not pulled
  const hold = (lo, len, S, pulledStart) => (Math.abs(lo + len / 2 - S / 2) < 1 ? 0.5 : Math.abs(lo) < 1 ? 0
    : Math.abs(lo + len - S) < 1 ? 1 : pulledStart ? 1 : 0);
  // the new length on an axis for a mouse move of dm (sign: +1 pulling the end side, -1 the start side)
  const grow = (len, fa, dm, sign) => len + (fa === 0.5 ? 2 : 1) * dm * sign;
  // the length that puts the moving edge on target t (null: t isn't on the side that moves)
  const toward = (t, lo, len, fa) => (fa === 0.5 ? 2 * Math.abs(t - (lo + len / 2)) : fa === 0 ? (t > lo ? t - lo : null)
    : (t < lo + len ? lo + len - t : null));
  const centreOf = (lo, len, fa, n) => (fa === 0.5 ? lo + len / 2 : fa === 0 ? lo + n / 2 : lo + len - n / 2);
  // the most a resize may grow it to on an axis: its moving side(s) stop at the frame's edge (one already past it
  // isn't pulled back); stopAt: that edge (both for a centred box: the nearer one first)
  const roomFor = (lo, len, S, fa) => Math.max(len, fa === 0.5 ? 2 * Math.min(lo + len / 2, S - lo - len / 2)
    : fa === 0 ? S - lo : lo + len);
  const stopAt = (lo, len, S, fa) => (fa === 0 ? S : fa === 1 ? 0 : lo + len / 2 <= S / 2 ? 0 : S);
  // Width: the clip's shape kept; it grows or shrinks as held above
  const resize = (el, kind, e, hn) => {
    const L = pipSet.lay[kind], before = snapshot(L), v0 = visOf(kind), w0 = widthOf(kind, SW);
    const fx = hold(v0[0], v0[2], SW, hn[1] === 'l'), fy = hold(v0[1], v0[3], SH, hn[0] === 't');
    const sx = hn[1] === 'r' ? 1 : -1, sy = hn[0] === 'b' ? 1 : -1;
    const x0 = e.clientX, y0 = e.clientY, T = targets(kind);
    const move = (ev) => {
      clear();
      let f = Math.max(grow(v0[2], fx, (ev.clientX - x0) / k, sx) / v0[2], grow(v0[3], fy, (ev.clientY - y0) / k, sy) / v0[3]), snapped = false;
      if (!ev.altKey) {                         // the size that puts a moving edge on a target, if one is close
        const cands = [];
        [[T.xs, v0[0], v0[2], fx, 'v'], [T.ys, v0[1], v0[3], fy, 'h']].forEach(([ts, lo, len, fa, dir]) => ts.forEach((t) => {
          const n = toward(t, lo, len, fa);
          if (n === null || n < len * 0.03) return;
          const d = Math.abs(n / len - f) * len / (fa === 0.5 ? 2 : 1);
          if (d <= SNAP) cands.push({ d, fc: n / len, t, dir });
        }));
        const best = pickSize(cands);
        if (best) { f = best.fc; guide(best.dir, best.t); }
        snapped = !!best;
      }
      const fxm = roomFor(v0[0], v0[2], SW, fx) / v0[2], fym = roomFor(v0[1], v0[3], SH, fy) / v0[3];
      if (f > Math.min(fxm, fym)) {             // as far as the frame: stopped on its edge
        clear();
        f = Math.min(fxm, fym);
        if (fxm <= fym) guide('v', stopAt(v0[0], v0[2], SW, fx));
        if (fym <= fxm) guide('h', stopAt(v0[1], v0[3], SH, fy));
        snapped = true;
      }
      // snapped: rounded up, so the pulled edge covers its target (no line of background in the render)
      // snapped: to 0.01 px (a whole px more width is up to 1.8 px more height on a turned clip: past its target)
      L.width = Math.max(16, (snapped ? Math.ceil(w0 * Math.max(0.03, f) * 100 - 1e-6) / 100 : Math.round(w0 * Math.max(0.03, f))));
      const g = L.width / w0;
      L.at = 'free';
      L.pos = [centreOf(v0[0], v0[2], fx, v0[2] * g) / SW, centreOf(v0[1], v0[3], fy, v0[3] * g) / SH];
      show(el, kind);
      const inp = box.querySelector(`input.w[data-kind="${kind}"]`);
      if (inp) inp.value = pctOf(L.width, SW);
      tag(el, `${pctOf(L.width, SW)} %`);
    };
    drag(move, () => {
      if (kind === 'dvr' && L.width === dvrDefault()) L.width = null;   // the default stays "default"
      finish(kind, before);
    });
  };
  // Fit frame and Free's sides: the pulled side moves, the other axis keeps its length; the clip is cropped by the
  // same amount on both sides of a pair, so its picture stays centred. Only as much crop as that length needs:
  // shorter than its whole picture, this pair crops; longer, the picture zooms in and the other pair crops
  const cropSides = (el, kind, e, hn) => {
    const L = pipSet.lay[kind], before = snapshot(L), v0 = visOf(kind), T = targets(kind);
    const [sw0, sh0] = srcSize(kind), p0 = placement(kind, sw0, sh0, SW, SH);
    // the crop as set (a tilt's own shrink of the window comes on top, the box's size and shape staying)
    const q = ((Math.round((Number(L.rot) || 0) / 90) % 4) + 4) % 4, cs0 = toScreen(cropOf(kind, true), q);
    const vert = hn === 't' || hn === 'b', [a, b] = vert ? ['t', 'b'] : ['l', 'r'];
    const lo = vert ? v0[1] : v0[0], len = vert ? v0[3] : v0[2], S = vert ? SH : SW;
    const fa = hold(lo, len, S, hn === 't' || hn === 'l'), sign = hn === 'b' || hn === 'r' ? 1 : -1;
    const full = vert ? p0.vh : p0.vw, other = vert ? v0[0] + v0[2] / 2 : v0[1] + v0[3] / 2;
    const free = L.mode === 'width', vB = vert ? v0[2] : v0[3];   // the other axis's length, kept
    const stretch = free || Math.abs(vB - (vert ? SW : SH)) < 1;   // Fit: it spans the frame across
    const [W0, H0] = q % 2 ? [sh0, sw0] : [sw0, sh0];          // the clip as it shows, turned
    // the crop every pull on this axis is measured from: as it was before the first of them (pullFrom), else as it
    // is now. So a side pulled out (a side reaching 0 first, or zoomed in) and back in a later drag gets the crop
    // it started with, its framing too. Never the camera's usual crop: one set in Crop & rotate is kept
    const ax = vert ? 'v' : 'h', unz = L.pullFrom && L.pullFrom.ax === ax ? toScreen(L.pullFrom.crop, q) : null;
    const bl = unz || cs0;
    L.pullFrom = { ax, crop: toOwn(bl, q) };
    // its length on this axis with this pair uncropped and the other two as in bl
    const sA = vert ? H0 : W0, sB = vert ? W0 : H0, keepD = 1 - (vert ? bl.l + bl.r : bl.t + bl.b) / 100;
    const natD = vB * sA / (sB * keepD);
    // as far as the frame (Fit: where it becomes Fill), a Free box already bigger as far as it is; zoomed 20x at most
    const most = Math.min(free ? Math.max(S, len) : S, vB * sA / (sB * 0.05));
    const m0 = vert ? e.clientY : e.clientX, ts = vert ? T.ys : T.xs;
    const move = (ev) => {
      clear();
      let n = grow(len, fa, ((vert ? ev.clientY : ev.clientX) - m0) / k, sign), snapped = false, whole = false;
      if (!ev.altKey) {
        const cands = [];
        ts.forEach((t) => {
          const nt = toward(t, lo, len, fa);
          if (nt === null) return;
          const d = Math.abs(nt - n) / (fa === 0.5 ? 2 : 1);
          if (d <= SNAP) cands.push({ d, nt, t, dir: 0 });
        });
        // the whole picture (this pair uncropped, the other two as in bl: the clip's own shape when nothing else is
        // cropped) sticks too, like an edge, so it needn't be matched by hand
        const nw = stretch ? natD : full, dw = Math.abs(nw - n) / (fa === 0.5 ? 2 : 1);
        const cw = centreOf(lo, len, fa, nw);       // t: where the pulled side lands
        if (dw <= SNAP) cands.push({ d: dw, nt: nw, t: sign > 0 ? cw + nw / 2 : cw - nw / 2, dir: 0, whole: true });
        const best = pickSize(cands);
        if (best) {
          n = best.nt;
          whole = !!best.whole;
          if (!whole) guide(vert ? 'h' : 'v', best.t);
          else {                                // the line on each side that moves (both, held by its centre)
            const c = centreOf(lo, len, fa, n);
            if (fa === 0.5 || sign < 0) guide(vert ? 'h' : 'v', c - n / 2);
            if (fa === 0.5 || sign > 0) guide(vert ? 'h' : 'v', c + n / 2);
          }
        }
        snapped = !!best;
      }
      const cap = roomFor(lo, len, S, fa);
      let atCap = false;
      if (n > cap) {                            // as far as the frame: stopped on its edge
        clear();
        n = cap; whole = false; snapped = true; atCap = cap > len;
        guide(vert ? 'h' : 'v', stopAt(lo, len, S, fa));
      }
      const size = Math.min(stretch ? Math.max(most, natD) : full, Math.max((stretch ? natD : full) * 0.06, n));
      // snapped: never short of it; stopped on the frame: never past it (rounded down, up to 0.3 px past the edge)
      const rd = (v) => (atCap ? Math.ceil(v * 100 - 1e-6) / 100 : snapped ? Math.floor(v * 100) / 100 : Math.round(v * 10) / 10);
      // zoomed: the other pair's crop makes it longer, so snapped it's rounded up instead (never short of it), and
      // down on the frame's edge (never past it)
      const rdUp = (v) => (atCap ? Math.floor(v * 100) / 100 : snapped ? Math.ceil(v * 100 - 1e-6) / 100 : Math.round(v * 10) / 10);
      // a total crop on two sides, changed from base by the same amount on each
      const split = (total, x, y, r = rd, base = cs0) => {
        const dl = (total - base[x] - base[y]) / 2;
        let nx = Math.max(0, base[x] + dl), ny = Math.max(0, total - nx);
        nx = Math.max(0, total - ny);
        return { [x]: r(nx), [y]: r(ny) };
      };
      // longer than its whole picture (the other two sides as in bl): those two are cropped more (zoomed in;
      // what they were is in pullFrom); shorter: they go back to bl and this pair crops. Free: its width (the
      // clip's, before the crop) follows
      let cs, zoom = false;
      if (stretch) {
        const [c, d] = vert ? ['l', 'r'] : ['t', 'b'];
        zoom = size > natD;
        if (zoom) {
          cs = Object.assign({}, cs0, { [a]: 0, [b]: 0 }, split(100 * (1 - vB * sA / (sB * size)), c, d, rdUp, bl));
        } else cs = Object.assign({}, cs0, { [c]: bl[c], [d]: bl[d] }, split(100 * (1 - size / natD), a, b, rd, bl));
        if (free) {
          const wd = (zoom ? size / sA : vB / (sB * keepD)) * W0;
          L.width = Math.max(16, atCap ? Math.floor(wd * 100) / 100 : snapped ? Math.ceil(wd * 100 - 1e-6) / 100 : Math.round(wd));
          const inp = box.querySelector(`input.w[data-kind="${kind}"]`);
          if (inp) inp.value = pctOf(L.width, SW);
        }
      } else cs = Object.assign({}, cs0, split(100 * (1 - size / full), a, b, rd, bl));
      const total = zoom ? (vert ? cs.l + cs.r : cs.t + cs.b) : cs[a] + cs[b];
      L.crop = toOwn(cs, q);
      // placed by the length it really got (the crop and width are rounded): the held side stays put to the
      // pixel (placed by the length asked for, a box held on the frame's edge went up to a pixel past it)
      L.at = 'free';
      L.pos = [0.5, 0.5];
      const vr = visOf(kind), got = vert ? vr[3] : vr[2], c = centreOf(lo, len, fa, got);
      L.pos = vert ? [other / SW, c / SH] : [c / SW, other / SH];
      show(el, kind);
      if (whole) tag(el, `whole picture · ${shapeName(q % 2 ? [sh0, sw0] : [sw0, sh0])}`, true);
      else tag(el, zoom ? `crop ${a === 't' ? 'left / right' : 'top / bottom'} ${Math.round(total)} %`
        : `crop ${a === 't' ? 'top / bottom' : 'left / right'} ${Math.round(total)} %`);
    };
    drag(move, () => {
      if (kind === 'dvr' && L.width && L.width === dvrDefault()) L.width = null;   // the default stays "default"
      settleCrop(kind); finish(kind, before);
    });
  };
  prev.querySelectorAll('.pip').forEach((el) => el.addEventListener('mousedown', (e) => {
    const kind = el.dataset.kind, L = pipSet.lay[kind];
    if (prog.running || !laid(kind)) return;
    e.preventDefault();
    el.classList.add('dragging');
    const h = e.target.closest('.hd_');
    if (h) return /^[tblr]$/.test(h.dataset.h) ? cropSides(el, kind, e, h.dataset.h) : resize(el, kind, e, h.dataset.h);
    if (L.mode !== 'fill') freeMove(el, kind, e); else spotMove(el, kind, e);
  }));
}

// ---- Crop & rotate: a still of the camera's footage, turned as set, with the crop window on it (as you see it).
// Drag inside the window to move it (onto the controller); drag a side or a corner: with Symmetric on, the
// opposite one follows by the same amount; Keep shape holds the window's proportions. Quarter turns in the bar;
// a fine tilt (a crooked stickcam) on the ruler under the picture: drag it sideways, scroll on it (0.1°, Shift 1°;
// [ and ] keys too); double-click the ruler for 0°. While tilted, the
// window stays inside the turned picture: it shrinks around its centre when a tilt needs it (and grows back
// while the same drag of the ruler turns back). Done writes it all into that camera's layout (the crop back on the
// clip's own sides for Premiere).
const cropEd = { st: null, el: null };
const DIAL_PX = 18;                              // px of ruler per degree (a px is about 0.05°)
function openCropEditor(kind) {
  const L = pipSet.lay[kind], paths = cameraPaths(kind), rot = ((Number(L.rot) || 0) % 360 + 360) % 360;
  const first = paths[0] && stills[paths[0]] && stills[paths[0]] !== 'loading' ? stills[paths[0]] : null;
  const opt = Object.assign({ sym: true, keep: false }, pipSet.cropOpt[kind] || {});   // as left last time, per camera
  cropEd.st = { kind, rot, tilt: Number(L.tilt) || 0, scr: toScreen(cropOf(kind, true), rot / 90), sym: !!opt.sym, keep: !!opt.keep,
                paths, pi: 0, ti: 0, img: first, label: first ? `still from ${base(paths[0])}` : paths.length ? 'Taking a still…' : '', busy: false };
  st0Base();
  fitWindow();
  if (!cropEd.el) {
    cropEd.el = document.createElement('div');
    cropEd.el.id = 'cropedit';
    document.body.appendChild(cropEd.el);
    cropEd.el.addEventListener('mousedown', cropDragStart);
    document.addEventListener('keydown', (e) => {
      if (!cropEd.st) return;
      if (e.key === 'Escape') closeCropEditor(false);
      if (e.key === 'Enter') closeCropEditor(true);
      if (e.key === '[' || e.key === ']') tiltTo(cropEd.st.tilt + (e.key === ']' ? 1 : -1) * (e.shiftKey ? 1 : 0.1));
    });
  }
  drawCropEditor();
  if (paths.length && !first) loadStill();
}
// the crop popup opened with no clip of its camera selected: once some are selected, their still comes in
function cropEditorClips() {
  const st = cropEd.st;
  if (!st || st.paths.length || st.busy) return;
  const paths = cameraPaths(st.kind);
  if (!paths.length) return;
  Object.assign(st, { paths, pi: 0, ti: 0, img: null, label: 'Taking a still…' });
  fitWindow(st.base);                                  // the window as fitted to this camera's own picture size
  drawCropEditor();
  loadStill();
}
const roundTilt = (v) => Math.round(Math.max(-TILT_MAX, Math.min(TILT_MAX, v)) * 10) / 10 || 0;
// the size of the clip the still comes from (clips of one camera can differ: a still squeezed into another
// shape would look stretched), else the camera's usual size
function stillSize(st) {
  const p = st.paths[st.pi], g = p && cams.groups.find((x) => x.size && x.size[0] && x.size[1] && (x.paths || []).includes(p));
  return g ? g.size : srcSize(st.kind);
}
function shownSize(st) {                         // the picture as it shows in the editor (quarter turns done), px
  const [sw, sh] = stillSize(st), lying = (st.rot / 90) % 2 === 1;
  return lying ? [sh, sw] : [sw, sh];
}
// the window inside the turned picture (from `from`, the window before this change: a ruler drag starts from
// where the window was when it began, so turning back gives the room back)
function fitWindow(from) {
  const st = cropEd.st, [aw, ah] = shownSize(st);
  st.scr = cropFit(from || st.scr, aw, ah, st.tilt);
}
// st.base: the window as the user last set it (handles, quarter turns, reset). Every tilt fits from it, so going
// back towards 0° gives the room back, however the tilt changes (ruler, wheel, [ ] keys, double-click)
function st0Base() { const st = cropEd.st; st.base = Object.assign({}, st.scr); }
function tiltTo(v) {
  const st = cropEd.st;
  if (!st) return;
  st.tilt = roundTilt(v);
  fitWindow(st.base);
  if (cropEd.el.querySelector('.dial')) { drawCropStage(); drawDial(); } else drawCropEditor();
}
async function loadStill() {                    // the still for the clip / position the editor is on
  const st = cropEd.st;
  if (!st || st.busy) return;
  st.busy = true;
  const p = st.paths[st.pi], dur = await probeDuration(p), t = Math.max(0, dur * STILL_AT[st.ti]);
  const file = await grabStill(p, t);
  st.busy = false;
  if (cropEd.st !== st) return;                 // closed meanwhile
  st.img = file ? fileUrl(file) : null;
  st.label = file ? `still from ${base(p)} at ${fmt(t)}` : `couldn't take a still from ${base(p)}`;
  drawCropEditor();
}
function settleCrop(kind) {                   // a crop equal to the camera's default is stored as none
  const L = pipSet.lay[kind];
  if (!L.crop) return;
  const c = L.crop;
  L.crop = null;
  const d = cropOf(kind, true);
  if (!['t', 'r', 'b', 'l'].every((f) => Math.abs((c[f] || 0) - d[f]) < 0.05)) L.crop = c;
}
function closeCropEditor(save) {
  const st = cropEd.st;
  if (!st) return;
  pipSet.cropOpt[st.kind] = { sym: st.sym, keep: st.keep };   // kept however it's closed
  savePip();
  if (save) {
    const L = pipSet.lay[st.kind];
    // tilted: each side rounded up (a smaller window, so still inside the turned picture)
    // (to 0.01 %: at 0.1 % a window zoomed with its shape kept came back up to 2 px off its shape on a big box)
    const r1 = (v) => (st.tilt ? Math.ceil(v * 100 - 1e-6) / 100 : Math.round(v * 100) / 100);
    const key = () => JSON.stringify([L.crop, L.rot || null, Number(L.tilt) || null]);
    const own = toOwn(st.scr, st.rot / 90), before = key();
    const F = pipSet.layFor || [1920, 1080], [cw, ch] = srcSize(st.kind), vis0 = placement(st.kind, cw, ch, F[0], F[1]).vis;
    L.crop = null;
    const dflt = cropOf(st.kind, true);          // the camera's default crop: kept as "no crop set"
    const same = ['t', 'r', 'b', 'l'].every((f) => Math.abs(own[f] - dflt[f]) < 0.05);
    L.crop = same ? null : { t: r1(own.t), r: r1(own.r), b: r1(own.b), l: r1(own.l) };
    delete L.pullFrom;                              // a crop set by hand: what a pull goes back to from now on
    L.rot = st.rot ? st.rot : null;               // 0: the clip's rotation is left as it is
    L.tilt = st.tilt || null;
    // a Free box whose window kept its shape (zoomed in or out) keeps its size and place in the layout: only
    // what shows in it changes. Its width is the clip's before the crop, so it grows as the window shrinks
    const vis1 = placement(st.kind, cw, ch, F[0], F[1]).vis;
    if (L.mode === 'width' && before !== key() && vis0[2] > 0 && vis1[2] > 0 && vis1[3] > 0
        && Math.abs(vis0[2] / vis0[3] - vis1[2] / vis1[3]) < 0.01 * (vis0[2] / vis0[3])) {
      const w = Math.round(widthOf(st.kind, F[0]) * vis0[2] / vis1[2]);
      L.width = st.kind === 'dvr' && w === dvrDefault(F[0]) ? null : w;   // the default stays "default"
    }
    if (pipSet.preset.name && before !== key()) pipSet.preset.changed = true;
    savePip();
  }
  cropEd.st = null;
  cropEd.el.innerHTML = '';
  cropEd.el.className = '';
  drawPip(); readyCheck();
}
const tiltText = (v) => (v > 0 ? '+' : v < 0 ? '−' : '') + Math.abs(v).toFixed(1) + '°';
function cropVals(st) {
  const c = st.scr, r1 = (v) => Math.round(v * 10) / 10;
  return `Crop: top ${r1(c.t)} · right ${r1(c.r)} · bottom ${r1(c.b)} · left ${r1(c.l)} %` +
    (st.tilt ? ` · tilt ${tiltText(st.tilt)} · the window stays inside the turned picture` : '');
}
function drawCropEditor() {
  const st = cropEd.st, el = cropEd.el;
  if (!st) return;
  const q = st.rot / 90, lying = q % 2 === 1, [aw, ah] = shownSize(st);   // the picture as it shows, turned
  const cardW = Math.min(760, window.innerWidth - 20);
  let w = cardW - 22, h = w * ah / aw;
  const maxH = window.innerHeight - 210;                       // (room for the ruler under it)
  if (h > maxH) { h = maxH; w = h * aw / ah; }
  const c = st.scr;
  const H = (n, x, y) => `<span class="h" data-h="${n}" style="left:${x}%;top:${y}%"></span>`;
  const grid = [33.333, 66.667].map((v) => `<i class="g" style="left:${v}%;top:0;width:1px;height:100%"></i>` +
    `<i class="g" style="top:${v}%;left:0;height:1px;width:100%"></i>`).join('');
  el.className = 'on';
  el.innerHTML = `<div class="card" style="width:${cardW}px">` +
    `<div class="hd"><span class="sw ${st.kind}"></span><b>Crop & rotate · ${roleName(st.kind)}</b><span class="sub">${esc(st.label)}</span>` +
    (st.paths.length ? '<a class="next">another frame ›</a>' : '') + '</div>' +
    `<div class="stage${st.tilt ? ' tilted' : ''}" style="width:${w}px;height:${h}px">` +
    (st.img ? `<img src="${st.img}" draggable="false" style="width:${lying ? h : w}px;height:${lying ? w : h}px;` +
      `transform:translate(-50%,-50%) rotate(${st.rot + st.tilt}deg)">`
      : `<div class="blank">${st.paths.length ? '' : 'Select clips of this camera in the timeline to crop on a still of its footage.'}</div>`) +
    `<div class="dim" style="left:0;top:0;width:100%;height:${c.t}%"></div>` +
    `<div class="dim" style="left:0;bottom:0;width:100%;height:${c.b}%"></div>` +
    `<div class="dim" style="left:0;top:${c.t}%;width:${c.l}%;height:${100 - c.t - c.b}%"></div>` +
    `<div class="dim" style="right:0;top:${c.t}%;width:${c.r}%;height:${100 - c.t - c.b}%"></div>` +
    `<div class="win" data-h="move" style="left:${c.l}%;top:${c.t}%;width:${100 - c.l - c.r}%;height:${100 - c.t - c.b}%">` + grid +
    H('tl', 0, 0) + H('t', 50, 0) + H('tr', 100, 0) + H('r', 100, 50) + H('br', 100, 100) + H('b', 50, 100) + H('bl', 0, 100) +
    H('l', 0, 50) + '<span class="ctr"></span></div></div>' +
    `<div class="dial" title="Drag sideways to tilt the picture · scroll: 0.1° (Shift: 1°) · double-click: 0°" style="width:${w}px"></div>` +
    '<div class="dialv"></div>' +
    '<div class="bar"><span class="lb">Rotation</span><div class="rseg">' +
    [0, 90, 180, 270].map((d) => `<button data-rot="${d}" class="${d === st.rot ? 'on' : ''}">${d}°</button>`).join('') + '</div>' +
    `<span class="chip${st.sym ? ' on' : ''}" data-opt="sym">⇆ Symmetric</span>` +
    `<span class="chip${st.keep ? ' on' : ''}" data-opt="keep">▢ Keep shape</span>` +
    '<span class="sp"></span><button class="b" data-act="reset" title="No crop, no rotation, no tilt">Reset</button>' +
    '<button class="b" data-act="cancel">Cancel</button><button class="b pri" data-act="done">Done</button></div>' +
    `<div class="vals">${cropVals(st)}</div></div>`;
  drawDial();
  const turnTo = (deg) => {                     // the crop stays on the same part of the picture
    const own = toOwn(st.base, st.rot / 90);
    st.rot = ((deg % 360) + 360) % 360;
    st.scr = toScreen(own, st.rot / 90);
    st0Base();
    fitWindow(st.base);
    drawCropEditor();
  };
  el.querySelectorAll('[data-rot]').forEach((b) => b.addEventListener('click', () => turnTo(Number(b.dataset.rot))));
  const dial = el.querySelector('.dial');
  dial.addEventListener('wheel', (e) => { e.preventDefault(); tiltTo(st.tilt + (e.deltaY < 0 ? 1 : -1) * (e.shiftKey ? 1 : 0.1)); }, { passive: false });
  dial.addEventListener('mousedown', (e) => {          // drag the ruler: the numbers follow the mouse
    e.preventDefault(); e.stopPropagation();
    // a second click within 400 ms (the mouse barely moved): back to 0° (told here: a browser double-click
    // gets lost when the ruler is redrawn between the clicks)
    const now = Date.now(), lc = cropEd.lastDial;
    cropEd.lastDial = { t: now, x: e.clientX };
    if (lc && now - lc.t < 400 && Math.abs(e.clientX - lc.x) < 5) { cropEd.lastDial = null; tiltTo(0); return; }
    const x0 = e.clientX, t0 = st.tilt;
    dial.classList.add('dragging');
    const move = (ev) => tiltTo(t0 - (ev.clientX - x0) / DIAL_PX);
    const up = () => {
      document.removeEventListener('mousemove', move);
      document.removeEventListener('mouseup', up);
      dial.classList.remove('dragging');
    };
    document.addEventListener('mousemove', move);
    document.addEventListener('mouseup', up);
  });
  el.querySelectorAll('.chip').forEach((x) => x.addEventListener('click', () => { st[x.dataset.opt] = !st[x.dataset.opt]; drawCropEditor(); }));
  el.querySelector('[data-act="reset"]').addEventListener('click', () => {
    st.rot = 0;
    st.tilt = 0;
    const L = pipSet.lay[st.kind], was = L.crop;
    L.crop = null;
    st.scr = toScreen(cropOf(st.kind, true), 0);      // the camera's default crop, not turned
    L.crop = was;
    st0Base();
    drawCropEditor();
  });
  el.querySelector('[data-act="cancel"]').addEventListener('click', () => closeCropEditor(false));
  el.querySelector('[data-act="done"]').addEventListener('click', () => closeCropEditor(true));
  const nx = el.querySelector('.next');
  if (nx) nx.addEventListener('click', () => {
    if (st.busy || !st.paths.length) return;
    st.ti += 1;
    if (st.ti >= STILL_AT.length) { st.ti = 0; st.pi = (st.pi + 1) % st.paths.length; fitWindow(st.base); }   // (another clip: its shape)
    st.label = 'Taking a still…';
    drawCropEditor();
    loadStill();
  });
}
// the ruler: a tick every 0.5°, longer every degree, numbered every 5°, the angle on the blue mark in the middle
function drawDial() {
  const st = cropEd.st, el = cropEd.el, dial = el && el.querySelector('.dial');
  if (!st || !dial) return;
  const W = dial.clientWidth || 600, mid = W / 2, out = [];
  for (let k = -2 * TILT_MAX; k <= 2 * TILT_MAX; k++) {
    const v = k / 2, x = mid + (v - st.tilt) * DIAL_PX;
    if (x < -2 || x > W + 2) continue;
    const five = k % 10 === 0, whole = k % 2 === 0;
    out.push(`<i class="t${five ? ' m' : ''}" style="left:${x.toFixed(1)}px;height:${five ? 13 : whole ? 8 : 5}px"></i>`);
    if (five) out.push(`<span class="n" style="left:${x.toFixed(1)}px">${v ? (v > 0 ? '+' : '−') + Math.abs(v) : 0}°</span>`);
  }
  dial.innerHTML = out.join('') + '<i class="mk"></i>';
  el.querySelector('.dialv').innerHTML = `${tiltText(st.tilt)} <small>· drag the ruler to tilt · double-click: 0°</small>`;
}
// keep a window change inside the turned picture: as far along the change from c0 to c1 as fits
function towardInside(c0, c1) {
  const st = cropEd.st;
  if (!st.tilt) return c1;
  const [aw, ah] = shownSize(st);
  if (cropInside(c1, aw, ah, st.tilt)) return c1;
  const at = (f) => ({ t: c0.t + (c1.t - c0.t) * f, r: c0.r + (c1.r - c0.r) * f, b: c0.b + (c1.b - c0.b) * f, l: c0.l + (c1.l - c0.l) * f });
  let lo = 0, hi = 1;
  for (let k = 0; k < 30; k++) { const m = (lo + hi) / 2; if (cropInside(at(m), aw, ah, st.tilt)) lo = m; else hi = m; }
  return at(lo);
}
function cropDragStart(e) {
  const st = cropEd.st, stage = cropEd.el.querySelector('.stage');
  const h = e.target.closest('[data-h]');
  if (!st || !stage || !h || !stage.contains(h)) return;
  e.preventDefault();
  const mode = h.dataset.h, rect = stage.getBoundingClientRect(), c0 = Object.assign({}, st.scr);
  const ratio0 = ((100 - c0.l - c0.r) * rect.width) / ((100 - c0.t - c0.b) * rect.height);   // the window's shape
  const x0 = e.clientX, y0 = e.clientY;
  const clamp = (v) => Math.max(0, Math.min(98, v));
  const MIN = 3;                                  // smallest window, % of the frame
  // the window for a mouse move of dx, dy (% of the frame), before any limit
  const calc = (dx, dy) => {
    let { t, r, b, l } = c0;
    if (mode === 'move') {                        // the whole window, inside the frame
      const mx = Math.max(-l, Math.min(r, dx)), my = Math.max(-t, Math.min(b, dy));
      l += mx; r -= mx; t += my; b -= my;
    } else {
      const hz = /l|r/.test(mode) ? (mode.includes('r') ? -dx : dx) : 0;   // how much the dragged side moves in
      const vt = /t|b/.test(mode) ? (mode.includes('b') ? -dy : dy) : 0;
      if (mode.includes('l')) { l += hz; if (st.sym) r += hz; }
      if (mode.includes('r')) { r += hz; if (st.sym) l += hz; }
      if (mode.includes('t')) { t += vt; if (st.sym) b += vt; }
      if (mode.includes('b')) { b += vt; if (st.sym) t += vt; }
      if (st.keep) {                              // hold the window's shape: the other direction follows, around its centre
        if (hz && !vt) {
          const wpx = (100 - l - r) / 100 * rect.width, hp = wpx / ratio0 / rect.height * 100, cy = c0.t + (100 - c0.t - c0.b) / 2;
          t = cy - hp / 2; b = 100 - t - hp;
        } else if (vt) {
          const hpx = (100 - t - b) / 100 * rect.height, wp = hpx * ratio0 / rect.width * 100, cx = c0.l + (100 - c0.l - c0.r) / 2;
          l = cx - wp / 2; r = 100 - l - wp;
        }
      }
    }
    return { t, r, b, l };
  };
  const [aw, ah] = shownSize(st);
  const fine = (c) => ['t', 'r', 'b', 'l'].every((f) => c[f] >= -1e-6 && c[f] <= 98) &&
    100 - c.l - c.r >= MIN && 100 - c.t - c.b >= MIN && cropInside(c, aw, ah, st.tilt);
  const move = (ev) => {
    const dx = (ev.clientX - x0) / rect.width * 100, dy = (ev.clientY - y0) / rect.height * 100;
    if (st.keep && mode !== 'move') {
      // Keep shape: no side is ever pushed back on its own (that would change the shape): the drag stops where
      // the first side meets the picture's edge (the turned picture's, when tilted)
      let c = calc(dx, dy);
      if (!fine(c)) {
        let lo = 0, hi = 1;
        for (let k = 0; k < 30; k++) { const m = (lo + hi) / 2; if (fine(calc(dx * m, dy * m))) lo = m; else hi = m; }
        c = calc(dx * lo, dy * lo);
      }
      ['t', 'r', 'b', 'l'].forEach((f) => { c[f] = Math.max(0, c[f]); });
      st.scr = c;
    } else {
      let { t, r, b, l } = calc(dx, dy);
      [t, r, b, l] = [t, r, b, l].map(clamp);
      if (100 - l - r < MIN || 100 - t - b < MIN) return;
      st.scr = towardInside(c0, { t, r, b, l });  // tilted: it stops where a corner would leave the picture
    }
    drawCropStage();
  };
  const up = () => {
    document.removeEventListener('mousemove', move);
    document.removeEventListener('mouseup', up);
    st0Base();                                  // the window as dragged (already inside the turned picture)
    drawCropEditor();
  };
  document.addEventListener('mousemove', move);
  document.addEventListener('mouseup', up);
}
function drawCropStage() {                      // while dragging: only the picture's turn, the window, the dims and the values move
  const el = cropEd.el, st = cropEd.st, c = st.scr;
  const d = el.querySelectorAll('.dim'), win = el.querySelector('.win'), img = el.querySelector('.stage img');
  Object.assign(d[0].style, { height: `${c.t}%` });
  Object.assign(d[1].style, { height: `${c.b}%` });
  Object.assign(d[2].style, { top: `${c.t}%`, width: `${c.l}%`, height: `${100 - c.t - c.b}%` });
  Object.assign(d[3].style, { top: `${c.t}%`, width: `${c.r}%`, height: `${100 - c.t - c.b}%` });
  Object.assign(win.style, { left: `${c.l}%`, top: `${c.t}%`, width: `${100 - c.l - c.r}%`, height: `${100 - c.t - c.b}%` });
  if (img) img.style.transform = `translate(-50%,-50%) rotate(${st.rot + st.tilt}deg)`;
  el.querySelector('.stage').classList.toggle('tilted', !!st.tilt);
  el.querySelector('.vals').textContent = cropVals(st);
}

function selectAction(a) {
  if (prog.running) return;
  action = a;
  ['build', 'sync', 'place'].forEach((b) => $(b).classList.toggle('primary', b === a));
  $('actionhelp').textContent = ACTIONS[a].short;
  $('actionhelp').title = ACTIONS[a].help;
  $('camgo').textContent = ACTIONS[a].start;
  drawPip();
  readyCheck();
  refreshCams(true);                         // Sync looks at the clips the selection overlaps too
}
['build', 'sync', 'place'].forEach((b) => $(b).addEventListener('click', () => selectAction(b)));

$('camgo').addEventListener('click', () => {
  if (prog.running || $('camgo').disabled) return;
  if (cams.busy) { cams.startAfter = true; return; }      // the list is refreshing: start right after
  const roles = rolesNow(), ctx = cams.ctx;
  if (!ctx) return;
  const run = { build: runBuild, sync: runSync, place: runPlace }[action];
  busy(() => run(roles, ctx));
});

async function runSync(roles, ctx) {
  const seq = ctx.seq;
  const fps = 254016000000 / seq.tpf;
  stage(0, 0.85);
  bar(0, 'Analysing the selected flights');
  const res = await runPython({ fps, clips: seq.clips, dvr: cfg.dvr, action: cfg.action, roles,
    lead: cfg.lead, prior_window: cfg.prior_window, only_selected: true, osd_search: cfg.osd_search || 'auto',
    dvr_audio: micPaths() },
    onPython);
  if (res.error) {
    $('log').textContent = (res.log || []).join('\n') + (res.trace ? '\n' + res.trace : '');
    throw new Error(res.error);
  }
  prog.stopped = !!res.stopped;
  const rows = res.rows;
  live.synced = rows.filter((r) => r.status === 'in sync').length;
  const todo = rows.filter((x) => x.status === 'move').sort((a, b) => a.order - b.order);
  stage(0.85, pipSet.on.sync ? 0.95 : 1);
  for (const [k, r] of todo.entries()) {
    bar(k / Math.max(1, todo.length), `Moving <b>${esc(r.dvr)}</b>`);
    const out = await evalES(`fpv_move(${JSON.stringify(r.movers.join('|'))}, ${r.move_frames})`);
    if (out === 'ok') { r.status = 'moved'; live.synced++; drawLive(); }
    else { r.status = 'error'; r.why = out; }
  }
  render(rows);
  if (pipSet.on.sync) {                       // then the PiP layout on what was synced
    stage(0.95, 1);
    const ids = new Set(rows.filter((r) => r.status === 'moved' || r.status === 'in sync').flatMap((r) => r.movers || [r.id]));
    const role = roleOfPath();
    const now = await readSequence(true);
    const clips = now.clips.filter((c) => c.kind === 'video' && laid(role[c.path]) &&
      (role[c.path] === 'hd' ? c.selected : ids.has(c.id)));
    await corner(now, clips.map((c) => [c, role[c.path]]));
  }
  const n = (s) => rows.filter((r) => r.status === s).length;
  if (!rows.length) status('Nothing to sync: select DVR or stickcam clips placed over their HD footage.', 'blocked');
  else status((res.stopped ? 'Stopped early: ' : '') + `${n('moved')} moved, ${n('in sync')} already in sync, ` +
    `${n('skipped') + n('blocked') + n('error')} need a look.`, n('moved') ? 'moved' : '');
}

// Edges of different cameras less than ALIGN_PX apart (the HD's bottom at 405.75, the stickcam's at 406.5: the
// same line in the preview) go to the same whole pixel, else each is rounded on its own (406 and 407) and the
// render shows a 1 px step where they meet. items: [{ kind, p0 }], their p0.vis changed in place; the frame's
// borders are left to snapPx.
const ALIGN_PX = 1.5;
function alignEdges(items, W, H) {
  [[0, 2, W], [1, 3, H]].forEach(([i, j, S]) => {
    const es = [];
    items.forEach((it) => {
      const v = it.p0.vis;
      [[v[i], 's'], [v[i] + v[j], 'e']].forEach(([x, side]) => { if (x > 1 && x < S - 1) es.push({ x, side, it }); });
    });
    es.sort((a, b) => a.x - b.x);
    for (let a = 0; a < es.length;) {
      let b = a;
      while (b + 1 < es.length && es[b + 1].x - es[a].x <= ALIGN_PX) b++;
      const g = es.slice(a, b + 1);
      if (new Set(g.map((e) => e.it.kind)).size > 1) {
        const t = Math.round(g.reduce((n, e) => n + e.x, 0) / g.length);
        g.forEach((e) => {
          const v = e.it.p0.vis = e.it.p0.vis.slice();
          if (e.side === 's') { v[j] += v[i] - t; v[i] = t; } else v[j] = t - v[i];
        });
      }
      a = b + 1;
    }
  });
}
// PiP Layout: each clip laid out as its camera's layout says (fill / fit the frame, or its width in px at
// its spot, flush with the frame's edges) and cropped. A camera on None can't be in the selection (Start is off).
// clips: [[{ id, path }, 'hd' | 'dvr' | 'stick']] in sequence seq. Returns the failures.
async function corner(seq, clips) {
  const sizes = {};
  const size = async (p) => { if (!(p in sizes)) sizes[p] = (await probeSize(p)) || srcSize(roleOfPath()[p] || 'dvr'); return sizes[p]; };
  const bad = [], jobs = [];
  clips = clips.filter(([, kind]) => laid(kind));
  if (!clips.length) return bad;
  bar(0, `PiP layout: ${clips.length} clip${clips.length === 1 ? '' : 's'}`);
  const items = [];
  for (const [c, kind] of clips) {
    const [w, h] = await size(c.path);
    items.push({ c, kind, w, h, p0: placement(kind, w, h, seq.width, seq.height) });
  }
  alignEdges(items.filter((it) => pipSet.lay[it.kind].mode !== 'unchanged'), seq.width, seq.height);
  for (const { c, kind, w, h, p0 } of items) {
    const L = pipSet.lay[kind];
    const p = L.mode === 'unchanged' ? p0 : snapPx(p0, w, h, seq.width, seq.height), cr = p.crop;
    // the turn is always set (0 when the layout has none): placement() works it out for that turn, so a turn left
    // on the clip in Premiere (by hand, or an earlier layout) would put it somewhere else
    const rot = L.mode === 'unchanged' ? null : Number(L.rot) || 0;
    const tilt = Math.round(tiltOf(kind) * 100) / 100;
    const text = (L.mode === 'width' ? `${ANCHOR_NAME[L.at]} · ${pctOf(p.vw, seq.width)} %` : MODE_NAME[L.mode]) + (rot ? ` · ${rot}°` : '') +
      (tilt ? ` · tilt ${tilt > 0 ? '+' : ''}${tilt}°` : '');
    jobs.push({ c, text, args: [c.id, p.sc * 100, p.x / seq.width, p.y / seq.height, cr.t, cr.r, cr.b, cr.l, rot, tilt] });
  }
  // every clip in one call, like pasting attributes on a selection (one sequence walk, one screen redraw)
  const raw = String(await evalES(`fpv_placeAll(${JSON.stringify(jobs.map((j) => j.args))})`));
  let outs;
  try { outs = JSON.parse(raw); } catch (e) { outs = raw; }
  if (!Array.isArray(outs)) outs = jobs.map(() => String(outs));
  for (const [k, { c, text }] of jobs.entries()) {
    const out = String(outs[k] || 'error: no answer');
    const ok = out.startsWith('ok');
    finalChip(c.path, ok ? 'ok' : 'bad', ok ? text : out, 'pip');
    if (!ok) bad.push(`${base(c.path)} (${out})`);
  }
  drawLiveNow();
  return bad;
}

async function runPlace(roles, ctx) {
  // the roles are remembered as for the other actions (the corner itself doesn't need the analysis)
  runPython({ mode: 'cameras', paths: ctx.paths, dvr: cfg.dvr, save_roles: roles }).catch(() => {});
  const seq = await readSequence(true);                    // where the clips are now
  const role = roleOfPath();
  const sel = seq.clips.filter((c) => c.kind === 'video' && c.path && c.selected);
  const clips = layKinds().filter(laid).flatMap((kind) => sel.filter((c) => role[c.path] === kind).map((c) => [c, kind]));
  if (!clips.length) return status('Nothing to lay out: select the HD, stickcam or DVR clips.', 'blocked');
  setFiles(clips.map(([c, k]) => ({ p: c.path, r: k })));
  const bad = await corner(seq, clips);
  status(`${clips.length - bad.length} laid out` + (bad.length ? `; not done: ${bad.join(', ')}.` : '.'),
    bad.length ? 'error' : 'moved');
}


async function runBuild(roles, ctx) {
  const { seq, paths } = ctx;
  const fps = 254016000000 / seq.tpf;
  const tpf = seq.tpf;
  stage(0, 0.8);
  bar(0, `Analysing ${paths.length} clips`);
  const res = await runPython({ mode: 'build', fps, paths, dvr: cfg.dvr, action: cfg.action, roles, dvr_audio: micPaths(),
    lead: cfg.lead, gap: cfg.gap || 30, osd_search: cfg.osd_search || 'auto' }, onPython);
  if (res.error) {
    $('log').textContent = (res.log || []).join('\n') + (res.trace ? '\n' + res.trace : '');
    throw new Error(res.error);
  }
  prog.stopped = !!res.stopped;

  // replace the selection in place: the layout starts where the first selected clip started; if it
  // would run into clips that weren't selected, those get pushed later (they keep their order and
  // spacing). Only if a clip runs across that spot does the layout go after the end of the sequence.
  stage(0.8, 0.95);
  bar(0, 'Taking the selected clips out');
  const span = Math.max(...res.placements.map((p) => p.est_start + p.length));
  // the clips selected when Start was pressed (still images and clips without a file stay put)
  const picked = seq.clips.filter((c) => c.kind === 'video' && c.selected && c.path && !isImage(c.path)).map((c) => c.id);
  const tk = String(await evalES(`fpv_takeClips(${JSON.stringify(JSON.stringify(picked))})`));
  if (tk.startsWith('missing: ')) {
    const gone = new Set(tk.slice(9).split(','));
    const names = [...new Set(seq.clips.filter((c) => gone.has(c.id)).map((c) => base(c.path)))];
    throw new Error(`${names.join(', ')} left the sequence during the run, so nothing was changed. ` +
      'Start again: it goes much faster the second time.');
  }
  if (!tk.startsWith('ok')) throw new Error(tk);
  let base0 = Math.round(Number(tk.slice(4)) / tpf);
  let note = '';
  if (String(await evalES(`fpv_isFree(${base0 * tpf}, ${(base0 + span + 1) * tpf})`)) !== 'free') {
    const gapF = Math.round((cfg.gap || 30) * fps);
    bar(0, 'Making room: pushing the later clips right');
    const push = String(await evalES(`fpv_pushAfter(${base0 * tpf}, ${(base0 + span + gapF) * tpf})`));
    if (push.startsWith('ok')) {
      const secs = Math.round(Number(push.slice(4)) / tpf / fps);
      if (secs > 0) note = ` The clips after them were pushed ${secs} s later to make room.`;
    } else {                           // can't push them (a clip runs across that spot, or Premiere said no):
      // the selected clips are already out, so they go after the end of the sequence instead of nowhere
      const end = Math.ceil(Number(await evalES('fpv_seqEnd()')) / tpf);
      base0 = (Number.isFinite(end) ? end : base0 + span) + gapF;
      note = push.startsWith('blocked')
        ? ` They went after the end of the sequence: ${push.slice(9)}, so the later clips couldn't be pushed.`
        : ` They went after the end of the sequence: the later clips couldn't be pushed (${push}).`;
      if (!push.startsWith('blocked')) logLine('push: ' + push);
    }
  }
  const topTrack = Math.max(...res.placements.map((p) => p.track));
  const tr = String(await evalES(`fpv_ensureTracks(${topTrack})`));
  if (!tr.startsWith('ok')) logLine('tracks: ' + tr);
  // the clips synced to an HD clip (DVR, stickcam): counted as synced once they're in place
  const syncedPaths = new Set(res.report.filter((r) => r.how !== 'no match')
    .map((r) => r.dvr_path || r.stick_path).filter(Boolean));
  // DVRs first, so the HD sound wins wherever the DVR sound landed on the same audio track
  const order = res.placements.filter((p) => p.track > 1).concat(res.placements.filter((p) => p.track === 1));
  const ends = {};                                  // per track: end of the piece just placed
  const notPut = [];                                // one clip Premiere wouldn't take back doesn't stop the others
  let n = 0;
  for (const p of order) {
    bar(n / order.length, `Placing ${++n}/${order.length}: <b>${esc(base(p.path))}</b>`);
    const ticks = p.after_previous && ends[p.track] !== undefined ? ends[p.track] : (base0 + p.start) * tpf;
    let out;
    try { out = String(await evalES(`fpv_put(${JSON.stringify(p.path)}, ${p.track - 1}, ${ticks})`)); } catch (e) { out = 'error: ' + e.message; }
    if (!out.startsWith('ok')) { notPut.push(base(p.path)); logLine(`put back ${base(p.path)}: ${out}`); continue; }
    ends[p.track] = Number(out.slice(4));
    if (!p.after_previous && syncedPaths.has(p.path)) { live.synced++; drawLive(); }
  }
  if (notPut.length && notPut.length === order.length) {     // Premiere took nothing back: say so plainly
    throw new Error("Premiere wouldn't take any clip back into the timeline (" + notPut.slice(0, 2).join(', ') + '…). ' +
      'They are all still in the Project panel: Ctrl+Z in Premiere puts the sequence back as it was.');
  }
  let putWarn = '';
  if (notPut.length) {
    putWarn = `${plural(notPut.length, 'clip')} couldn't be put back in the timeline (${notPut.slice(0, 3).join(', ')}` +
      `${notPut.length > 3 ? '…' : ''}): ${notPut.length === 1 ? "it's" : "they're"} still in the Project panel, drag ${notPut.length === 1 ? 'it' : 'them'} back in.`;
  }
  const from = base0 * tpf, to = (base0 + span + 1) * tpf;
  bar(1, 'Removing the sound you turned off');
  const dvrFiles = new Set(live.files.filter((f) => f.r === 'dvr').map((f) => f.p));
  // by full path: names like DJI_0001.MP4 can be in several folders
  const muted = [...new Set(paths.filter((p_) => new Set(mutedPaths()).has(p_)))];
  if (muted.length) {
    const out = String(await evalES(`fpv_dropAudioPaths(${JSON.stringify(muted.join('\n'))}, ${from}, ${to})`));
    if (!out.startsWith('ok')) logLine('remove sound: ' + out);
  }
  stage(0.95, 1);
  // PiP layout (when ticked) on the clips just placed: every DVR, and the stickcam clips that were lined up
  if (pipSet.on.build) {
    const sndKind = new Map(res.report.filter((r) => r.stick && r.how !== 'no match').map((r) => [r.stick_path, r.cam || 'stick']));
    const noHD = res.report.some((r) => r.no_hd);      // the DVR is the main picture then: it stays full size
    const now = await readSequence(true);
    const placed = now.clips.filter((c) => c.kind === 'video' && c.path && c.start >= base0 && c.start < base0 + span + 1);
    const role = roleOfPath();
    await corner(now, placed.filter((c) => !noHD && role[c.path] === 'hd' && !dvrFiles.has(c.path)).map((c) => [c, 'hd'])
      .concat(placed.filter((c) => !noHD && dvrFiles.has(c.path)).map((c) => [c, 'dvr']))
      .concat(placed.filter((c) => sndKind.has(c.path)).map((c) => [c, sndKind.get(c.path)])));
  }
  const once = res.report.filter((r) => !r.also);   // a clip under several flights: one line, its flights named
  const flightsOf = (r) => [r.action].concat(res.report.filter((x) => x.also && x.stick_path === r.stick_path).map((x) => x.action));
  const rows = once.map((r) => {
    if (r.stick) {
      const w = r.kind === 'ground' ? roleName(r.cam).toLowerCase() : 'stickcam';
      return r.how === 'no match'
        ? { dvr: r.stick, path: r.stick_path, status: r.unread ? 'not analysed' : 'no match', detail: `${w}, placed at the end` }
        : { dvr: r.stick, path: r.stick_path, status: 'matched', detail: `${w} · ${flightsOf(r).join(' + ')} · lined up by sound` };
    }
    return r.how === 'no match'
      ? { dvr: r.dvr || r.action, path: r.path, status: r.unread ? 'not analysed' : 'no match',
          detail: `${r.kind}, ` + (r.unread ? 'stopped before it was read; placed in recording order' : 'placed in recording order') }
      : { dvr: r.dvr, path: r.dvr_path, status: (r.how === 'order' || r.how === 'motion only' || /no ARMED/.test(r.how)) ? 'check' : 'matched',
          detail: r.how };
  });
  render(rows);
  const flights = once.filter((r) => r.how !== 'no match' && !r.stick);
  const sticks = once.filter((r) => r.how !== 'no match' && r.stick && r.kind !== 'ground');
  const grounds = once.filter((r) => r.how !== 'no match' && r.kind === 'ground');
  const pl = (k, w) => `${k} ${w}${k === 1 ? '' : 's'}`;
  const unread = once.filter((r) => r.unread).length;
  const skipped = once.filter((r) => r.skipped).length;
  // base clips (HD, or the DVR without HD) with nothing synced to them aren't a failure: said apart
  const baseKind = baseOf(live.files) === 'hd' ? 'HD' : 'DVR';
  const free = (r) => r.how === 'no match' && !r.unread && !r.skipped;
  const alone = once.filter((r) => free(r) && r.kind === baseKind).length;
  const lone = once.filter((r) => free(r) && r.kind !== baseKind).length;
  const noHDrun = res.report.some((r) => r.no_hd);
  status((res.stopped ? 'Stopped early: ' : '') + (noHDrun
      ? `${pl(sticks.length + grounds.length, sticks.length ? 'stickcam clip' : 'ground cam clip')} lined up with ${sticks.length + grounds.length === 1 ? 'its' : 'their'} DVR by the goggles' mic`
      : `${pl(flights.length, 'flight')} matched and synced` + (sticks.length ? `, ${pl(sticks.length, 'stickcam clip')} lined up` : '') +
        (grounds.length ? `, ${pl(grounds.length, 'ground cam clip')} lined up` : '')) +
    (lone ? `, ${pl(lone, 'clip')} without a match left in recording order` : '') +
    (skipped ? `, ${pl(skipped, 'clip')} skipped (left in recording order)` : '') +
    (unread ? `, ${pl(unread, 'clip')} not analysed (placed in recording order)` : '') + '.' +
    (alone ? ` ${pl(alone, baseKind + ' clip')} had nothing to sync (left in recording order).` : '') + note, 'moved');
  // without HD footage the goggles' mic is the only way to line up a stickcam: say so when none had one
  if (baseKind === 'DVR' && !sticks.length && !grounds.length && res.report.some((r) => r.stick) && (res.no_mic || []).length) {
    warnLine("No goggles-mic sound on the DVR clips: without HD footage the stickcam can't be lined up.");
  }
  if (putWarn) warnLine(putWarn);
}

selectAction('build');
runPython({ mode: 'check' }).then((r) => { env.ok = !r.error; env.msg = r.error || ''; readyCheck(); })
  .catch((e) => { env.ok = false; env.msg = String(e.message || e).split('\n')[0]; readyCheck(); });
