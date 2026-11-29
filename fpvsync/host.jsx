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
                // the same clip on the QE track: by name and start time (newer Premiere versions don't
                // list the gaps the way older ones did, so counting clips can land on a neighbour);
                // falling back to the c-th real clip (QE also lists the gaps as 'Empty')
                var qt = qe.project.getActiveSequence().getVideoTrackAt(t), seen = -1, byIdx = null;
                var want = Number(it.start.ticks);
                for (var k = 0; k < qt.numItems; k++) {
                    var q = qt.getItemAt(k);
                    if (!q || q.type === 'Empty' || /^empty$/i.test(String(q.name))) continue;
                    seen++;
                    if (seen === c) byIdx = q;
                    var qs = NaN;
                    try { qs = Number(q.start.ticks); } catch (e1) {}
                    if (isNaN(qs)) { try { qs = Number(q.start); } catch (e2) {} }
                    if (q.name === it.name && !isNaN(qs) && Math.abs(qs - want) < 1000) {
                        var n0 = -1, n1 = -1;
                        try { n0 = q.numComponents; } catch (e3) {}
                        var ret = q.addVideoEffect(eff);
                        try { n1 = q.numComponents; } catch (e4) {}
                        return 'added (QE item ' + k + ' "' + q.name + '", components ' + n0 + '->' + n1 + ', returned ' + ret + ')';
                    }
                }
                if (byIdx && byIdx.name === it.name) { byIdx.addVideoEffect(eff); return 'added (by order)'; }
                return 'QE clip not found on track ' + (t + 1) + (byIdx ? ' (clip ' + c + ' there is ' + byIdx.name + ')' : '');
            }
        }
        return 'clip not found for QE';
    } catch (e) {
        return 'QE error: ' + e;
    }
}

// Motion's Rotation property: 5th in Motion (Position, Scale, Scale Width, Uniform Scale, Rotation),
// checked by its (possibly localised) name in case the order differs.
function fpv_rotProp(m) {
    var re = /^(rotation|drehung|rotación|rotazione|rotação|回転|旋转)$/i, p = m.properties;
    if (p.numItems > 4 && re.test(p[4].displayName)) return p[4];
    for (var i = 0; i < p.numItems; i++) if (re.test(p[i].displayName)) return p[i];
    return p.numItems > 4 ? p[4] : null;
}

// Auto rotate a clip that isn't laid out as PiP (the HD footage): turn it `deg` clockwise. When it goes
// from lying (90/270) to upright or back, its scale is multiplied by `swapRatio` (or divided) so it
// still fits the frame. Running it twice changes nothing.
function fpv_rotate(id, deg, swapRatio) {
    var seq = app.project.activeSequence;
    if (!seq) return 'error: no active sequence';
    var it = fpv_find(seq, id);
    if (!it) return 'error: clip not found';
    try {
        var m = fpv_comp(it, 'AE.ADBE Motion', /^(motion|trajectoire|bewegung)$/i);
        if (!m) return 'error: no Motion effect (' + fpv_listComps(it) + ')';
        var r = fpv_rotProp(m);
        if (!r) return 'error: no Rotation property';
        var was = Number(r.getValue()) || 0;
        var lying0 = Math.abs(Math.round(was / 90)) % 2 === 1, lying1 = (Math.round(deg / 90) % 2) === 1;
        if (lying0 !== lying1 && swapRatio > 0) {
            var sc = Number(m.properties[1].getValue());
            m.properties[1].setValue(lying1 ? sc * swapRatio : sc / swapRatio, true);
        }
        r.setValue(deg, true);
        return 'ok: rotation ' + r.getValue() + ' scale ' + m.properties[1].getValue();
    } catch (e) {
        return 'error: rotate: ' + e;
    }
}

// Scale + position a clip (position normalised 0..1 of the sequence frame), turn it and crop it.
function fpv_place(id, scale, x, y, cropTop, cropRight, deg, cropBottom, cropLeft) {
    cropBottom = Number(cropBottom) || 0; cropLeft = Number(cropLeft) || 0;
    var seq = app.project.activeSequence;
    if (!seq) return 'error: no active sequence';
    var it = fpv_find(seq, id);
    if (!it) return 'error: clip not found';
    var steps = [];
    try {
        var m = fpv_comp(it, 'AE.ADBE Motion', /^(motion|trajectoire|bewegung)$/i);
        if (!m) return 'error: no Motion effect (' + fpv_listComps(it) + ')';
        m.properties[0].setValue([x, y], true);     // Position
        m.properties[1].setValue(scale, true);      // Scale
        if (deg !== undefined && deg !== null) {
            var rp = fpv_rotProp(m);
            if (rp) { rp.setValue(deg, true); steps.push('rotation ' + rp.getValue()); }
        }
        var pos = m.properties[0].getValue(), sc = m.properties[1].getValue();
        steps.push('position ' + pos + ' scale ' + sc);
    } catch (e) {
        return 'error: motion: ' + e + ' (' + fpv_listComps(it) + ')';
    }
    var cropRe = /^(crop|recadrage|zuschneiden)$/i;
    var c = fpv_comp(it, 'AE.ADBE AECrop', cropRe);
    // a crop to set, or one already on the clip (set to the new values, also to 0)
    if (cropTop > 0 || cropRight > 0 || cropBottom > 0 || cropLeft > 0 || c) {
        if (!c) {
            var r = fpv_addCrop(seq, it);
            steps.push('crop ' + r);
            // Premiere can take a moment before the new effect shows on the clip: look again a few times
            for (var tries = 0; tries < 6 && !c; tries++) {
                if (tries) $.sleep(150);
                seq = app.project.activeSequence;
                it = fpv_find(seq, id);
                if (it) c = fpv_comp(it, 'AE.ADBE AECrop', cropRe);
            }
            steps.push('looked ' + tries + 'x');
        }
        if (!c) return 'placed; crop failed: ' + steps.join('; ') + ' [' + fpv_listComps(it) + ']';
        try {
            c.properties[0].setValue(cropLeft, true);   // Left
            c.properties[1].setValue(cropTop, true);    // Top
            c.properties[2].setValue(cropRight, true);  // Right
            c.properties[3].setValue(cropBottom, true); // Bottom
            steps.push('crop ' + c.properties[1].getValue() + ' ' + c.properties[2].getValue() + ' ' +
                       c.properties[3].getValue() + ' ' + c.properties[0].getValue());
        } catch (e) {
            return 'placed; crop values failed: ' + e;
        }
    }
    return 'ok: ' + steps.join('; ');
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
    // select it (and its linked audio) instead of whatever was selected, then move the playhead there
    try {
        fpv_each(seq, function (kind, t, it) {
            try { if (it.isSelected()) it.setSelected(false, false); } catch (e) {}
        });
        best.setSelected(true, false);
        var li = best.getLinkedItems();
        if (li) for (var k = 0; k < li.numItems; k++) { try { li[k].setSelected(true, false); } catch (e) {} }
        best.setSelected(true, true);                       // the last call refreshes the timeline
    } catch (e) {}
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
// Remove the audio of the given files (full paths, as a JSON-ish list joined by "\n") between two tick
// positions: the cameras whose audio you set to "removed".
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
