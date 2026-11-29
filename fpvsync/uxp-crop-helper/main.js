// FPV Sync Crop Helper (UXP, Premiere Pro 25.6+ / 2027).
// Premiere 2027 no longer lets the FPV Sync panel (CEP/ExtendScript) add effects. This small panel does
// only that, through the official UXP API: it asks the FPV Sync panel (a server on 127.0.0.1:47653 that
// only this Mac can reach) for a job every half second, adds the Crop effect to the clips the job names,
// and reports back. FPV Sync then sets the crop values itself, as before.
const ppro = require('premierepro');

const BASES = ['http://127.0.0.1:47653', 'http://localhost:47653'];
let URL_BASE = BASES[0], fails = 0;
const CROP = 'AE.ADBE AECrop';
const CLIP = 1;                                     // Constants.TrackItemType.Clip
let busy = false;

const $ = (id) => document.getElementById(id);
function show(connected, text) {
  $('dot').className = connected ? 'on' : '';
  $('state').textContent = text;
}
const norm = (p) => String(p || '').replace(/\\/g, '/').toLowerCase();

async function hasCrop(chain) {
  const n = chain.getComponentCount();
  for (let i = 0; i < n; i++) {
    if ((await chain.getComponentAtIndex(i).getMatchName()) === CROP) return true;
  }
  return false;
}

// the clips on the given tracks that start at `start` ticks and play `path`
async function matching(tracks, c) {
  const out = [];
  for (const track of tracks) {
    if (!track) continue;
    for (const it of track.getTrackItems(CLIP, false)) {
      const st = await it.getStartTime();
      if (Math.abs(st.ticksNumber - c.start) > (c.tol || 1000)) continue;
      try {
        const p = await ppro.ClipProjectItem.cast(await it.getProjectItem()).getMediaFilePath();
        if (norm(p) === norm(c.path)) out.push(it);
      } catch (e) { /* not a clip with media */ }
    }
  }
  return out;
}
async function videoTracks(seq, only) {
  if (only !== undefined) return [await seq.getVideoTrack(only)];
  const n = await seq.getVideoTrackCount(), out = [];
  for (let i = 0; i < n; i++) out.push(await seq.getVideoTrack(i));
  return out;
}
async function audioTracks(seq) {
  const n = await seq.getAudioTrackCount(), out = [];
  for (let i = 0; i < n; i++) out.push(await seq.getAudioTrack(i));
  return out;
}
// the clip on video track `track` (0-based, or any) that starts at `start` ticks and plays `path`
async function findClip(seq, c) {
  return (await matching(await videoTracks(seq, c.track), c))[0] || null;
}

// select the clips (and the audio of the same file starting there) instead of the current selection
async function selectClips(job) {
  const project = await ppro.Project.getActiveProject();
  const seq = project && await project.getActiveSequence();
  if (!seq) return [{ ok: false, why: 'no active sequence' }];
  const items = [];
  for (const c of job.clips) {
    items.push(...await matching(await videoTracks(seq, c.track), c));
    items.push(...await matching(await audioTracks(seq), c));
  }
  if (!items.length) return [{ ok: false, why: 'clip not found' }];
  let ok = false;
  ppro.TrackItemSelection.createEmptySelection((sel) => {
    for (const it of items) sel.addItem(it, true);
    ok = seq.setSelection(sel);
  });
  return [{ ok: ok !== false, n: items.length }];
}

async function addCrops(job) {
  const project = await ppro.Project.getActiveProject();
  const seq = project && await project.getActiveSequence();
  if (!seq) return job.clips.map(() => ({ ok: false, why: 'no active sequence' }));
  const out = [];
  for (const c of job.clips) {
    try {
      const it = await findClip(seq, c);
      if (!it) { out.push({ ok: false, why: 'clip not found' }); continue; }
      const chain = await it.getComponentChain();
      if (await hasCrop(chain)) { out.push({ ok: true, already: true }); continue; }
      const comp = await ppro.VideoFilterFactory.createComponent(CROP);
      let ok = false;
      project.lockedAccess(() => {
        ok = project.executeTransaction((compound) => {
          compound.addAction(chain.createAppendComponentAction(comp));
        }, 'FPV Sync: add Crop');
      });
      out.push({ ok: !!ok, why: ok ? '' : 'Premiere refused the change' });
    } catch (e) {
      out.push({ ok: false, why: String(e) });
    }
  }
  return out;
}

async function poll() {
  if (busy) return;
  busy = true;
  try {
    const r = await fetch(URL_BASE + '/job', { headers: { 'X-FPV-Sync': '1' } });
    const job = r.status === 200 ? await r.json() : null;
    show(true, 'Connected to FPV Sync');
    if (job && job.id && Array.isArray(job.clips)) {
      const sel = job.kind === 'select';
      if (!sel) show(true, `Adding Crop to ${job.clips.length} clip(s)…`);
      const results = sel ? await selectClips(job) : await addCrops(job);
      await fetch(URL_BASE + '/done', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-FPV-Sync': '1' },
        body: JSON.stringify({ id: job.id, results }),
      });
      const good = results.filter((x) => x.ok).length;
      if (!sel) $('last').textContent = `Last job: Crop on ${good} of ${results.length} clip(s)`;
      show(true, 'Connected to FPV Sync');
    }
  } catch (e) {
    fails++;
    if (fails % 4 === 0) URL_BASE = BASES[(BASES.indexOf(URL_BASE) + 1) % BASES.length];   // try the other address
    if (fails < 5 || fails % 20 === 0) console.error('FPV Sync Crop Helper: ' + URL_BASE + ': ' + (e && e.message || e));
    show(false, 'Waiting for the FPV Sync panel… (' + (e && e.message || e) + ')');
  } finally {
    busy = false;
  }
}

console.log('FPV Sync Crop Helper loaded');
setInterval(poll, 500);
poll();
