<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="logo-dark.png">
    <img src="logo-light.png" width="420" alt="FPV Sync">
  </picture>
</p>
<h3 align="center">Syncs all your FPV footage in one click</h3>

<p align="center"><img src="demo.gif" width="880" alt="FPV Sync in Premiere Pro: a session's footage dumped in the timeline, Match & Sync, then every flight synced with the DVR picture-in-picture"></p>

A Premiere Pro panel that syncs your **HD camera** footage, your **stickcam** and your **analog FPV DVR** recordings, then lays out the picture-in-picture for you. Drop a whole session in the timeline at once: it works out which clips belong to which flight and syncs them to the frame.

## What it syncs

- **HD camera:** DJI Action, GoPro, any camera on the quad.
- **Stickcam:** any camera filming your hands on the radio.
- **Ground cams:** any camera filming from the ground (a tripod, a friend's phone), as many as you like.
- **Analog DVR:** any resolution and framerate, NTSC or PAL.

## How it works - the magic that'll save you hours of manual work

**Stickcam and ground cams → sound matching.** FPV Sync compares their soundtrack over the HD clip's until they line up, like Shazam. All it needs is both cameras recording sound, talking or clapping before takeoff will help it identify clips even better.

**Analog DVR → a few signals combined:**
- **ARMED:** the frame where Betaflight's ARMED message appears, lined up with the moment the props spin up in the HD sound. That's what syncs it to the frame. *Needs the stock OSD font, see [Analog OSD font](#analog-osd-font).*
- **Motion:** how the picture moves, compared between the DVR and the HD clip. It finds which clips go together, double-checks syncs, and takes over when there's no ARMED or the props can't be heard.
- **Goggles mic:** if your goggles record sound, it helps pair the flights too.

Any type of footage is helped by **Camera clocks and file numbers** aswell to files keep flights in order and pair them quickly when usable.

Overall a bunch of signals are combined and/or used as fallback to sync any source as fast and accurately as possible !

## Analog OSD font

The panel finds the moment you arm by reading Betaflight's **ARMED** message in the DVR, your quad needs Betaflight's **stock OSD font** for FPV Sync to detect it properly. In Betaflight Configurator, open **OSD → Font Manager**: the font preset should be **Default**. 
Custom fonts and the other presets draw the letters differently, and arming won't be detected.

<p align="center">
  <img src="osd-font-default.png" width="430" alt="Betaflight Configurator, OSD Font Manager: font preset Default">
  <img src="osd-dvr-example.jpg" width="380" alt="A DVR frame with Betaflight's stock OSD font (GPS coordinates hidden)">
</p>
<p align="center"><sub>Left: Betaflight Configurator → OSD → Font Manager, preset <b>Default</b>. Right: the stock font as it looks in the DVR recording.</sub></p>

## Use

Open the panel from Premiere's **top menu bar: Window → Extensions → FPV Sync**. The book button at the top right opens this page.

1. **Pick an action** at the top: **Match & Sync**, **Sync** or **PiP Layout**. The picked one turns blue.
2. **Select the clips** in the timeline (Ctrl+A for everything).
3. **Say what each camera is.** The panel lists the cameras in your selection grouped by resolution, (for example *Orqa DVR*, *DJI Action 2*, *GoPro HERO5 Session*), set each one to **HD**, **Stickcam**, **DVR**, **Ground cam** or **None**. Ground cams number themselves: pick *Ground cam 2* and a *Ground cam 3* shows up for the next one. It remembers your choice for that camera, so next time it's already filled in. The list follows your selection as you change it. If you use the same camera for Stickcam and HD footage, set it to a different resolution and FPV Sync will detect both as different groups that you can then assign to HD and Stickcam.
4. **Sound button** : decides whether that camera's sound stays in the timeline or not (the DVR's is removed by default). FPV Sync uses the sound signals anyhow for Matching and Syncing.
5. Click **Start**, at the bottom of the panel.

<p align="center"><img src="panel-cameras.png" width="880" alt="The Match & Sync tab, annotated: pick an action, sound kept or removed per camera, the role menu open (DVR, HD, Stickcam, Ground cam, None), the PiP Layout tickbox, Ready and Start, and the help button"></p>

### Match & Sync

**The main feature** : Throw your HD, stickcam and DVR clips in a sequence (their order and placement don't matter), select them all and Start. It Matches and Syncs all of them and place them in recording order. Footage without a match stays in its place in time, so DVR-only or HD-only clips are easy to find.

Clips you didn't select (other cameras, B-roll) stay untouched.

### Sync

For flights you've already paired by hand: drop each stickcam or DVR clip roughly over its HD footage, select them and Start. Each clip is synced to the HD footage it overlaps. Only the selected flights are touched.

### PiP Layout

Set up camera placement presets and apply them in one click. For each camera, pick:
- **Fill frame:** covers the whole frame (the background, usually the HD).
- **Fit frame:** as wide (or tall) as the frame, whole.
- **Free:** any size, its width in pixels.
- **None:** Unused, if your preset doesn't use a type of camera.

Set it up in the preview, which has the shape of your sequence:
- **Drag a box** to move it, **a corner** to resize it, and **a side** to crop it. Tick **Keep shape** on a camera's line to resize it by its corners only.
- It **snaps** to the frame's edges, center lines and other cameras, (hold **Alt** to place it freely).

<p align="center"><img src="panel-pip.png" width="880" alt="PiP Layout, annotated: presets, each camera's layout (Fill frame, Fit frame, Free, None), Crop & rotate, Keep shape, and the stickcam being dragged in the preview with pink snap lines"></p>

**Crop & rotate** opens a still of that camera's footage for fine adjustments: crop, quarter turns, and a fine tilt (±45°) with the ruler under the still. A tilted clip is always cropped enough to never show empty corners.

<p align="center"><img src="panel-crop.png" width="880" alt="The Crop & rotate popup on a stickcam still, annotated: another frame, the crop window, the fine tilt ruler at +3.5°, quarter turns, Symmetric and Keep shape"></p>

Save a layout as a **preset** to reuse it. Presets keep sizes relative to the sequence, so a preset made on a 4K sequence works on a 1080p one; the sequence itself is never resized. Switch between a 16:9 and a 9:16 sequence and the last preset you used on that shape is loaded.

### While it runs

- Every **first run on a session** has to read the footage and it's heavily disk speed dependant. I'm editing solely on HDD's and a solid day of flying (80Go of footage) takes 5-6min to sync (15+ flights). After that the analysis is cached and re-runs take seconds.
- **Click on any clip** to jump to it in the timeline or select one clip in the timeline to highlight it in FPV Sync.
- Your selection is locked in when you press Start, so you can click around the timeline while it runs.
- **Skip** a file that's wasting time at any point while the analysis runs: whatever it was doing on that file stops, and the file is left in recording order. Changed your mind? Click undo and it's processed again.
- **Stop** the whole process anytime: the first click stops reading new footage and lines up what's already analysed. A second click cancels everything, and nothing in the sequence changes.

### After processing

Three tabs pop:
- **Flights:** one line per flight, with what was matched with what. Split recordings show as "A + B".

<p align="center"><img src="panel.png" width="880" alt="The panel after Match & Sync, annotated: the summary line, the Flights / Files / Report tabs, one line per flight with its HD, stickcam and DVR clips, and a line lit up for the clip selected in the timeline"></p>

- **Files:** every file in its column, with its steps. Green means it worked, yellow is worth a look, red means a clip was left unsynced. **Hover** a yellow or red step to see what happened and the usual causes.

<p align="center"><img src="panel-hover.png" width="720" alt="The Files tab after a run, with the card shown when hovering a yellow clock step: Clocks didn't line up, the usual causes, and how the clip was synced anyway"></p>

- **Report:** Errors and debugging stuff, grouped by problem and explained : synced but worth a look, not synced and notes.

<p align="center"><img src="panel-report.png" width="480" alt="The Report tab: three DVR clips whose clocks didn't line up with the session, each synced anyway by motion or the goggles mic"></p>

## Requirements

- **Windows 10 or 11** with **Premiere Pro 2022 or newer**
- **Python 3.10+**: <https://www.python.org/downloads/> (tick **"Add python.exe to PATH"** in the installer)
- **ffmpeg**: easiest is to open a terminal and run `winget install Gyan.FFmpeg`

Footage: see [What it syncs](#what-it-syncs). The first time a new kind of goggles shows ARMED, the panel learns how its DVR draws the OSD and remembers it.

## Install

1. **[Download the latest release](https://github.com/platy4/fpv-sync/releases/latest)**: under *Assets*, click **FPV-Sync-v….zip**. Unzip it anywhere.
2. Install Python and ffmpeg if you don't have them (see above).
3. Double-click **`install.bat`**. It:
   - copies the panel into Premiere's extensions folder;
   - lets Premiere load it (it isn't signed by Adobe, so this turns on the per-user "allow unsigned panels" setting);
   - finds Python and installs `numpy` if it's missing;
   - checks for ffmpeg.

   Read what it prints: anything marked **[!!]** tells you what's missing.
4. Restart Premiere Pro. In the **menu bar at the top of Premiere**, open **Window → Extensions → FPV Sync**. You can dock the panel next to your other panels like any Premiere panel.

**Updating:** download the newest release ZIP and run `install.bat` again. The analysis cache and your settings are kept, so footage it has already read stays fast.
**Removing:** run `uninstall.bat`.

## Troubleshooting

- **FPV Sync isn't under Window → Extensions** (Premiere's top menu bar): run `install.bat` again and restart Premiere.
- **"python" or "ffmpeg" errors:** install them (see [What you need](#what-you-need)), run `install.bat` again, and restart the PC so the new PATH is picked up.
- **A camera shows as "Unknown source":** its files have no camera name in them, as with stabilised exports. Just set its role like any other.
- **No ARMED found on any DVR clip:** check that the ARMED message is on in your Betaflight OSD and that you fly the **stock OSD font** (preset **Default**, see [OSD font](#analog-osd-font)): custom fonts aren't recognised.
- **A flight is off or unmatched:** very loud places (race events, wind) can hide the prop sound. Those flights stay unmatched or get a **check by eye** mark; sync them by hand or with **Sync**.
- **Something else:** `%APPDATA%\Adobe\CEP\extensions\fpvsync\panel_log.txt` shows what the panel asked Premiere to do, and `timing_log.jsonl` next to it shows what each run did.
