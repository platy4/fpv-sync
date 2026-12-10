// ExtendScript side of the FPV Sync panel (runs inside Premiere Pro).
var FPV_TICKS = 254016000000;

function fpv_q(s) {
    s = String(s);
    return '"' + s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/[\r\n\t]/g, ' ') + '"';
}

function fpv_each(seq, fn) {
    var groups = [['video', seq.videoTracks], ['audio', seq.audioTracks]];
    for (var g = 0; g < groups.length; g++) {
        var kind = groups[g][0], tracks = groups[g][1];
        for (var t = 0; t < tracks.numTracks; t++) {
            var clips = tracks[t].clips;
            for (var c = 0; c < clips.numItems; c++) {
                if (fn(kind, t, clips[c]) === false) return;
            }
        }
    }
}

function fpv_find(seq, id) {
    var found = null;
    fpv_each(seq, function (k, t, it) {
        if (it.nodeId === id) { found = it; return false; }
    });
    return found;
}

function fpv_size(seq, vertical) {
    var v = vertical ? seq.frameSizeVertical : seq.frameSizeHorizontal;
    if (!v) {
        try { var s = seq.getSettings(); v = vertical ? s.videoFrameHeight : s.videoFrameWidth; } catch (e) {}
    }
    return Number(v) || (vertical ? 2160 : 3840);
}

// Describe every clip in the active sequence as JSON (no JSON object in ExtendScript).
function fpv_dump() {
    var seq = app.project.activeSequence;
    if (!seq) return '{"error":"Open the sequence you want to sync first."}';
    var tpf = Number(seq.timebase);
    var parts = [];
    fpv_each(seq, function (kind, t, it) {
        var path = '';
        try { path = it.projectItem.getMediaPath(); } catch (e) {}
        var linked = [];
        try {
            var li = it.getLinkedItems();
            if (li) for (var k = 0; k < li.numItems; k++) linked.push(fpv_q(li[k].nodeId));
        } catch (e) {}
        var sel = false;
        try { sel = it.isSelected(); } catch (e) {}
        parts.push('{"id":' + fpv_q(it.nodeId) + ',"kind":"' + kind + '","track":' + t +
            ',"name":' + fpv_q(it.name) + ',"path":' + fpv_q(path) +
            ',"start":' + Math.round(Number(it.start.ticks) / tpf) +
            ',"end":' + Math.round(Number(it.end.ticks) / tpf) +
            ',"src0":' + (Number(it.inPoint.ticks) / FPV_TICKS) +
            ',"selected":' + (sel ? 'true' : 'false') +
            ',"linked":[' + linked.join(',') + ']}');
    });
    return '{"tpf":' + tpf + ',"seq":' + fpv_q(seq.name) +
        ',"width":' + fpv_size(seq, 0) + ',"height":' + fpv_size(seq, 1) +
        ',"clips":[' + parts.join(',') + ']}';
}

// A cheap fingerprint of the open sequence and what's selected in it, so the panel only
// re-estimates the button times when something changed.
function fpv_selSig() {
    var seq = app.project.activeSequence;
    if (!seq) return '';
    var ids = [];
    fpv_each(seq, function (kind, t, it) {
        try { if (it.isSelected()) ids.push(it.nodeId); } catch (e) {}
    });
    return seq.sequenceID + ':' + ids.length + ':' + ids.join(',');
}

// Find an effect on a clip: by match name first, then by (possibly localised) display name.
function fpv_comp(it, matchName, nameRe) {
    var comps = it.components, i;
    for (i = 0; i < comps.numItems; i++) {
        if (comps[i].matchName === matchName) return comps[i];
    }
    for (i = 0; i < comps.numItems; i++) {
        if (nameRe && nameRe.test(comps[i].displayName)) return comps[i];
    }
    return null;
}

function fpv_listComps(it) {
    var out = [], comps = it.components;
    for (var i = 0; i < comps.numItems; i++) out.push(comps[i].displayName + '=' + comps[i].matchName);
    return out.join(', ');
}

// Add the Crop effect through the QE DOM (the regular API can't add effects). Returns a status text.
function fpv_addCrop(seq, it) {
    try {
        app.enableQE();
        var eff = null, tried = [], names = ['Crop', 'Recadrage'];
        try {
            var list = qe.project.getVideoEffectList();
            for (var l = 0; l < list.length; l++) {
                if (/^(crop|recadrage|recadrer|zuschneiden|recortar|ritaglia)$/i.test(list[l])) names.unshift(list[l]);
            }
        } catch (e) { tried.push('no effect list'); }
        for (var n = 0; n < names.length && !eff; n++) {
            try { eff = qe.project.getVideoEffectByName(names[n]); } catch (e) { eff = null; }
            tried.push(names[n] + (eff ? ' found' : ' missing'));
        }
        if (!eff) return 'crop effect not found (' + tried.join(', ') + ')';
        var vt = seq.videoTracks;
        for (var t = 0; t < vt.numTracks; t++) {
            var clips = vt[t].clips;
            for (var c = 0; c < clips.numItems; c++) {
                if (clips[c].nodeId !== it.nodeId) continue;
                // the c-th real clip on the QE track (QE also lists the gaps as 'Empty')
                var qt = qe.project.getActiveSequence().getVideoTrackAt(t), seen = -1;
                for (var k = 0; k < qt.numItems; k++) {
                    var q = qt.getItemAt(k);
                    if (!q || q.type === 'Empty') continue;
                    seen++;
                    if (seen === c) {
                        q.addVideoEffect(eff);
                        return 'added';
                    }
                }
                return 'QE clip not found on track ' + (t + 1);
            }
        }
        return 'clip not found for QE';
    } catch (e) {
        return 'QE error: ' + e;
    }
}

// Scale + position a clip (position normalised 0..1 of the sequence frame) and crop it.
function fpv_place(id, scale, x, y, cropTop, cropRight) {
    var seq = app.project.activeSequence;
    if (!seq) return 'error: no active sequence';
    var it = fpv_find(seq, id);
    if (!it) return 'error: clip not found';
    var steps = [];
    try {
        var m = fpv_comp(it, 'AE.ADBE Motion', /^(motion|trajectoire)$/i);
        if (!m) return 'error: no Motion effect (' + fpv_listComps(it) + ')';
        m.properties[0].setValue([x, y], true);     // Position
        m.properties[1].setValue(scale, true);      // Scale
        var pos = m.properties[0].getValue(), sc = m.properties[1].getValue();
        steps.push('position ' + pos + ' scale ' + sc);
    } catch (e) {
        return 'error: motion: ' + e + ' (' + fpv_listComps(it) + ')';
    }
    if (cropTop > 0 || cropRight > 0) {
        var cropRe = /^(crop|recadrage)$/i;
        var c = fpv_comp(it, 'AE.ADBE AECrop', cropRe);
        if (!c) {
            var r = fpv_addCrop(seq, it);
            steps.push('crop ' + r);
            it = fpv_find(seq, id);
            c = fpv_comp(it, 'AE.ADBE AECrop', cropRe);
        }
        if (!c) return 'placed; crop failed: ' + steps.join('; ') + ' [' + fpv_listComps(it) + ']';
        try {
            c.properties[1].setValue(cropTop, true);    // Top
            c.properties[2].setValue(cropRight, true);  // Right
            steps.push('crop top ' + c.properties[1].getValue() + ' right ' + c.properties[2].getValue());
        } catch (e) {
            return 'placed; crop values failed: ' + e;
        }
    }
    return 'ok: ' + steps.join('; ');
}

// Motion's Rotation property: 5th in Motion (Position, Scale, Scale Width, Uniform Scale, Rotation), checked
// by its (possibly localised) name in case the order differs. (From Marvv90's pull request #2.)
function fpv_rotProp(m) {
    var re = /^(rotation|drehung|rotación|rotazione|rotação|回転|旋转)$/i, p = m.properties;
    if (p.numItems > 4 && re.test(p[4].displayName)) return p[4];
    for (var i = 0; i < p.numItems; i++) if (re.test(p[i].displayName)) return p[i];
    return p.numItems > 4 ? p[4] : null;
}

// PiP for many clips in one call, the way "paste attributes" does it: the sequence is walked once, the
// effects looked up once, missing ones added in one pass, and the values set without redrawing the screen
// until the last one. jobs: [[id, scale, x, y, cropTop, cropRight, cropBottom, cropLeft, rotation, tilt], ...]
// (crop in %; a clip that already has a Crop gets the new values, 0 included; rotation: Motion's quarter turns,
// null leaves it as it is). tilt: a fine turn in degrees (a crooked stickcam). It can't be Motion's rotation:
// Motion comes after the effects, so it would turn the cropped window too (a tilted box with empty corners).
// It is a Transform effect placed BEFORE the Crop: the picture turns inside its own frame, then the Crop cuts a
// straight window out of it (the panel keeps that window inside the turned picture: no empty pixels).
// Effects can't be reordered from a script and their order can't be read (see missing() below), so a tilted
// clip gets its Crops and Transforms removed and added again, Transform first. Returns a JSON array of per-clip results ('ok: ...' or an error), in the order given.
var FPV_CROP_RE = /^(crop|recadrage|zuschneiden|recortar|ritaglia)$/i;
var FPV_XFORM_RE = /^(transform|transformer|transformieren|transformar|trasforma)$/i;
function fpv_compsOf(it, matchName, nameRe) {   // every effect of that kind on the clip (NOT in stack order)
    var comps = it.components, out = [];          // matchName: one name or a list (Transform is AE.ADBE Geometry or Geometry2)
    var names = typeof matchName === 'string' ? [matchName] : matchName;
    for (var i = 0; i < comps.numItems; i++) {
        var hit = false;
        for (var n = 0; n < names.length; n++) if (comps[i].matchName === names[n]) hit = true;
        if (hit || (nameRe && nameRe.test(comps[i].displayName))) out.push({ c: comps[i], i: i });
    }
    return out;
}
var FPV_XFORM_MN = ['AE.ADBE Geometry', 'AE.ADBE Geometry2'];
function fpv_tiltProp(t) {                      // Transform's Rotation (8th: Anchor, Position, Uniform, H, W, Skew, Skew Axis, Rotation)
    var re = /^(rotation|drehung|rotación|rotazione|rotação|回転|旋转)$/i, p = t.properties;
    for (var i = 0; i < p.numItems; i++) if (re.test(p[i].displayName)) return p[i];
    return p.numItems > 7 ? p[7] : null;
}
function fpv_qeEffect(re, names) {              // a QE video effect by (localised) name
    var eff = null;
    try {
        var list = qe.project.getVideoEffectList();
        for (var l = 0; l < list.length; l++) if (re.test(list[l])) names.unshift(list[l]);
    } catch (e) {}
    for (var n = 0; n < names.length && !eff; n++) {
        try { eff = qe.project.getVideoEffectByName(names[n]); } catch (e) { eff = null; }
    }
    return eff;
}
function fpv_placeAll(jobs) {
    var seq = app.project.activeSequence;
    if (!seq) return '"error: no active sequence"';
    var out = [], i, j;
    var index = function () {               // nodeId -> {it, t, c} for the video tracks
        var m = {}, vt = seq.videoTracks;
        for (var t = 0; t < vt.numTracks; t++) {
            var clips = vt[t].clips;
            for (var c = 0; c < clips.numItems; c++) m[clips[c].nodeId] = { it: clips[c], t: t, c: c };
        }
        return m;
    };
    var byId = index(), need = [];
    var wants = function (J) { return J[4] > 0 || J[5] > 0 || Number(J[6]) > 0 || Number(J[7]) > 0; };
    var tiltOf = function (J) { var v = Number(J[9]) || 0; return Math.abs(v) >= 0.05 ? v : 0; };
        // what a clip still needs. A tilted clip is rebuilt: its Crops and Transforms removed, then a Transform and a
    // Crop added, in that order. Premiere stacks added effects in the order they come, but neither the DOM nor
    // QE lists them in stack order (both gave Crop, Transform for a clip showing Transform, Crop), so an existing
    // pair can't be trusted to be in the right order.
    var missing = function (it, J) {
        if (tiltOf(J)) return ['r', 'x', 'c'];
        return wants(J) && !fpv_compsOf(it, 'AE.ADBE AECrop', FPV_CROP_RE).length ? ['c'] : [];
    };
    for (i = 0; i < jobs.length; i++) {
        var f = byId[jobs[i][0]];
        out.push(f ? '' : 'error: clip not found');
        if (f) { var ad = missing(f.it, jobs[i]); if (ad.length) need.push({ f: f, add: ad, J: jobs[i] }); }
    }
    // the missing effects, through the QE DOM (the regular API can't add effects); each is added at the end
    var addNote = '';
    if (need.length) {
        try {
            app.enableQE();
            var effs = { c: fpv_qeEffect(/^(crop|recadrage|recadrer|zuschneiden|recortar|ritaglia)$/i, ['Crop', 'Recadrage']),
                         x: fpv_qeEffect(FPV_XFORM_RE, ['Transform', 'Transformer']) };
            if (!effs.c) addNote = 'crop effect not found';
            var ours = function (qc) {           // a Crop or a Transform (QE component)
                var mn = String(qc.matchName), nm = String(qc.name);
                if (mn === 'AE.ADBE AECrop' || FPV_CROP_RE.test(nm) || FPV_XFORM_RE.test(nm)) return true;
                for (var n = 0; n < FPV_XFORM_MN.length; n++) if (mn === FPV_XFORM_MN[n]) return true;
                return false;
            };
            // one pass per step (remove, Transforms, Crops), the QE items read again for each pass (a second
            // effect added through the same QE item was lost)
            var kinds = ['r', 'x', 'c'];
            for (var pk = 0; pk < kinds.length; pk++) {
                var kind = kinds[pk];
                var ef = effs[kind], qseq = qe.project.getActiveSequence(), qreal = {};
                for (j = 0; j < need.length; j++) {
                    var wantIt = false;
                    for (var a = 0; a < need[j].add.length; a++) if (need[j].add[a] === kind) wantIt = true;
                    if (!wantIt) continue;
                    if (kind !== 'r' && !ef) { if (kind === 'x') addNote = 'transform effect not found'; continue; }
                    var t = need[j].f.t;
                    if (!qreal[t]) {             // the real clips on the QE track (QE also lists the gaps as 'Empty')
                        qreal[t] = [];
                        var qt = qseq.getVideoTrackAt(t);
                        for (var k = 0; k < qt.numItems; k++) {
                            var q = qt.getItemAt(k);
                            if (q && q.type !== 'Empty') qreal[t].push(q);
                        }
                    }
                    var qi = qreal[t][need[j].f.c];
                    if (!qi) continue;
                    if (kind === 'r') {
                        for (var r_ = qi.numComponents - 1; r_ >= 0; r_--) {
                            var qc = qi.getComponentAt(r_);
                            if (qc && ours(qc)) qc.remove();
                        }
                    } else qi.addVideoEffect(ef);
                }
            }
        } catch (e) {
            addNote = 'QE error: ' + e;
        }
        byId = index();                          // the items carry their new effects after a fresh read
    }
    var last = -1;
    for (i = 0; i < jobs.length; i++) if (!out[i]) last = i;
    for (i = 0; i < jobs.length; i++) {
        if (out[i]) continue;
        var J = jobs[i], it = byId[J[0]] && byId[J[0]].it, ui = i === last, steps = [], tilt = tiltOf(J);
        if (!it) { out[i] = 'error: clip not found'; continue; }
        var xs = fpv_compsOf(it, FPV_XFORM_MN, FPV_XFORM_RE), cs = fpv_compsOf(it, 'AE.ADBE AECrop', FPV_CROP_RE);
        var xf = xs.length ? xs[0] : null, cr = cs.length ? cs[0] : null;
        try {
            var mo = fpv_comp(it, 'AE.ADBE Motion', /^(motion|trajectoire)$/i);
            if (!mo) { out[i] = 'error: no Motion effect (' + fpv_listComps(it) + ')'; continue; }
            mo.properties[0].setValue([J[2], J[3]], false);        // Position
            if (J[8] !== null && J[8] !== undefined) {             // Rotation (null: left as it is)
                var rp = fpv_rotProp(mo);
                if (rp) { rp.setValue(Number(J[8]), false); steps.push('rotation ' + J[8]); }
            }
            mo.properties[1].setValue(J[1], ui && !cr);    // Scale
            steps.push('position ' + J[2] + ',' + J[3] + ' scale ' + J[1]);
        } catch (e) {
            out[i] = 'error: motion: ' + e; continue;
        }
        if (tilt && (!xf || !cr)) {
            out[i] = 'placed; tilt failed: ' + (addNote || 'not added') + ' [' + fpv_listComps(it) + ']'; continue;
        }
        try {                                        // the tilt on every Transform (back to 0 where the layout has none)
            for (j = 0; j < xs.length; j++) {
                var tp = fpv_tiltProp(xs[j].c);
                if (tp) tp.setValue(j ? 0 : tilt, false);
            }
            if (tilt) steps.push('tilt ' + tilt);
        } catch (e) {
            out[i] = 'placed; tilt value failed: ' + e; continue;
        }
        for (j = 1; j < cs.length; j++) {           // only one Crop counts: any other one is set to 0
            try { for (var s_ = 0; s_ < 4; s_++) cs[j].c.properties[s_].setValue(0, false); } catch (e) {}
        }
        if (wants(J) && !cr) { out[i] = 'placed; crop failed: ' + (addNote || 'not added') + ' [' + fpv_listComps(it) + ']'; continue; }
        if (cr) {                                    // the four sides (also back to 0 where the layout has none)
            try {
                cr.c.properties[0].setValue(Number(J[7]) || 0, false);   // Left
                cr.c.properties[1].setValue(Number(J[4]) || 0, false);   // Top
                cr.c.properties[2].setValue(Number(J[5]) || 0, false);   // Right
                cr.c.properties[3].setValue(Number(J[6]) || 0, ui);      // Bottom (the last one redraws the screen)
                steps.push('crop ' + J[4] + ' ' + J[5] + ' ' + (J[6] || 0) + ' ' + (J[7] || 0));
            } catch (e) {
                out[i] = 'placed; crop values failed: ' + e; continue;
            }
        }
        out[i] = 'ok: ' + steps.join('; ');
    }
    var parts = [];
    for (i = 0; i < out.length; i++) parts.push(fpv_q(out[i]));
    return '[' + parts.join(',') + ']';
}

// Shift the given track items (ids joined by "|") by a whole number of sequence frames.
// Linked items that Premiere already moved along with the first one are not moved twice.
function fpv_move(idList, frames) {
    var seq = app.project.activeSequence;
    if (!seq) return 'error: no active sequence';
    var tpf = Number(seq.timebase);
    var ids = idList.split('|'), before = {}, i, it;
    for (i = 0; i < ids.length; i++) {
        it = fpv_find(seq, ids[i]);
        if (!it) return 'error: clip not found (' + ids[i] + ')';
        before[ids[i]] = Number(it.start.ticks);
    }
    var shift = new Time();
    shift.ticks = String(frames * tpf);
    for (i = 0; i < ids.length; i++) {
        it = fpv_find(seq, ids[i]);
        if (Math.round((Number(it.start.ticks) - before[ids[i]]) / tpf) === frames) continue;
        it.move(shift);
    }
    var bad = [];
    for (i = 0; i < ids.length; i++) {
        it = fpv_find(seq, ids[i]);
        var d = Math.round((Number(it.start.ticks) - before[ids[i]]) / tpf);
        if (d !== frames) bad.push(it.name + ' moved ' + d);
    }
    return bad.length ? 'error: ' + bad.join('; ') : 'ok';
}

// ------------------------------------------------------- Match & sync selected
var fpvItemsByPath = {};

// Take these clips (ids: the video clips that were selected when the run started, so clicking around in
// the timeline meanwhile changes nothing) and whatever is linked to them (their sound) out of the
// sequence, remembering each file's project item so it can be placed again. Returns 'ok: <first start ticks>'.
function fpv_takeClips(idsJson) {
    var seq = app.project.activeSequence;
    if (!seq) return 'error: open the sequence first';
    fpvItemsByPath = {};
    var want = {}, list = eval('(' + idsJson + ')');
    for (var i = 0; i < list.length; i++) want[list[i]] = true;
    var ids = {}, first = null, n = 0;
    fpv_each(seq, function (kind, t, it) {
        if (kind !== 'video' || !want[it.nodeId]) return;
        ids[it.nodeId] = true;
        n++;
        try { if (it.projectItem) fpvItemsByPath[it.projectItem.getMediaPath()] = it.projectItem; } catch (e) {}
        var st = Number(it.start.ticks);
        if (first === null || st < first) first = st;
        try {
            var li = it.getLinkedItems();
            if (li) for (var k = 0; k < li.numItems; k++) ids[li[k].nodeId] = true;
        } catch (e) {}
    });
    var missing = [];                       // deleted meanwhile: change nothing (half a layout is worse)
    for (var id0 in want) if (!ids[id0]) missing.push(id0);
    if (missing.length) { fpvItemsByPath = {}; return 'missing: ' + missing.join(','); }
    if (!n || first === null) return 'error: nothing was selected when the run started';
    var gone = [];
    fpv_each(seq, function (kind, t, it) { if (ids[it.nodeId]) gone.push(it); });
    for (var g = 0; g < gone.length; g++) gone[g].remove(false, false);
    return 'ok: ' + first;
}

// Is the stretch [fromTicks, toTicks) empty on every track? ('free' / 'busy')
function fpv_isFree(fromTicks, toTicks) {
    var seq = app.project.activeSequence, busy = false;
    fpv_each(seq, function (kind, t, it) {
        if (Number(it.start.ticks) < toTicks && Number(it.end.ticks) > fromTicks) { busy = true; return false; }
    });
    return busy ? 'busy' : 'free';
}

// End of the last clip in the sequence (ticks).
// Make room from fromTicks to toTicks: push every clip that starts at or after fromTicks (all tracks)
// right, just enough that the first of them starts at toTicks. Clips keep their order and spacing.
// Refuses ('blocked: ...') if a clip starts before fromTicks but runs past it (it would be cut).
function fpv_pushAfter(fromTicks, toTicks) {
    var seq = app.project.activeSequence;
    if (!seq) return 'error: no active sequence';
    var later = [], first = null, straddle = null;
    fpv_each(seq, function (kind, t, it) {
        var st = Number(it.start.ticks), en = Number(it.end.ticks);
        if (st >= fromTicks) {
            later.push({ id: it.nodeId, start: st });
            if (first === null || st < first) first = st;
        } else if (en > fromTicks && straddle === null) {
            straddle = it.name;
        }
    });
    if (straddle !== null) return 'blocked: ' + straddle + ' runs across that spot';
    if (first === null || first >= toTicks) return 'ok: 0';
    var shiftTicks = toTicks - first;
    var shift = new Time();
    shift.ticks = String(shiftTicks);
    later.sort(function (a, b) { return b.start - a.start; });     // latest first: nothing slides over a neighbour
    var i, it;
    for (i = 0; i < later.length; i++) {
        it = fpv_find(seq, later[i].id);
        if (!it) continue;
        if (Number(it.start.ticks) - later[i].start === shiftTicks) continue;  // moved along with its linked clip
        it.move(shift);
    }
    var bad = [];
    for (i = 0; i < later.length; i++) {
        it = fpv_find(seq, later[i].id);
        if (it && Number(it.start.ticks) - later[i].start !== shiftTicks) bad.push(it.name);
    }
    return bad.length ? 'error: these did not move right: ' + bad.join(', ') : 'ok: ' + shiftTicks;
}

function fpv_seqEnd() {
    var seq = app.project.activeSequence, end = 0;
    fpv_each(seq, function (kind, t, it) { end = Math.max(end, Number(it.end.ticks)); });
    return String(end);
}

// Put one file on a video track at a tick position. Returns 'ok: <end ticks of the placed clip>'
// so the next piece of a split recording can go right after it.
function fpv_put(path, track, ticks) {
    var seq = app.project.activeSequence;
    var item = fpvItemsByPath[path];
    if (!item) return 'error: not in project: ' + path;
    if (track >= seq.videoTracks.numTracks) track = seq.videoTracks.numTracks - 1;
    var tr = seq.videoTracks[track];
    var tm = new Time();
    tm.ticks = String(ticks);
    tr.overwriteClip(item, tm);
    var end = ticks;
    for (var c = 0; c < tr.clips.numItems; c++) {
        if (Math.abs(Number(tr.clips[c].start.ticks) - ticks) < 1000) end = Number(tr.clips[c].end.ticks);
    }
    return 'ok: ' + end;
}

// The file of the one video clip selected in the timeline ('' when none or several): the panel
// highlights that file's row. Its linked audio doesn't count as a second clip.
function fpv_selOne() {
    var seq = app.project.activeSequence;
    if (!seq) return '';
    var paths = [];
    var sel = null;
    try { sel = seq.getSelection(); } catch (e) {}
    if (sel) {                              // the selection only: cheap even in a big sequence
        for (var i = 0; i < sel.length; i++) {
            var it_ = sel[i], isVid = false;
            try { isVid = it_.mediaType === 'Video'; } catch (e) {}
            if (!isVid) continue;
            var p_ = '';
            try { p_ = it_.projectItem ? it_.projectItem.getMediaPath() : ''; } catch (e) {}
            paths.push(p_);
            if (paths.length > 1) return '';
        }
        return paths.length === 1 ? paths[0] : '';
    }
    fpv_each(seq, function (kind, t, it) {
        if (kind !== 'video') return;
        var sel = false;
        try { sel = it.isSelected(); } catch (e) {}
        if (!sel) return;
        var p = '';
        try { p = it.projectItem ? it.projectItem.getMediaPath() : ''; } catch (e) {}
        paths.push(p);
        if (paths.length > 1) return false;
    });
    return paths.length === 1 ? paths[0] : '';
}

// Move the playhead to the first clip of this file in the sequence (the panel's file list links to it).
function fpv_show(path) {
    var seq = app.project.activeSequence;
    if (!seq) return 'error: no sequence open';
    var best = null;
    fpv_each(seq, function (kind, t, it) {
        if (kind !== 'video') return;
        var p = '';
        try { p = it.projectItem ? it.projectItem.getMediaPath() : ''; } catch (e) {}
        if (p === path && (best === null || Number(it.start.ticks) < Number(best.start.ticks))) best = it;
    });
    if (!best) return 'missing';
    seq.setPlayerPosition(String(best.start.ticks));
    return 'ok: ' + best.start.ticks;
}

// Make sure the sequence has at least n video tracks (the stickcam goes above the DVR). The QE DOM's
// addTracks takes (video count, after video index, audio count, audio type, after audio index, ...);
// older builds take fewer arguments, so a few forms are tried and the result is checked.
function fpv_ensureTracks(n) {
    var seq = app.project.activeSequence;
    var have = seq.videoTracks.numTracks;
    if (have >= n) return 'ok: ' + have;
    app.enableQE();
    var q = qe.project.getActiveSequence();
    var tries = [
        function () { q.addTracks(n - have, have, 0, 1, seq.audioTracks.numTracks, 0, 0, 0); },
        function () { q.addTracks(n - have, have, 0); },
        function () { q.addTracks(n - have); }
    ];
    for (var i = 0; i < tries.length; i++) {
        try { tries[i](); } catch (e) {}
        if (app.project.activeSequence.videoTracks.numTracks >= n) return 'ok: ' + app.project.activeSequence.videoTracks.numTracks;
    }
    return 'error: could not add video tracks (have ' + app.project.activeSequence.videoTracks.numTracks + ', need ' + n + ')';
}

// Remove the sound of DVR files (name matches the pattern) within [fromTicks, toTicks).
// Remove the sound of the given files (full paths joined by "\n") between two tick positions: the cameras
// whose sound you turned off. By full path, as names like DJI_0001.MP4 can be in several folders.
// (From Marvv90's pull request #2.)
function fpv_dropAudioPaths(list, fromTicks, toTicks) {
    var seq = app.project.activeSequence, want = {}, n = 0, parts = String(list).split('\n');
    if (!seq) return 'error: no active sequence';
    for (var i = 0; i < parts.length; i++) if (parts[i]) want[parts[i].replace(/\\/g, '/').toLowerCase()] = true;
    for (var t = 0; t < seq.audioTracks.numTracks; t++) {
        var clips = seq.audioTracks[t].clips;
        for (var c = clips.numItems - 1; c >= 0; c--) {
            if (Number(clips[c].start.ticks) >= toTicks || Number(clips[c].end.ticks) <= fromTicks) continue;
            var p = '';
            try { p = clips[c].projectItem.getMediaPath(); } catch (e) {}
            if (want[p.replace(/\\/g, '/').toLowerCase()]) { clips[c].remove(false, false); n++; }
        }
    }
    return 'ok: ' + n;
}

function fpv_dropAudio(pattern, fromTicks, toTicks) {
    var seq = app.project.activeSequence, re = new RegExp(pattern, 'i'), n = 0;
    for (var t = 0; t < seq.audioTracks.numTracks; t++) {
        var clips = seq.audioTracks[t].clips;
        for (var c = clips.numItems - 1; c >= 0; c--) {
            if (Number(clips[c].start.ticks) >= toTicks || Number(clips[c].end.ticks) <= fromTicks) continue;
            var p = '';
            try { p = clips[c].projectItem.getMediaPath(); } catch (e) {}
            var name = p.substring(Math.max(p.lastIndexOf('\\'), p.lastIndexOf('/')) + 1);
            if (re.test(name)) { clips[c].remove(false, false); n++; }
        }
    }
    return 'ok: ' + n;
}
