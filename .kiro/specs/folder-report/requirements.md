# Folder Report — Requirements

Part of the `folder-report` Kiro spec (spec-first: committed on branch
`feat/folder-report` before any implementation). Parent context: `AGENTS.md`
(source of truth) and `/.kiro/steering/` (stack, product, work-trail rules).

### Goal

Add something the original Spek never had: judge a whole folder at once.
With a folder open, the user clicks **Scan**, SpectreGram classifies every
audio file in it (subfolders included), and a Halloween-themed **drumroll**
reveals whether the collection belongs to a true collector or a noob. The
user can save the full report as a file in the folder they opened.

This is an opt-in extension of the analyzer: it reuses the same per-file
verdict and changes nothing about single-file analysis. It stays an
analyzer, not a library manager: no tagging, moving, renaming or deleting
of the user's files.

### Requirements

- **R1 — Recursive folder listing.** Opening a folder (File › Open Folder,
  Options › Development › Load Sample Folder) lists audio files from the
  folder **and all its subfolders**. Hidden entries (names starting with
  `.`) are skipped; symbolic links are not followed (no loops). At most
  1,000 files are listed; if more exist, the user is told the list was
  capped. Each file shows its path relative to the opened folder.
- **R1b — Refresh.** *(Added 2026-11-17, maintainer's ask.)* An icon
  button to the **right** of **Scan** (moved from the left at the
  maintainer's request, 2026-11-17) re-lists the open folder (same recursive
  rules, cap and display name as when it was opened), so files added,
  removed or renamed since are picked up without reopening it. The
  selected file stays selected if it's still there. Refreshing cancels a
  running scan, like loading a folder does.
- **R1c — Loading state.** *(Added 2026-11-17, maintainer's ask.)* While a
  folder is being listed (open, sample folder or refresh — big folders and
  deep trees can take a while), the list area shows a Halloween-style
  loading message with a live count of audio files found so far, and the
  Refresh and Scan buttons are disabled. A running scan is cancelled when
  loading starts. If loading fails or finds nothing, the previous list (if
  any) comes back. If a second load starts before the first finishes, only
  the latest one's result is shown.
- **R2 — Scan on demand.** The folder panel has a **Scan** button. Nothing
  is analyzed until it is clicked. While scanning, the button shows
  progress (`n / total`) and becomes **Cancel**. Scanning never replaces or
  disturbs the spectrogram currently on screen.
- **R3 — Per-file classification.** Each file is decoded and analyzed with
  the same pipeline and verdict text as a single open (`cutoff.ts`), then
  sorted into one class: Genuine lossless · Costume (lossy disguised as
  lossless) · Inconclusive · Normal lossy · No call (ambiguous/unknown
  format, no clear cutoff, too short) · Could not decode.
- **R4 — Drumroll reveal.** When the scan finishes, a modal presents the
  drumroll screen with a **Reveal** button and waits. Clicking Reveal plays
  a drumroll **sound** with the drum animation, ending on a crash, and the
  themed collector rating (from true collector to noob) is revealed on the
  crash, with a one-line explanation and the count per class. The sound is
  synthesized in the app (no audio file, so nothing to license). The rating
  is an **estimate**, like every verdict. *(Amended 2026-11-16 at the
  maintainer's request: originally the drumroll played automatically and
  silently. Amended 2026-11-19: the visible "(estimate)" suffix was dropped
  from the blurb, matching the verdicts, so the rating line ends at the
  finding.)*
- **R5 — Save report.** **Save report** opens the save dialog **in the
  opened folder**, defaulting to `spectregram-report.md`. Nothing is written
  without that dialog; nothing is overwritten silently. The report holds the
  rating, the class counts, one row per file (relative path, claimed
  format, duration, cutoff, class, verdict) and the caveats.
- **R6 — Honesty and privacy.** Every stated cutoff is hedged with `≈`, and
  the report's caveats call every verdict and the rating **estimates** (the
  per-string "(estimate)" suffixes were removed 2026-11-19). The report states
  the decode sample rate and the known
  limitation that genuine 44.1 kHz files can read "Inconclusive" on 48 kHz
  devices (AGENTS.md open decision #3). Files are read locally only; the
  report is the only file written, and only where the user chooses.

### Non-goals

- No changes to cutoff thresholds or verdict wording (`cutoff.ts` untouched).
- No fix for the decode resampling issue (tracked in AGENTS.md #3).
- No library management: no tagging, moving, renaming, deleting, playlists.
- No CSV/HTML export, no scan of the web build (folders are desktop-only).
- No persistence: scan results live in memory until the next folder/scan.

### Future work — parallel scanning (not in scope; noted 2026-12-03)

The maintainer asked to explore parallelism for scan speed. Today
`src/scan.ts` processes files strictly in sequence: `readFile` (IPC) →
`decodeFile` (`decodeAudioData` on the renderer's `AudioContext`) →
`classify` on one scan worker, each awaited before the next file starts.

Options, cheapest first:

1. **Pipeline the stages.** Read and decode the next file while the worker
   classifies the current one. At most two decoded files in memory.
2. **Several decodes at once.** `decodeAudioData` calls can be in flight
   together (the browser decodes off the main thread), so K files could
   decode concurrently.
3. **A worker pool for classify.** N scan workers (for example
   `navigator.hardwareConcurrency - 1`), each taking the next decoded file.

Constraints any version must keep:

- **Memory, not cores, sets the limit.** A decoded 7-minute 48 kHz stereo track
  is about 250 MB, so concurrency needs a byte budget (drop the `AudioBuffer`
  as soon as the mono mixdown exists), not just a file count.
- **Identical verdicts.** Same `stftParamsFor` and `cutoff.ts` as a single
  open, so parallel and sequential scans give the same rows.
- **Stable order and cancel.** Rows stay in listing order however files finish,
  and Cancel stops all in-flight work.
- **Measure first.** No large-folder timing exists yet (the recorded smoke was
  5 files in about 7 s including app start). Time a 100- and a 1,000-file folder
  sequentially before choosing a design.
