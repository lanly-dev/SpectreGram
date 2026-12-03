// SpectreGram wiring. Owns DOM, file intake, AudioContext lifecycle for
// playback, the single worker instance, and module-level UI state. Direct
// DOM — no framework. Privacy invariant: no fetch/XHR/WebSocket anywhere.

import { decodeFile, type DecodeResult, type FileFacts } from './audio/decode';
import {
  renderSpectrogram,
  setActivePalette,
  buildPalette,
  CANVAS_WIDTH,
  CANVAS_HEIGHT,
  getActivePaletteName,
  getDbRange,
  adjustDbRange,
  paintLegend,
  paletteGradientCss,
  DB_STEP,
  getViewMode,
  setViewMode,
  hasPhaseData,
  type PaletteName,
} from './render';
import { DEFAULT_STFT, stftParamsFor, type DbGrid, type StftParams } from './audio/stft';
import type {
  AnalyzeRequest,
  ExportBandsRequest,
  HoldRequest,
  WorkerMessage,
  ZoomRequest,
} from './audio/stft-worker';
import { bandRanges, planExport, planLosslessExport, type ExportPlan } from './export-bands';
import { composeExportImage, exportBandHeight, exportLayout, type ExportRow } from './export-image';
import { runScan } from './scan';
import {
  buildReportMarkdown,
  CLASS_INFO,
  countClasses,
  rateCollection,
  type QualityClass,
} from './report';
import type { I18nKey } from './i18n/en';
import type { FolderFile } from './types/desktop';
import { playDrumroll, type Drumroll } from './drumroll';
import { MAX_MESSAGE_CHARS, countChars, randomPhrase, truncateChars } from './message/phrases';
import { rasterizeText, type TextMask } from './message/raster';
import { layoutMessage } from './message/encode';
import { buildVerdict } from './audio/cutoff';
import { languageName, setLanguage, t, type Lang } from './i18n';
import type { EmbedMessage, EmbedRequest } from './message/embed-worker';

// Tick step candidates for the rulers. The spectrogram's frequency axis is
// LINEAR, so frequency ticks must be evenly spaced in Hz: log-spaced values
// (100/200/500/…) pile a dozen labels into the bottom tenth of the ruler.
// Steps are picked per file so the label count stays small and readable.
const FREQ_STEPS = [500, 1000, 2000, 2500, 5000, 10000, 20000];
// Time tick step candidates (seconds) for the bottom ruler. The sub-second
// steps are for zoomed views (the minimum zoom is about one second); the
// mid-range ones (20/45/90/180/240) keep the step close to the label target on
// odd-length tracks instead of jumping to the next round number.
const TIME_STEPS = [
  0.05, 0.1, 0.2, 0.25, 0.5, 1, 2, 5, 10, 15, 20, 30, 45, 60, 90, 120, 180, 240, 300, 600, 1200,
  1800, 3600,
];
/** Most labels aimed for across the time ruler. Was 6; the maintainer asked
 *  for a more granular ruler (2026-11-19), and ~10 short labels still fit the
 *  app's window. Narrower rulers (folder panel open, small window) take fewer
 *  — see `timeRulerMaxLabels`. */
const TIME_RULER_MAX_LABELS = 10;
/** Width one time label needs, including the gap to its neighbour. */
const TIME_LABEL_PX = 52;

/** How many time labels fit across a ruler `widthPx` wide (4…10). */
function timeRulerMaxLabels(widthPx: number): number {
  return Math.max(4, Math.min(TIME_RULER_MAX_LABELS, Math.floor(widthPx / TIME_LABEL_PX)));
}

/** Smallest step whose label count over `span` stays at or below `max`. */
function pickStep(steps: number[], span: number, max: number): number {
  for (const s of steps) {
    if (span / s <= max) return s;
  }
  return steps[steps.length - 1];
}

function fmtFreq(hz: number): string {
  // One decimal, exact for every 500 Hz tick the rulers use (12.5 kHz), and
  // Number(...) drops a trailing ".0", so 5000 reads "5 kHz" not "5.0 kHz".
  if (hz >= 1000) return `${Number((hz / 1000).toFixed(1))} kHz`;
  return String(Math.round(hz));
}

/** "1:05" / "42s", or with `decimals` "1:05.25" / "42.25s". */
function fmtTime(sec: number, decimals = 0): string {
  const f = 10 ** decimals;
  const t = Math.round(Math.max(0, sec) * f) / f; // round first so 59.99 can't print "60"
  const m = Math.floor(t / 60);
  const s = t - m * 60;
  const sStr = decimals > 0 ? s.toFixed(decimals) : String(Math.floor(s));
  if (m > 0) return `${m}:${sStr.padStart(decimals > 0 ? 3 + decimals : 2, '0')}`;
  return `${sStr}s`;
}

/** Decimal places that keep adjacent tick labels at `step` apart distinct. */
function decimalsForStep(step: number): number {
  if (step >= 1) return 0;
  return step >= 0.1 && Number.isInteger(step * 10) ? 1 : 2;
}

/** Paint frequency tick labels on the left ruler (major marks only). */
function setFreqRuler(sampleRate: number): void {
  const ruler = $('ruler-left');
  if (!ruler) return;
  const nyq = sampleRate / 2;
  if (!(nyq > 0)) {
    ruler.innerHTML = '';
    return;
  }
  // Evenly spaced ticks on the linear axis: 0, step, 2·step, …, plus
  // Nyquist always labelled at the very top.
  const step = pickStep(FREQ_STEPS, nyq, 5);
  const values: number[] = [];
  for (let f = 0; f < nyq; f += step) values.push(f);
  values.push(nyq);
  const html = values
    .map((f) => {
      const pct = ((nyq - f) / nyq) * 100;
      // Center the label on its value; clamp the two edge labels fully
      // inside the ruler so they never overflow top/bottom.
      const ty = pct <= 0 ? '0' : pct >= 100 ? '-100%' : '-50%';
      return `<div class="tick" style="top:${pct}%;transform:translateY(${ty});">${fmtFreq(f)}</div>`;
    })
    .join('');
  ruler.innerHTML = html;
}

/**
 * Paint time tick labels on the bottom ruler (major marks only) for the
 * visible range [start, end] seconds. The full view also labels the total
 * duration at the right edge; a zoomed view labels only round step ticks.
 */
function setTimeRuler(start: number, end: number, labelEnd = true): void {
  const ruler = $('ruler-bottom');
  if (!ruler) return;
  const span = end - start;
  if (!(span > 0)) {
    ruler.innerHTML = '';
    return;
  }
  const widthPx = ruler.clientWidth || 540;
  const step = pickStep(TIME_STEPS, span, timeRulerMaxLabels(widthPx));
  const decimals = decimalsForStep(step);
  const values: number[] = [];
  // Integer multiples of the step (no float accumulation drift).
  const first = Math.ceil(start / step - 1e-9);
  for (let i = first; i * step < end - 1e-9; i++) values.push(i * step);
  // Always label the right edge (the track's length); if its text, which hangs
  // leftwards from the edge, would run into the last step label, drop that step
  // label instead. 34 px ≈ both labels' half widths plus the tick padding.
  const EDGE_LABEL_PX = 34;
  if (labelEnd) {
    const last = values[values.length - 1];
    const gapPx = values.length === 0 ? Infinity : ((end - last) / span) * widthPx;
    if (gapPx < EDGE_LABEL_PX) values.pop();
    values.push(end);
  }
  const html = values
    .map((t) => {
      const pct = ((t - start) / span) * 100;
      // Center the label on its value; clamp the two edge labels fully
      // inside the ruler so they never overflow left/right.
      const tx = pct <= 0 ? '0' : pct >= 100 ? '-100%' : '-50%';
      return `<div class="tick" style="left:${pct}%;transform:translateX(${tx});">${fmtTime(t, decimals)}</div>`;
    })
    .join('');
  ruler.innerHTML = html;
}

/** Repaint the dBFS color bar and its labels for the active palette + range. */
function updateLegend(): void {
  const canvas = el<HTMLCanvasElement>('legend-canvas');
  if (canvas) paintLegend(canvas);
  const ticks = $('legend-ticks');
  if (!ticks) return;
  const { lower, upper } = getDbRange();
  const span = upper - lower;
  const step = span > 60 ? 20 : 10;
  const values: number[] = [];
  for (let db = upper; db > lower; db -= step) values.push(db);
  values.push(lower);
  ticks.innerHTML = values
    .map((db) => {
      const pct = ((upper - db) / span) * 100;
      const ty = pct <= 0 ? '0' : pct >= 100 ? '-100%' : '-50%';
      return `<div class="tick" style="top:${pct}%;transform:translateY(${ty});">${db} dB</div>`;
    })
    .join('');
}

/** Spek-style keys: u/U lower/raise the upper limit, l/L lower/raise the lower limit. */
function setupDbRangeKeys(): void {
  window.addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const target = e.target as HTMLElement | null;
    if (
      target &&
      (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
    )
      return;
    let which: 'lower' | 'upper';
    if (e.key === 'u' || e.key === 'U') which = 'upper';
    else if (e.key === 'l' || e.key === 'L') which = 'lower';
    else return;
    const delta = e.key === e.key.toUpperCase() ? DB_STEP : -DB_STEP;
    const before = getDbRange();
    const after = adjustDbRange(which, delta);
    updateLegend();
    const changed = before.lower !== after.lower || before.upper !== after.upper;
    toast(
      changed
        ? t('toastDbRange', { lower: after.lower, upper: after.upper })
        : t('toastDbLimit', { lower: after.lower, upper: after.upper }),
    );
  });
}

/** Name of the open file, in the gap between the tools and the transport. */
function setTrackName(name: string): void {
  const span = $('track-name');
  if (!span) return;
  span.textContent = name;
  span.title = name; // full name when the row clips it
}

// Module-level state so a palette switch can re-render without recomputing.
let worker: Worker | null = null;
let audioBuffer: AudioBuffer | null = null;
let sampleRate = 0;
let currentDurationSec = 0;
// What the file claims to be, for re-rendering the verdict in a new language.
let currentClaimedFormat = '';
let lastFacts: FileFacts | null = null;
let lastVerdict: {
  cutoffHz: number;
  sampleRate: number;
  claimedFormat: string;
  tooShort: boolean;
} | null = null;
// Base name (no extension) of the file being analyzed — names the PNG export.
let currentBaseName = 'spectregram';

// Playback state (optional playhead — analyzer, not a player).
let playCtx: AudioContext | null = null;
let playSource: AudioBufferSourceNode | null = null;
let playStartCtxTime = 0;
let rafId = 0;
let isPlaying = false;
/**
 * Where a paused track sits, in seconds; -1 when nothing is paused, so Play
 * starts at the cue instead. Stop clears it, which is what makes Stop rewind.
 */
let pausedAt = -1;
/** Where Play starts, in seconds (set by clicking the time ruler — ruler seek). */
let cueSec = 0;

function $(id: string): HTMLElement | null {
  return document.getElementById(id);
}

function el<T extends HTMLElement>(id: string): T | null {
  return document.getElementById(id) as T | null;
}

// --- UI helpers -------------------------------------------------------------

/** 182.48 s -> "3:02"; under a minute keeps a decimal so it can't read as 0:00. */
function fmtDuration(sec: number): string {
  if (sec < 60) return `${sec.toFixed(2)} s`;
  const total = Math.round(sec);
  return `${Math.floor(total / 60)}:${(total % 60).toString().padStart(2, '0')}`;
}

/** 48000 -> "48 kHz", 44100 -> "44.1 kHz". */
function fmtSampleRate(hz: number): string {
  return `${Number((hz / 1000).toFixed(1))} kHz`;
}

/** "mono" / "stereo" / "N ch" — the strip is one row, so spell out the common cases. */
function fmtChannels(n: number): string {
  return n === 1 ? t('mono') : n === 2 ? t('stereo') : t('channelsCount', { n });
}

function setFacts(facts: FileFacts | null): void {
  const node = $('facts');
  if (!node) return;
  node.replaceChildren();
  if (!facts) return;
  const rows: Array<[string, string]> = [
    [t('factFormat'), facts.format],
    [t('factDuration'), fmtDuration(facts.durationSec)],
    [t('factSampleRate'), fmtSampleRate(facts.sampleRate)],
    [t('factChannels'), fmtChannels(facts.channels)],
  ];
  for (const [label, value] of rows) {
    const row = document.createElement('div');
    const l = document.createElement('span');
    l.className = 'label';
    l.textContent = label;
    const v = document.createElement('span');
    v.className = 'value';
    v.textContent = value;
    row.append(l, v);
    node.appendChild(row);
  }
}

// Brief floating message for things the user should notice: errors, save
// results, dB range changes. Progress is the top-edge line and the verdict
// line holds only estimates, so neither is used for these.
let toastTimer = 0;

function toast(text: string, kind: 'info' | 'error' = 'info'): void {
  const node = $('toast');
  if (!node) return;
  clearTimeout(toastTimer);
  // Halloween dressing: the ghost delivers good news, the pumpkin bad news.
  node.textContent = `${kind === 'error' ? '🎃' : '👻'} ${text}`;
  node.classList.toggle('error', kind === 'error');
  node.hidden = false;
  toastTimer = window.setTimeout(() => {
    node.hidden = true;
  }, kind === 'error' ? 5000 : 2500);
}

// The verdict line holds a real estimate verdict (generated only in
// cutoff.ts), or — while a file loads — a dimmed progress note set via
// setVerdictPending. Errors go to toasts, never here.
/** Re-render the verdict line from the stored analysis in the active language. */
function renderVerdict(): void {
  if (!lastVerdict) return;
  setVerdict(
    lastVerdict.tooShort
      ? t('verdictTooShort')
      : buildVerdict(lastVerdict.cutoffHz, lastVerdict.sampleRate, lastVerdict.claimedFormat),
  );
}

function setVerdict(text: string): void {
  const node = $('verdict');
  if (!node) return;
  node.classList.remove('pending', 'stamp-genuine', 'stamp-fake');
  // Verdict stamps: genuine files get the ghost's seal of approval, fakes
  // get branded a costume. Inconclusive verdicts stay unstamped.
  if (text.includes('genuine lossless')) node.classList.add('stamp-genuine');
  else if (text.includes('costume')) node.classList.add('stamp-fake');
  node.textContent = text;
  // Full verdict on hover when the one-line slot ellipsizes it.
  node.title = text;
}

/** Show a loading note ("Decoding…", "Analyzing… 42%") in the verdict slot. */
function setVerdictPending(text: string): void {
  const node = $('verdict');
  if (!node) return;
  node.classList.add('pending');
  node.classList.remove('stamp-genuine', 'stamp-fake');
  node.textContent = text;
  node.title = '';
  hideEmptyState();
}

/** The haunted empty state haunts only until the first file is analyzed. */
function hideEmptyState(): void {
  const node = $('empty-state');
  if (node) node.hidden = true;
}

// Top-of-window progress line: shown while decoding/analyzing, fades out
// shortly after reaching 100%.
let progressHideTimer = 0;

function setProgress(fraction: number): void {
  const bar = $('progress-bar');
  if (!bar) return;
  clearTimeout(progressHideTimer);
  if (fraction <= 0) {
    // Jump back to 0 instantly (no backwards slide), then show the line.
    bar.classList.add('reset');
    bar.style.width = '0%';
    void bar.offsetWidth; // flush so the reset applies before re-enabling transitions
    bar.classList.remove('reset');
    bar.classList.add('active');
    return;
  }
  bar.classList.add('active');
  bar.style.width = `${Math.round(fraction * 100)}%`;
  if (fraction >= 1) {
    progressHideTimer = window.setTimeout(() => bar.classList.remove('active'), 400);
  }
}

/** Hide the progress line without filling it (decode/analysis failed). */
function hideProgress(): void {
  clearTimeout(progressHideTimer);
  $('progress-bar')?.classList.remove('active');
}

// --- Worker -----------------------------------------------------------------

function ensureWorker(): Worker {
  if (worker) return worker;
  // Locked Vite module-worker syntax.
  worker = new Worker(new URL('./audio/stft-worker.ts', import.meta.url), { type: 'module' });
  worker.onmessage = (ev: MessageEvent) => {
    onWorkerMessage(ev.data as WorkerMessage);
  };
  worker.onerror = (e) => {
    console.error('worker error:', e.message);
    toast(t('toastAnalysisError', { message: e.message }), 'error');
    hideProgress();
    setVerdict('');
    teardownWorker();
  };
  return worker;
}

function teardownWorker(): void {
  if (worker) {
    worker.terminate();
    worker = null;
  }
}

function onWorkerMessage(msg: WorkerMessage): void {
  if (msg.type === 'progress') {
    setProgress(msg.fraction);
    setVerdictPending(t('statusAnalyzing', { pct: Math.round(msg.fraction * 100) }));
  } else if (msg.type === 'result') {
    const grid: DbGrid = { data: msg.data, frames: msg.frames, bins: msg.bins, phase: msg.phase };
    const desktop = window.spectregramDesktop;
    if (desktop) void desktop.reportSpectrogramState(true);
    setProgress(1);
    setVerdictPending(t('statusEstimating'));
    // Paint immediately: the grid is already computed, so the pixels land in the
    // same task its result arrived in. The cutoff pass runs in the worker and
    // arrives as its own message, so it never delays the graph and never blocks
    // the UI thread (its per-bin percentile sort measures ~160 ms).
    fullGrid = grid;
    updateMessageButton();
    if (pendingCache) pendingCache.grid = grid;
    const ctx = spectrogramCtx();
    if (ctx) renderSpectrogram(ctx, grid);
  } else if (msg.type === 'verdict') {
    const tooShort = (fullGrid?.frames ?? 0) === 0;
    lastVerdict = { cutoffHz: msg.cutoffHz, sampleRate, claimedFormat: currentClaimedFormat, tooShort };
    renderVerdict();
    // Analysis complete: remember it so reopening this file is instant.
    if (pendingCache?.grid) {
      const { key, facts, params, audio, grid } = pendingCache;
      cacheTouch(key, {
        facts,
        params,
        grid,
        verdict: msg.verdict,
        cutoffHz: msg.cutoffHz,
        tooShort: grid.frames === 0,
        audio,
      });
      pendingCache = null;
    }
  } else if (msg.type === 'zoom-result') {
    onZoomResult(msg.id, { data: msg.data, frames: msg.frames, bins: msg.bins, phase: msg.phase });
  } else if (msg.type === 'zoom-error') {
    console.error('zoom error:', msg.message);
    onZoomResult(msg.id, null);
    toast(t('toastZoomFailed', { message: msg.message }), 'error');
  } else if (msg.type === 'error') {
    console.error('analysis error:', msg.message);
    toast(t('toastAnalysisError', { message: msg.message }), 'error');
    hideProgress();
    setVerdict('');
    const desktop = window.spectregramDesktop;
    if (desktop) void desktop.reportSpectrogramState(false);
    teardownWorker();
  }
}

// --- Recent-file cache --------------------------------------------------------
//
// Reopening a file this session paints its spectrogram and verdict at once,
// skipping decode + STFT + cutoff. Two tiers, because decoded audio is huge
// (a 7-min track at 48 kHz stereo ≈ 165 MB, plus its mono mixdown) while the
// part that makes a reopen instant is small (the grid is ≤ ~1024 frames ×
// 1025 bins ≈ 4 MB):
//   - analysis tier: facts + grid + verdict, kept for every file this session;
//   - audio tier: the decoded AudioBuffer + mono mixdown (for playback and
//     zoom), kept only for the most recent files. A reopen without it paints
//     instantly and re-decodes in the background to bring playback/zoom back.
// Memory only — nothing is written to disk, so "files never leave your
// machine" stays literally true and nothing outlives the app.

/** Budget for cached spectrogram grids (bytes) ≈ 50 full-length tracks. TUNABLE. */
const GRID_CACHE_MAX_BYTES = 200 * 1024 * 1024;
/** Budget for cached decoded audio (bytes). TUNABLE. */
const AUDIO_CACHE_MAX_BYTES = 400 * 1024 * 1024;

interface CachedAudio {
  buffer: AudioBuffer;
  /** Mono mixdown, kept so a fresh worker can serve zoom requests. */
  mono: Float32Array;
  bytes: number;
}

interface CachedAnalysis {
  facts: FileFacts;
  params: Partial<StftParams>;
  grid: DbGrid;
  verdict: string;
  cutoffHz: number;
  tooShort: boolean;
  /** Present only for recently used files (see AUDIO_CACHE_MAX_BYTES). */
  audio: CachedAudio | null;
}

/** Insertion order = recency: the first key is the least recently used. */
const analysisCache = new Map<string, CachedAnalysis>();
/** The analysis in flight, completed into a cache entry when its verdict lands. */
let pendingCache: {
  key: string;
  facts: FileFacts;
  params: Partial<StftParams>;
  audio: CachedAudio;
  grid?: DbGrid;
} | null = null;
/** Bumped per open; a slower, older open drops its result instead of overwriting. */
let openGen = 0;

/**
 * Identity of a file's contents. Name + size + SHA-256 of the bytes: the
 * desktop shell re-wraps each open in a new File (fresh lastModified), so
 * dates can't be used, and a changed file must miss. Null when hashing is
 * unavailable (non-secure context) — the cache is then simply skipped.
 */
async function fileKey(file: File): Promise<string | null> {
  if (!globalThis.crypto?.subtle) return null;
  try {
    const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
    const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
    return `${file.name}|${file.size}|${hex}`;
  } catch {
    return null;
  }
}

function makeCachedAudio(buffer: AudioBuffer, mono: Float32Array): CachedAudio {
  return { buffer, mono, bytes: buffer.length * buffer.numberOfChannels * 4 + mono.byteLength };
}

/**
 * Enforce both budgets, least recently used first: drop decoded audio until
 * the audio tier fits (the analysis stays, so a reopen is still instant),
 * then drop whole entries until the grid tier fits. The entry for `keepKey`
 * (the file on screen) keeps its audio even if it alone is over budget.
 */
function enforceCacheBudget(keepKey: string): void {
  let audioTotal = 0;
  let gridTotal = 0;
  for (const e of analysisCache.values()) {
    audioTotal += e.audio?.bytes ?? 0;
    gridTotal += e.grid.data.byteLength + (e.grid.phase?.byteLength ?? 0);
  }
  for (const [k, e] of analysisCache) {
    if (audioTotal <= AUDIO_CACHE_MAX_BYTES) break;
    if (k !== keepKey && e.audio) {
      audioTotal -= e.audio.bytes;
      e.audio = null;
    }
  }
  for (const [k, e] of analysisCache) {
    if (gridTotal <= GRID_CACHE_MAX_BYTES) break;
    if (k === keepKey) continue;
    analysisCache.delete(k);
    gridTotal -= e.grid.data.byteLength + (e.grid.phase?.byteLength ?? 0);
  }
}

/** Insert or refresh `key` as the most recently used entry, then trim. */
function cacheTouch(key: string, entry: CachedAnalysis): void {
  analysisCache.delete(key);
  analysisCache.set(key, entry);
  enforceCacheBudget(key);
}

/** Give the (fresh) worker the samples it needs to serve zoom requests. */
function holdInWorker(mono: Float32Array, params: Partial<StftParams>): void {
  // Send a copy: transferring the cached array would detach it.
  const samples = mono.slice();
  const req: HoldRequest = { type: 'hold', samples, params };
  ensureWorker().postMessage(req, [samples.buffer]);
}

/** Show the file-level facts, rulers and title for a decoded file. */
function showFileFacts(file: File, facts: FileFacts): void {
  sampleRate = facts.sampleRate;
  currentClaimedFormat = facts.format;
  lastFacts = facts;
  currentDurationSec = facts.durationSec;
  setFacts(facts);
  setFreqRuler(sampleRate);
  setTimeRuler(0, facts.durationSec);
  // Show the current file in the window title bar.
  const shortName = file.name.length > 40 ? file.name.slice(0, 37) + '…' : file.name;
  document.title = `SpectreGram — ${shortName}`;
}

/**
 * Repaint a cached analysis instantly. With cached audio, playback and zoom
 * are ready at once; without it, the file is re-decoded in the background
 * (the graph and verdict are already on screen, so nothing visibly waits).
 */
async function openFromCache(file: File, key: string, hit: CachedAnalysis, gen: number): Promise<void> {
  hideEmptyState();
  hideProgress();
  showFileFacts(file, hit.facts);
  fullGrid = hit.grid;
  updateMessageButton();
  const ctx = spectrogramCtx();
  if (ctx) renderSpectrogram(ctx, hit.grid);
  lastVerdict = {
    cutoffHz: hit.cutoffHz,
    sampleRate: hit.facts.sampleRate,
    claimedFormat: hit.facts.format,
    tooShort: hit.tooShort,
  };
  renderVerdict();
  const desktop = window.spectregramDesktop;
  if (desktop) void desktop.reportSpectrogramState(true);

  if (hit.audio) {
    audioBuffer = hit.audio.buffer;
    holdInWorker(hit.audio.mono, hit.params);
    cacheTouch(key, hit);
    return;
  }

  audioBuffer = null; // playback/zoom return once the background decode lands
  cacheTouch(key, hit);
  const res = await decodeFile(file);
  if (gen !== openGen) return; // another file was opened meanwhile
  if (!res.ok) {
    toast(t('toastPlaybackUnavailable', { message: res.message }), 'error');
    return;
  }
  audioBuffer = res.buffer;
  hit.audio = makeCachedAudio(res.buffer, res.mono);
  holdInWorker(res.mono, hit.params);
  cacheTouch(key, hit);
}

// --- File intake ------------------------------------------------------------

async function handleFile(file: File): Promise<void> {
  const gen = ++openGen;
  // Cancel any in-flight analysis and playback before starting fresh; a new
  // file starts with the cue back at 0:00 (ruler seek, R4).
  teardownWorker();
  cueSec = 0;
  stopPlayback();
  resetZoomState();
  pendingCache = null;
  const dot = file.name.lastIndexOf('.');
  currentBaseName = dot > 0 ? file.name.slice(0, dot) : file.name || 'spectregram';
  setTrackName(file.name);
  const desktop = window.spectregramDesktop;
  if (desktop) void desktop.reportSpectrogramState(false);

  const key = await fileKey(file);
  if (gen !== openGen) return; // a newer file was opened meanwhile
  const hit = key ? analysisCache.get(key) : undefined;
  if (key && hit) {
    await openFromCache(file, key, hit, gen);
    return;
  }

  lastVerdict = null; // a new file has no verdict yet, even in another language
  setVerdictPending(t('statusDecoding'));
  setProgress(0);
  const res: DecodeResult = await decodeFile(file);
  if (gen !== openGen) return;
  if (!res.ok) {
    console.warn('decode failed:', res.message);
    setFacts(null);
    toast(res.message, 'error');
    hideProgress();
    setVerdict('');
    return;
  }

  audioBuffer = res.buffer;
  showFileFacts(file, res.facts);
  setVerdictPending(t('statusAnalyzing', { pct: 0 }));

  const params = stftParamsFor(res.mono.length);

  const w = ensureWorker();
  const req: AnalyzeRequest = {
    type: 'analyze',
    samples: res.mono,
    params,
    sampleRate: res.facts.sampleRate,
    claimedFormat: res.facts.format,
  };
  // Keep a copy for the cache first: the transfer below detaches res.mono.
  if (key) {
    pendingCache = {
      key,
      facts: res.facts,
      params,
      audio: makeCachedAudio(res.buffer, res.mono.slice()),
    };
  }
  // Transfer the mono buffer (we keep the AudioBuffer for playback separately).
  w.postMessage(req, [res.mono.buffer]);
}

function setupWindowDrop(): void {
  // Whole-app drag & drop: accept a file dropped anywhere on the window.
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('dragenter', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => {
    e.preventDefault();
    const file = e.dataTransfer?.files?.[0];
    if (!file) return;
    // A dropped single file is not the folder that was listed.
    void window.spectregramDesktop?.resetFolder?.();
    void handleFile(file);
  });
}

let emptyStateHinting = false;
let emptyStateFolderMode = false;

/** Start-screen copy in the current language (hover shows the click hints). */
function refreshEmptyStateText(): void {
  const ghost = el<HTMLButtonElement>('empty-ghost');
  const text = $('empty-text');
  const copy = $('empty-text-inner');
  if (!text || !copy) return;
  const folder = Boolean(window.spectregramDesktop?.chooseFolder);
  const hinting = emptyStateHinting && !emptyStateFolderMode;
  copy.textContent = emptyStateFolderMode
    ? t('emptyFolderPick')
    : hinting
      ? t(folder ? 'emptyFolderHint' : 'emptyClickHint')
      : t('dropHint');
  text.classList.toggle('hint', hinting);
  ghost?.classList.toggle('hinting', hinting);
}

/** A folder is open with no file picked: swap the intake for a list prompt. */
function setEmptyStateFolderMode(on: boolean): void {
  emptyStateFolderMode = on;
  if (on) emptyStateHinting = false;
  const empty = $('empty-state');
  empty?.classList.toggle('folder-mode', on);
  const intake = $('empty-intake');
  if (intake) intake.hidden = on;
  const pick = $('empty-folder-pick');
  if (pick) pick.hidden = !on;
  refreshEmptyStateText();
}

/**
 * The haunted start screen is also the intake: click the ghost to pick a file,
 * double-click it to pick a folder (desktop). A single click is held briefly so
 * a double-click can cancel the file dialog instead of opening two pickers.
 */
function setupEmptyState(): void {
  const ghost = el<HTMLButtonElement>('empty-ghost');
  const input = el<HTMLInputElement>('file-input');
  if (!ghost || !input) return;
  let clickTimer = 0;
  ghost.addEventListener('click', (e) => {
    if (e.detail > 1) {
      clearTimeout(clickTimer);
      return;
    }
    if (e.detail === 0) {
      input.click(); // keyboard activation: no double-click to wait for
      return;
    }
    clearTimeout(clickTimer);
    clickTimer = window.setTimeout(() => input.click(), 300);
  });
  ghost.addEventListener('dblclick', () => {
    clearTimeout(clickTimer);
    void window.spectregramDesktop?.chooseFolder?.();
  });

  // Hovering turns the ghost and its caption into the click/double-click hint.
  const showHint = (on: boolean): void => {
    emptyStateHinting = on;
    refreshEmptyStateText();
  };
  ghost.addEventListener('mouseenter', () => showHint(true));
  ghost.addEventListener('mouseleave', () => showHint(false));
  ghost.addEventListener('focus', () => showHint(true));
  ghost.addEventListener('blur', () => showHint(false));
}

function setupIntake(): void {
  const input = el<HTMLInputElement>('file-input');
  if (!input) return;
  input.addEventListener('change', () => {
    const file = input.files?.[0];
    if (file) {
      // Picking a single file ends the folder session (same as a drop).
      void window.spectregramDesktop?.resetFolder?.();
      void handleFile(file);
    }
    input.value = ''; // allow re-picking the same file
  });
}

// --- Controls ---------------------------------------------------------------

const PALETTE_CYCLE: ReadonlyArray<{ name: PaletteName; label: string }> = [
  { name: 'spectrum', label: 'Palette: Spectrum' },
  { name: 'hellfire', label: 'Palette: Hellfire' },
  { name: 'ectoplasm', label: 'Palette: Ectoplasm' },
  { name: 'pumpkin', label: 'Palette: Pumpkin' },
  { name: 'wraith', label: 'Palette: Wraith' },
  { name: 'ghost', label: 'Palette: Ghost' },
];

/** Palette button: gradient thumbnail of the active palette + tooltip/label. */
function updatePaletteButton(): void {
  const btn = $('palette-toggle');
  const swatch = $('palette-swatch');
  const active = getActivePaletteName();
  const entry = PALETTE_CYCLE.find((p) => p.name === active) ?? PALETTE_CYCLE[0];
  const label = t('paletteLabel', { name: entry.label.replace(/^Palette: /, '') });
  if (btn) {
    btn.title = label;
    btn.setAttribute('aria-label', label);
  }
  if (swatch) swatch.style.background = paletteGradientCss(active);
}

/**
 * Phase overlay toggle (spec: .kiro/specs/phase-view/): the same palette
 * spectrogram, with each bin's phase rotating its colour's hue. The button and
 * the legend description follow the mode; the graph repaints from the grid
 * already in memory, so switching is instant and never re-runs the STFT.
 */
function updateViewButton(): void {
  const btn = $('phase-btn');
  const phase = getViewMode() === 'phase';
  if (btn) {
    btn.classList.toggle('active', phase);
    btn.setAttribute('aria-pressed', String(phase));
    const label = phase ? t('phaseOn') : t('phaseOff');
    btn.title = label;
    btn.setAttribute('aria-label', label);
  }
  const legend = $('legend');
  if (legend) {
    if (phase) {
      legend.title = t('legendPhaseTitle');
      legend.setAttribute('aria-label', t('legendPhaseAria'));
    } else {
      legend.title = t('legendTitle');
      legend.setAttribute('aria-label', t('legendAria'));
    }
  }
}

function setupPhaseToggle(): void {
  const btn = $('phase-btn');
  if (!btn) return;
  btn.addEventListener('click', () => {
    const next = getViewMode() === 'phase' ? 'magnitude' : 'phase';
    if (next === 'phase' && !hasPhaseData()) {
      toast(t('toastNoPhase'), 'error');
      return;
    }
    setViewMode(next);
    updateLegend();
    updateViewButton();
    toast(next === 'phase' ? t('toastPhaseOn') : t('toastPhaseOff'));
  });
  updateViewButton();
}

function setupPaletteToggle(): void {
  const btn = $('palette-toggle');
  if (!btn) return;
  btn.addEventListener('click', () => {
    const idx = PALETTE_CYCLE.findIndex((p) => p.name === getActivePaletteName());
    const next = PALETTE_CYCLE[(idx + 1) % PALETTE_CYCLE.length];
    setActivePalette(next.name);
    updateLegend();
    updatePaletteButton();
  });
  updatePaletteButton();
}

/** Save PNG bytes. Desktop: native save dialog; web: browser download. */
function savePngBlob(blob: Blob, fileName: string): Promise<boolean> {
  const desktop = window.spectregramDesktop;
  if (desktop) return blob.arrayBuffer().then((ab) => desktop.savePng(ab, fileName));
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return Promise.resolve(true);
}

/** Rulers / legend checkboxes — they apply to every export shape. */
function exportDecorations(): { rulers: boolean; legend: boolean } {
  return {
    rulers: el<HTMLInputElement>('export-rulers')?.checked !== false,
    legend: el<HTMLInputElement>('export-legend')?.checked !== false,
  };
}

function canvasToPng(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('PNG encoding failed'))), 'image/png');
  });
}

/** Compose the rows into one PNG — graph pixels plus any requested rulers/legend. */
function composePng(rows: ExportRow[], columns: number, bandHeight: number = CANVAS_HEIGHT): Promise<Blob> {
  const { rulers, legend } = exportDecorations();
  const canvas = composeExportImage(
    {
      rows,
      columns,
      nyquistHz: sampleRate / 2,
      dbRange: getDbRange(),
      palette: buildPalette(getActivePaletteName()),
      timeStepFor: (span) => pickStep(TIME_STEPS, span, timeRulerMaxLabels(columns)),
      formatTime: (sec) => fmtTime(sec),
      formatHz: fmtFreq,
    },
    rulers,
    legend,
    bandHeight,
  );
  return canvasToPng(canvas);
}

/** Export what is on screen (the current view, zoom included). */
function savePngFromCanvas(): Promise<boolean> {
  const canvas = el<HTMLCanvasElement>('canvas');
  if (!canvas) return Promise.resolve(false);
  const r = viewRange();
  return composePng([{ source: canvas, startSec: r.start, endSec: r.end }], CANVAS_WIDTH).then(
    (blob) => savePngBlob(blob, `${currentBaseName}-spectrogram.png`),
  );
}

// Options > Advanced Export (on by default): Export opens the settings panel.
// Turned off, Export saves the graph on screen straight away, with no prompt.
let advancedExport = true;

/** Export entry point: toolbar button, Ctrl/Cmd+S and File > Export PNG…. */
function startExport(): void {
  if (advancedExport) {
    openExportPanel();
    return;
  }
  void quickExport();
}

/** Advanced export off: save exactly the view on screen, no panel. */
async function quickExport(): Promise<void> {
  const canvas = el<HTMLCanvasElement>('canvas');
  if (!canvas || !fullGrid) {
    toast(t('toastOpenFirst'), 'error');
    return;
  }
  const name = `${currentBaseName}-spectrogram.png`;
  try {
    const saved = await savePngBlob(await canvasToPng(canvas), name);
    toast(saved ? t('toastSaved', { name }) : t('toastSaveCancelled'));
  } catch (e) {
    console.error('export failed:', e);
    toast(t('toastExportFailed'), 'error');
  }
}

function setupPng(): void {
  const btn = $('png-btn');
  if (!btn) return;
  // The button and File > Export PNG… share startExport() (panel or quick save).
  btn.addEventListener('click', startExport);
}

// --- PNG export panel --------------------------------------------------------
// Three shapes of export. Current view: one 1024×512 frame, exactly what the
// canvas shows. Lossless: the whole track as pixel-exact grid data — strips
// keep the native bin height, so nothing is blended (phase included) — split
// into parts if asked. Custom: the whole track at the 512 display height,
// split by speed or parts; a picture, not data. Each strip is re-analyzed by
// the worker at full width, so a stacked export has the same detail as a
// zoomed view rather than a stretched overview.

let exportReqId = 0;

function exportModalOpen(): boolean {
  const modal = $('export-modal');
  return !!modal && !modal.hidden;
}

type ExportMode = 'current' | 'lossless' | 'custom';

/** Active mode and the custom controls: `speed` (how wide each strip is) and
 *  `parts` (how many strips). Lossless paints at 1× and has its own parts
 *  menu, so the custom controls only describe the custom export. */
function exportModeChoice(): { mode: ExportMode; speed: string; parts: string } {
  const raw = document.querySelector<HTMLInputElement>("input[name='export-mode']:checked")?.value;
  const mode: ExportMode = raw === 'lossless' || raw === 'custom' ? raw : 'current';
  if (mode === 'lossless') {
    return { mode, speed: '1', parts: el<HTMLSelectElement>('export-lossless-parts')?.value ?? '1' };
  }
  return {
    mode,
    speed: el<HTMLSelectElement>('export-speed')?.value ?? '1',
    parts: el<HTMLSelectElement>('export-parts')?.value ?? '4',
  };
}

/** Plan for the current menu selection, or null for current view / no track. */
function currentExportPlan(): ExportPlan | null {
  const { mode, speed, parts } = exportModeChoice();
  if (mode === 'current') return null;
  const dur = trackDuration();
  // Lossless ignores speed: it keeps the analysis hop, so time is never
  // compressed; the part count only decides how the stack is cut.
  return mode === 'lossless'
    ? planLosslessExport(dur, parts, sampleRate)
    : planExport(dur, speed, parts);
}

/** What the export will carry, for the panel's info line: the palette in use
 *  ("style") and whether the phase overlay is selected — the two facts that
 *  decide what the pixels mean, shown before anything is saved. */
function exportInfoSuffix(): string {
  const entry = PALETTE_CYCLE.find((p) => p.name === getActivePaletteName()) ?? PALETTE_CYCLE[0];
  const style = entry.label.replace(/^Palette: /, '');
  return ` · ${style} style · Phase overlay ${getViewMode() === 'phase' ? 'on' : 'off'}`;
}

/** Keep the panel's rows and the strip summary in step with the menu. */
function updateExportPanel(): void {
  const { mode, speed } = exportModeChoice();
  const custom = $('export-custom');
  const losslessBox = $('export-lossless');
  const summary = $('export-summary');
  if (custom) custom.hidden = mode !== 'custom';
  if (losslessBox) losslessBox.hidden = mode !== 'lossless';
  if (!summary) return;
  const info = exportInfoSuffix();
  if (mode === 'current') {
    const { rulers, legend } = exportDecorations();
    const lay = exportLayout(1, CANVAS_WIDTH, rulers, legend);
    summary.textContent = `${t('exportCurrent')} · ${lay.width} × ${lay.height} px${info}`;
    return;
  }
  const plan = currentExportPlan();
  if (!plan) {
    summary.textContent = t('toastOpenFirst');
    return;
  }
  const { rulers, legend } = exportDecorations();
  const lay = exportLayout(
    plan.strips,
    plan.columns,
    rulers,
    legend,
    exportBandHeight(fullGrid?.bins ?? 0, mode === 'lossless'),
  );
  // Both controls describe the same picture: speed sets each strip's width,
  // parts sets how many strips are stacked.
  const noun = plan.strips === 1 ? t('exportStripOne') : t('exportStripMany');
  const each =
    plan.strips > 1 ? ` · ${t('exportEach', { time: fmtTime(plan.stripSeconds) })}` : '';
  if (mode === 'lossless') {
    summary.textContent = `${t('exportLossless')} · ${plan.strips} ${noun} · ${lay.width} × ${lay.height} px${each}${info}`;
  } else {
    const speedLabel = speed === 'slowest' ? t('exportSlowestFactor') : `${speed}×`;
    summary.textContent = `${t('exportCustom')} · ${plan.strips} ${noun} · ${lay.width} × ${lay.height} px${each} · ${speedLabel}${info}`;
  }
}

function openExportPanel(): void {
  const modal = $('export-modal');
  if (!modal) return;
  if (!fullGrid) {
    toast(t('toastOpenFirst'), 'error');
    return;
  }
  updateExportPanel();
  modal.hidden = false;
  el<HTMLButtonElement>('export-go')?.focus();
}

function closeExportPanel(): void {
  const modal = $('export-modal');
  if (modal) modal.hidden = true;
  el<HTMLButtonElement>('png-btn')?.focus();
}

/** Ask the worker to re-analyze each strip; resolves with one grid per strip. */
function requestExportBands(
  ranges: { startSample: number; endSample: number }[],
  columns: number,
): Promise<DbGrid[]> {
  const w = worker;
  if (!w) return Promise.reject(new Error('analysis worker is not running'));
  return new Promise<DbGrid[]>((resolve, reject) => {
    const id = ++exportReqId;
    const onMessage = (ev: MessageEvent): void => {
      const msg = ev.data as WorkerMessage;
      if (msg.type === 'export-result' && msg.id === id) {
        w.removeEventListener('message', onMessage);
        resolve(msg.bands);
      } else if (msg.type === 'export-error' && msg.id === id) {
        w.removeEventListener('message', onMessage);
        reject(new Error(msg.message));
      }
    };
    w.addEventListener('message', onMessage);
    const req: ExportBandsRequest = { type: 'export-bands', id, ranges, columns };
    w.postMessage(req);
  });
}

/** Compose the strips into one tall PNG and hand it to the save path.
 *  Lossless strips keep the native bin height; custom strips use 512. */
async function exportStacked(plan: ExportPlan, lossless: boolean): Promise<void> {
  const dur = trackDuration();
  const ranges = bandRanges(plan, dur, sampleRate);
  if (!ranges.length) {
    toast(t('toastNothingExport'), 'error');
    return;
  }
  const bands = await requestExportBands(ranges, plan.columns);
  if (!bands.length) {
    toast(t('toastNothingExport'), 'error');
    return;
  }
  const rows: ExportRow[] = bands.map((grid, i) => ({
    grid,
    startSec: ranges[i].startSample / sampleRate,
    endSec: ranges[i].endSample / sampleRate,
  }));
  const blob = await composePng(rows, plan.columns, exportBandHeight(fullGrid?.bins ?? 0, lossless));
  const name = lossless
    ? bands.length > 1
      ? `${currentBaseName}-lossless-stacked.png`
      : `${currentBaseName}-lossless.png`
    : bands.length > 1
      ? `${currentBaseName}-stacked.png`
      : `${currentBaseName}-whole.png`;
  const saved = await savePngBlob(blob, name);
  toast(
    saved
      ? bands.length > 1
        ? t('toastSavedStrips', { name, n: bands.length })
        : t('toastSavedWidth', { name, width: plan.columns })
      : t('toastSaveCancelled'),
  );
  if (saved) closeExportPanel();
}

async function runExport(): Promise<void> {
  const go = el<HTMLButtonElement>('export-go');
  const { mode } = exportModeChoice();
  if (mode === 'current') {
    try {
      const saved = await savePngFromCanvas();
      toast(saved ? `Saved ${currentBaseName}-spectrogram.png` : 'Save cancelled.');
      if (saved) closeExportPanel();
    } catch (e) {
      console.error('export failed:', e);
      toast(t('toastExportFailed'), 'error');
    }
    return;
  }
  const plan = currentExportPlan();
  if (!plan) {
    toast(t('toastOpenFirst'), 'error');
    return;
  }
  if (!fullGrid || !worker || !audioBuffer) {
    toast(t('toastAudioLoading'), 'error');
    return;
  }
  if (go) {
    go.disabled = true;
    go.textContent = t('exporting');
  }
  try {
    await exportStacked(plan, mode === 'lossless');
  } catch (e) {
    console.error('stacked export failed:', e);
    toast(`Export failed: ${e instanceof Error ? e.message : String(e)}`, 'error');
  } finally {
    if (go) {
      go.disabled = false;
      go.textContent = t('exportGo');
    }
  }
}

function setupExportPanel(): void {
  const modal = $('export-modal');
  if (!modal) return;
  for (const input of modal.querySelectorAll<HTMLInputElement>("input[name='export-mode']")) {
    input.addEventListener('change', updateExportPanel);
  }
  for (const id of ['export-speed', 'export-parts', 'export-lossless-parts']) {
    el<HTMLSelectElement>(id)?.addEventListener('change', updateExportPanel);
  }
  for (const id of ['export-rulers', 'export-legend']) {
    el<HTMLInputElement>(id)?.addEventListener('change', updateExportPanel);
  }
  $('export-cancel')?.addEventListener('click', closeExportPanel);
  el<HTMLButtonElement>('export-go')?.addEventListener('click', () => void runExport());
  // Clicking the dimmed backdrop cancels; clicks inside the card don't.
  modal.addEventListener('click', (e) => {
    if (e.target === modal) closeExportPanel();
  });
  // While open the panel owns Esc, so it can't also reset the zoom.
  window.addEventListener(
    'keydown',
    (e) => {
      if (!exportModalOpen() || e.key !== 'Escape') return;
      e.stopImmediatePropagation();
      closeExportPanel();
    },
    { capture: true },
  );
}

/** File > Export PNG…: the same panel the toolbar button opens. */
function setupMenuExport(): void {
  const desktop = window.spectregramDesktop;
  if (!desktop) return;
  desktop.onExportOpen(startExport);
}

// The open folder's listing, in panel order, and the row selected in it — what
// Back/Skip step through (the panel owns the rows, src/main.ts the state).
let folderPaths: string[] = [];
let folderSelectedPath = '';

/**
 * Back/Skip follow the folder listing, so both stay disabled when no folder is
 * open, and one end disables at the first or last file.
 */
function updateTransportButtons(): void {
  const i = folderPaths.indexOf(folderSelectedPath);
  const prev = el<HTMLButtonElement>('prev-btn');
  const next = el<HTMLButtonElement>('next-btn');
  if (prev) prev.disabled = i <= 0;
  if (next) next.disabled = i < 0 || i >= folderPaths.length - 1;
}

/** Highlight the row for `path` (and scroll it into view); '' clears it. */
function selectFolderRow(path: string): void {
  const list = el<HTMLUListElement>('folder-list');
  let found: HTMLElement | null = null;
  if (list) {
    for (const li of list.querySelectorAll<HTMLElement>('li')) {
      const on = Boolean(path) && li.dataset.path === path;
      li.classList.toggle('selected', on);
      if (on) found = li;
    }
  }
  folderSelectedPath = found ? path : '';
  found?.scrollIntoView({ block: 'nearest' });
  updateTransportButtons();
}

let folderFilterQuery = '';

/** Folder panel's second row: show rows matching the text, count shown/total. */
function applyFolderFilter(): void {
  const list = el<HTMLUListElement>('folder-list');
  if (!list) return;
  const q = folderFilterQuery.trim().toLowerCase();
  let shown = 0;
  const rows = list.querySelectorAll<HTMLLIElement>('li');
  for (const li of rows) {
    const hay = li.dataset.search ?? li.textContent ?? '';
    const hit = !q || hay.toLowerCase().includes(q);
    li.hidden = !hit;
    if (hit) shown++;
  }
  const count = $('folder-filter-count');
  if (count) count.textContent = `${shown} / ${rows.length}`;
  const clear = el<HTMLButtonElement>('folder-filter-clear');
  if (clear) clear.hidden = folderFilterQuery.length === 0;
}

/** Open the previous (-1) or next (+1) audio file in the folder listing. */
function stepFolder(delta: -1 | 1): void {
  const desktop = window.spectregramDesktop;
  const i = folderPaths.indexOf(folderSelectedPath);
  const target = i >= 0 ? folderPaths[i + delta] : '';
  if (!desktop || !target) return;
  selectFolderRow(target);
  void desktop.openFolderFile(target);
}

/**
 * A single file was opened instead of the folder (File ▸ Open, open-with, a
 * drop, the file picker): the panel no longer describes what is on screen, so
 * it goes back to "no folder selected" and any scan of the old folder stops.
 */
function clearFolderPanel(): void {
  const panel = el<HTMLElement>('folder-panel');
  const list = el<HTMLUListElement>('folder-list');
  const loading = el<HTMLElement>('folder-loading');
  const nameNode = el<HTMLSpanElement>('folder-name');
  const refreshBtn = el<HTMLButtonElement>('refresh-btn');
  const scanBtn = el<HTMLButtonElement>('scan-btn');
  if (loading) loading.hidden = true;
  if (list) {
    list.replaceChildren();
    list.hidden = false;
  }
  folderFilterQuery = '';
  const filterRow = el<HTMLElement>('folder-filter-row');
  const filterInput = el<HTMLInputElement>('folder-filter');
  const filterClear = el<HTMLButtonElement>('folder-filter-clear');
  if (filterRow) filterRow.hidden = false;
  if (filterInput) {
    filterInput.value = '';
    filterInput.disabled = false;
  }
  if (filterClear) filterClear.disabled = false;
  applyFolderFilter();
  if (nameNode) {
    nameNode.textContent = '';
    nameNode.title = '';
  }
  if (refreshBtn) {
    refreshBtn.disabled = false;
    refreshBtn.classList.remove('spinning');
  }
  if (scanBtn) scanBtn.disabled = false;
  setEmptyStateFolderMode(false);
  if (panel) panel.hidden = true;
  el<HTMLElement>('spectrogram-box')?.classList.remove('folder-open');
  document.querySelector('main')?.classList.remove('folder-open');
  onFolderForScan('', []);
  folderPaths = [];
  selectFolderRow('');
}

/** File > Start Over: drop the selected audio and folder, back to the start screen. */
function startOver(): void {
  openGen++;
  teardownWorker();
  cueSec = 0;
  stopPlayback();
  pendingCache = null;
  closeExportPanel();
  closeMessageModal();
  closeReportModal();
  resetZoomState();
  lastVerdict = null;
  lastFacts = null;
  audioBuffer = null;
  sampleRate = 0;
  currentDurationSec = 0;
  currentClaimedFormat = '';
  currentBaseName = 'spectregram';
  hideProgress();
  setFacts(null);
  setVerdict('');
  setTrackName('');
  setFreqRuler(0);
  setTimeRuler(0, 0);
  emptyStateHinting = false;
  setEmptyStateFolderMode(false);
  const empty = $('empty-state');
  if (empty) empty.hidden = false;
  const canvas = el<HTMLCanvasElement>('canvas');
  const ctx = canvas?.getContext('2d');
  if (ctx && canvas) ctx.clearRect(0, 0, canvas.width, canvas.height);
  document.title = 'SpectreGram';
  updatePlayButton();
  updateTransportButtons();
  const desktop = window.spectregramDesktop;
  if (desktop) {
    void desktop.reportSpectrogramState(false);
    void desktop.resetFolder();
  }
}

/** Folder panel: list audio files from an opened folder; clicking one opens it. */
function setupFolderPanel(): void {
  const desktop = window.spectregramDesktop;
  if (!desktop) return;
  const box = el<HTMLElement>('spectrogram-box');
  const panel = el<HTMLElement>('folder-panel');
  const list = el<HTMLUListElement>('folder-list');
  const nameNode = el<HTMLSpanElement>('folder-name');
  if (!box || !panel || !list || !nameNode) return;
  const filterRow = el<HTMLElement>('folder-filter-row');
  const filterInput = el<HTMLInputElement>('folder-filter');
  const filterClear = el<HTMLButtonElement>('folder-filter-clear');
  if (filterInput) {
    filterInput.addEventListener('input', () => {
      folderFilterQuery = filterInput.value;
      applyFolderFilter();
    });
  }
  filterClear?.addEventListener('click', () => {
    folderFilterQuery = '';
    if (filterInput) {
      filterInput.value = '';
      filterInput.focus();
    }
    applyFolderFilter();
  });

  const refreshBtn = el<HTMLButtonElement>('refresh-btn');
  // The loading state (below) disables the button and spins its icon for
  // the whole walk, whichever way the load was started (R1b, R1c).
  refreshBtn?.addEventListener('click', async () => {
    try {
      await desktop.refreshFolder();
    } catch (e) {
      console.error('refresh failed:', e);
      toast('Could not refresh the folder.', 'error');
    }
  });

  // Loading state (R1c): while a folder is walked, the list gives way to a
  // Halloween message with a live count, and Refresh/Scan are disabled.
  const loadingNode = el<HTMLElement>('folder-loading');
  const loadingDetail = $('folder-loading-detail');
  const scanBtn = el<HTMLButtonElement>('scan-btn');
  const setFolderLoading = (active: boolean, folderName = '', found = 0): void => {
    if (loadingNode) loadingNode.hidden = !active;
    list.hidden = active;
    if (filterRow) filterRow.hidden = active;
    if (filterInput) filterInput.disabled = active;
    if (filterClear) filterClear.disabled = active;
    if (refreshBtn) {
      refreshBtn.disabled = active;
      refreshBtn.classList.toggle('spinning', active);
    }
    if (scanBtn) scanBtn.disabled = active;
    if (!active) return;
    if (loadingDetail) {
      const n = `${found.toLocaleString()} audio file${found !== 1 ? 's' : ''}`;
      loadingDetail.textContent = folderName ? `Searching “${folderName}” — ${n} found` : `${n} found`;
    }
    // The panel may not be showing yet (first folder of the session).
    panel.hidden = false;
    box.classList.add('folder-open');
    document.querySelector('main')?.classList.add('folder-open');
  };
  desktop.onFolderLoading(({ active, folderName, found, refreshed }) => {
    if (active && !panel.hidden && !loadingNode?.hidden) {
      setFolderLoading(true, folderName, found); // progress update only
      return;
    }
    if (active) {
      // A load is starting: whatever is scanning is about to be out of date.
      if (scanning) scanCancelRequested = true;
      if (!refreshed && nameNode) {
        nameNode.textContent = folderName ?? '';
        nameNode.title = folderName ?? '';
      }
    }
    setFolderLoading(active, folderName, found);
  });

  desktop.onFolderLoaded(({ folderName, files, truncated, refreshed }) => {
    setFolderLoading(false);
    setEmptyStateFolderMode(true);
    onFolderForScan(folderName, files);
    nameNode.textContent = folderName;
    nameNode.title = folderName;
    list.replaceChildren();
    // A new folder starts with a clean filter; a refresh keeps it.
    if (!refreshed) {
      folderFilterQuery = '';
      if (filterInput) filterInput.value = '';
    }
    // Back/Skip walk this order; a refresh keeps the current row selected (R1b).
    folderPaths = files.map((f) => f.path);
    if (!refreshed) folderSelectedPath = '';
    for (const { path: filePath, name } of files) {
      const li = document.createElement('li');
      // `name` is relative to the opened folder (subfolders included);
      // the tooltip shows it in full when the panel ellipsizes it.
      li.textContent = name;
      li.title = name;
      li.tabIndex = 0;
      const open = () => void desktop.openFolderFile(filePath);
      li.addEventListener('click', () => {
        selectFolderRow(filePath);
        open();
      });
      li.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          selectFolderRow(filePath);
          open();
        }
      });
      li.dataset.path = filePath;
      li.dataset.search = name;
      list.appendChild(li);
    }
    applyFolderFilter();
    // Re-apply the selection (a refresh keeps it, and it scrolls back into view).
    selectFolderRow(folderSelectedPath);
    panel.hidden = false;
    box.classList.add('folder-open');
    document.querySelector('main')?.classList.add('folder-open');
    const count = t(files.length === 1 ? 'audioFileOne' : 'audioFileMany', { n: files.length });
    const what = refreshed
      ? t('toastRefreshed', { name: folderName, count })
      : t('toastFolder', { name: folderName, count });
    if (truncated) toast(t('toastFolderCapped', { what, count }));
    else toast(what);
  });

  // The shell opened a single file, so the listing it had is gone.
  desktop.onFolderCleared(clearFolderPanel);
}

// --- Folder report: Scan → drumroll → collector rating -----------------------
// Spec: .kiro/specs/folder-report/. The scan itself is src/scan.ts and the
// rating/report text is src/report.ts; this is only the UI around them.

const REPORT_FILE_NAME = 'spectregram-report.md';

let scanFolderName = '';
let scanFiles: FolderFile[] = [];
let scanning = false;
let scanCancelRequested = false;
/** Bumped per folder load; a scan of an older folder drops its result. */
let scanFolderGen = 0;
let reportMarkdown = '';
/** The drumroll playing right now, so Close/Esc can silence it. */
let activeDrumroll: Drumroll | null = null;

function scanButtonIdle(): void {
  const btn = $('scan-btn');
  if (!btn) return;
  btn.classList.remove('scanning');
  btn.textContent = t('scan');
  btn.title = t('scanTitle');
}

/** A folder was (re)loaded: remember its files and stop any running scan. */
function onFolderForScan(folderName: string, files: FolderFile[]): void {
  scanFolderGen++;
  if (scanning) scanCancelRequested = true;
  scanFolderName = folderName;
  scanFiles = files;
  scanButtonIdle();
}

function reportModalOpen(): boolean {
  const modal = $('report-modal');
  return !!modal && !modal.hidden;
}

function closeReportModal(): void {
  activeDrumroll?.stop();
  activeDrumroll = null;
  $('report-drum')?.classList.remove('rolling');
  const modal = $('report-modal');
  if (modal) modal.hidden = true;
}

/** Reveal click: shake the drum, play the roll, reveal the rating on the crash. */
async function rollAndReveal(): Promise<void> {
  const drum = $('report-drum');
  const drumStage = $('report-drumroll');
  const drumText = $('report-drumroll-text');
  const reveal = $('report-reveal');
  const btn = el<HTMLButtonElement>('report-reveal-btn');
  if (!drum || !drumStage || !drumText || !reveal || !btn || activeDrumroll) return;
  btn.hidden = true;
  drumText.textContent = t('drumroll');
  drum.classList.add('rolling');
  const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
  const roll = playDrumroll({ reducedMotion: reduced });
  activeDrumroll = roll;
  await roll.done;
  if (activeDrumroll !== roll) return; // closed (and stopped) mid-roll
  activeDrumroll = null; // the crash rings out on its own
  drum.classList.remove('rolling');
  drumStage.hidden = true;
  reveal.hidden = false;
  el<HTMLButtonElement>('report-save')?.focus();
}

/**
 * Show the modal on the drumroll screen, waiting for Reveal. The rating and
 * class counts are filled in now but stay hidden until the roll's crash.
 */
// The report's ratings and class names live in report.ts as English text (they
// also go into the saved Markdown, which stays English); map them to keys for
// the dialog only.
const RATING_I18N: Record<string, { title: I18nKey; blurb: I18nKey }> = {
  'Lossy Lurker': { title: 'ratingLurkerTitle', blurb: 'ratingLurkerBlurb' },
  'Lost in the Fog': { title: 'ratingFogTitle', blurb: 'ratingFogBlurb' },
  'Crypt Keeper — a true collector': { title: 'ratingKeeperTitle', blurb: 'ratingKeeperBlurb' },
  'Avid Collector': { title: 'ratingAvidTitle', blurb: 'ratingAvidBlurb' },
  'Haunted Hoarder': { title: 'ratingHoarderTitle', blurb: 'ratingHoarderBlurb' },
  'Costume Party Noob': { title: 'ratingNoobTitle', blurb: 'ratingNoobBlurb' },
};
const CLASS_I18N: Record<QualityClass, { label: I18nKey; short: I18nKey }> = {
  genuine: { label: 'classGenuine', short: 'classGenuineShort' },
  costume: { label: 'classCostume', short: 'classCostumeShort' },
  inconclusive: { label: 'classInconclusive', short: 'classInconclusiveShort' },
  lossy: { label: 'classLossy', short: 'classLossyShort' },
  nocall: { label: 'classNoCall', short: 'classNoCallShort' },
  failed: { label: 'classFailed', short: 'classFailedShort' },
};

function showReportModal(rows: Parameters<typeof countClasses>[0], total: number, cancelled: boolean): void {
  const modal = $('report-modal');
  const drum = $('report-drumroll');
  const drumText = $('report-drumroll-text');
  const reveal = $('report-reveal');
  if (!modal || !drum || !drumText || !reveal) return;

  const counts = countClasses(rows);
  const rating = rateCollection(counts);
  const ratingKeys = RATING_I18N[rating.title];
  $('report-emoji')!.textContent = rating.emoji;
  $('report-title')!.textContent = ratingKeys ? t(ratingKeys.title) : rating.title;
  $('report-blurb')!.textContent = ratingKeys ? t(ratingKeys.blurb) : rating.blurb;
  const list = $('report-counts')!;
  list.replaceChildren();
  for (const { cls, short, label } of CLASS_INFO) {
    if (!counts[cls]) continue;
    const li = document.createElement('li');
    const keys = CLASS_I18N[cls];
    li.textContent = `${keys ? t(keys.short) : short} · ${counts[cls]}`;
    li.title = keys ? t(keys.label) : label;
    list.appendChild(li);
  }
  $('report-note')!.textContent = cancelled
    ? t('reportNoteCancelled', { n: rows.length, total })
    : t('reportNoteDone', { n: rows.length });

  const n = rows.length;
  activeDrumroll?.stop();
  activeDrumroll = null;
  $('report-drum')?.classList.remove('rolling');
  drumText.textContent = t('reportReady', { n });
  const btn = el<HTMLButtonElement>('report-reveal-btn');
  if (btn) btn.hidden = false;
  drum.hidden = false;
  reveal.hidden = true;
  modal.hidden = false;
  btn?.focus();
}

async function startScan(): Promise<void> {
  const desktop = window.spectregramDesktop;
  const btn = $('scan-btn');
  if (!desktop || !btn || !scanFiles.length) return;
  const gen = scanFolderGen;
  const files = scanFiles;
  const folderName = scanFolderName;
  scanning = true;
  scanCancelRequested = false;
  btn.classList.add('scanning');
  btn.title = t('stopScan');
  btn.textContent = `${t('cancel')} · 0/${files.length}`;
  try {
    const result = await runScan(files, {
      readFile: (p) => desktop.readFile(p),
      isCancelled: () => scanCancelRequested,
      onProgress: (done, total) => {
        if (gen === scanFolderGen) btn.textContent = `${t('cancel')} · ${done}/${total}`;
      },
    });
    if (gen !== scanFolderGen) return; // a different folder was opened meanwhile
    if (!result.rows.length) {
      toast(t('toastScanCancelled'));
      return;
    }
    reportMarkdown = buildReportMarkdown({
      folderName,
      scannedAt: new Date(),
      rows: result.rows,
      total: files.length,
      cancelled: result.cancelled,
    });
    showReportModal(result.rows, files.length, result.cancelled);
  } catch (e) {
    console.error('scan failed:', e);
    if (gen === scanFolderGen) toast(t('toastScanFailed'), 'error');
  } finally {
    // No scan is running any more, whichever folder is now showing.
    scanning = false;
    scanCancelRequested = false;
    scanButtonIdle();
  }
}

function setupFolderReport(): void {
  const desktop = window.spectregramDesktop;
  if (!desktop) return;
  const btn = $('scan-btn');
  btn?.addEventListener('click', () => {
    if (scanning) {
      scanCancelRequested = true;
      btn.textContent = `${t('stopScan')}…`;
      return;
    }
    void startScan();
  });
  $('report-close')?.addEventListener('click', closeReportModal);
  $('report-reveal-btn')?.addEventListener('click', () => void rollAndReveal());
  $('report-save')?.addEventListener('click', async () => {
    if (!reportMarkdown) return;
    try {
      const saved = await desktop.saveReport(reportMarkdown, REPORT_FILE_NAME);
      toast(saved ? t('toastSaved', { name: REPORT_FILE_NAME }) : t('toastSaveCancelled'));
    } catch (e) {
      console.error('report save failed:', e);
      toast(t('toastReportSaveFailed'), 'error');
    }
  });
  // While the dialog is open it owns the keyboard: Esc closes it, and other
  // shortcuts (u/l dB keys, Esc zoom reset) don't reach the view behind it.
  // Capture phase + stopImmediatePropagation; button activation still works.
  window.addEventListener(
    'keydown',
    (e) => {
      if (!reportModalOpen() || e.key === 'Tab') return;
      e.stopImmediatePropagation();
      if (e.key === 'Escape') closeReportModal();
    },
    { capture: true },
  );
}

// --- Spectral message: hide text in the track's sound, save a new WAV --------
// Spec: .kiro/specs/spectral-message/. Text → mask is src/message/raster.ts;
// the tones and the WAV are made in src/message/embed-worker.ts.

let messageBusy = false;

/** The button works once a track's spectrogram is on screen. */
function updateMessageButton(): void {
  const btn = el<HTMLButtonElement>('message-btn');
  if (btn) btn.disabled = !fullGrid;
}

function messageModalOpen(): boolean {
  const modal = $('message-modal');
  return !!modal && !modal.hidden;
}

function updateMessageCount(): void {
  const input = el<HTMLInputElement>('message-input');
  const count = $('message-count');
  if (!input || !count) return;
  // Count what the user sees (one emoji = one character), and hold the box
  // to the limit — the HTML maxlength counts code units, so it's only a cap.
  if (countChars(input.value) > MAX_MESSAGE_CHARS) input.value = truncateChars(input.value, MAX_MESSAGE_CHARS);
  count.textContent = `${countChars(input.value)} / ${MAX_MESSAGE_CHARS}`;
}

function rollDice(): void {
  const input = el<HTMLInputElement>('message-input');
  const dice = $('message-dice');
  if (!input) return;
  input.value = randomPhrase(input.value);
  updateMessageCount();
  if (dice) {
    dice.classList.remove('rolled');
    void dice.offsetWidth; // restart the spin animation
    dice.classList.add('rolled');
  }
  input.focus();
}

function openMessageModal(): void {
  if (!fullGrid) return;
  if (!audioBuffer) {
    toast(t('toastAudioLoading'));
    return;
  }
  const modal = $('message-modal');
  const input = el<HTMLInputElement>('message-input');
  if (!modal || !input) return;
  if (!input.value.trim()) input.value = randomPhrase();
  updateMessageCount();
  modal.hidden = false;
  input.focus();
  input.select();
}

function closeMessageModal(): void {
  if (messageBusy) return; // let a generate finish
  const modal = $('message-modal');
  if (modal) modal.hidden = true;
  el<HTMLButtonElement>('message-btn')?.focus();
}

/** Add the message to copies of the decoded channels and encode a WAV, in a worker. */
function embedInWorker(buffer: AudioBuffer, mask: TextMask): Promise<ArrayBuffer> {
  // Locked Vite module-worker syntax (build-conventions.md).
  const worker = new Worker(new URL('./message/embed-worker.ts', import.meta.url), { type: 'module' });
  const channels: Float32Array[] = [];
  for (let c = 0; c < buffer.numberOfChannels; c++) channels.push(buffer.getChannelData(c).slice());
  return new Promise<ArrayBuffer>((resolve, reject) => {
    worker.onmessage = (ev: MessageEvent) => {
      const msg = ev.data as EmbedMessage;
      worker.terminate();
      if (msg.type === 'embed-result') resolve(msg.wav);
      else reject(new Error(msg.message));
    };
    worker.onerror = (e) => {
      worker.terminate();
      reject(new Error(e.message || 'The embed worker failed.'));
    };
    const req: EmbedRequest = { type: 'embed', channels, sampleRate: buffer.sampleRate, mask };
    worker.postMessage(req, [...channels.map((ch) => ch.buffer), mask.data.buffer]);
  });
}

/** Desktop: native save dialog. Web: browser download. True when saved. */
async function saveWavBytes(wav: ArrayBuffer, name: string): Promise<boolean> {
  const desktop = window.spectregramDesktop;
  if (desktop) return desktop.saveWav(wav, name);
  const url = URL.createObjectURL(new Blob([wav], { type: 'audio/wav' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return true;
}

async function generateMessage(): Promise<void> {
  if (messageBusy) return;
  const input = el<HTMLInputElement>('message-input');
  const gen = el<HTMLButtonElement>('message-generate');
  if (!input || !gen) return;
  const text = truncateChars(input.value.trim(), MAX_MESSAGE_CHARS);
  if (!text) {
    toast(t('toastTypeMessage'), 'error');
    return;
  }
  const buffer = audioBuffer;
  if (!buffer) {
    toast(t('toastAudioLoading'));
    return;
  }
  let mask: TextMask;
  try {
    mask = rasterizeText(text);
  } catch (e) {
    console.error('rasterize failed:', e);
    toast(t('toastCouldNotDraw'), 'error');
    return;
  }
  if (mask.cols === 0) {
    toast(t('toastNothingDraw'), 'error');
    return;
  }
  // Fixed-band fit check; the worker re-checks after it pulls the band under
  // the track's own cutoff (R3h), where the band can only get shorter.
  if (!layoutMessage(mask, buffer.length, buffer.sampleRate)) {
    toast('That message doesn’t fit this track — try fewer characters or a longer track.', 'error');
    return;
  }
  const name = `${currentBaseName}-haunted.wav`;
  messageBusy = true;
  gen.disabled = true;
  gen.textContent = 'Haunting…';
  let wav: ArrayBuffer | null = null;
  try {
    wav = await embedInWorker(buffer, mask);
    if (!(await saveWavBytes(wav, name))) {
      toast(t('toastSaveCancelled'));
      wav = null;
    }
  } catch (e) {
    console.error('haunt failed:', e);
    toast(`Could not haunt this track: ${e instanceof Error ? e.message : String(e)}`, 'error');
    wav = null;
  } finally {
    messageBusy = false;
    gen.disabled = false;
    gen.textContent = 'Generate & save';
  }
  if (!wav) return;
  closeMessageModal();
  toast(`Saved ${name} — look for your message!`);
  // Open the result through the normal path, so the spectrogram shows it.
  await handleFile(new File([wav], name, { type: 'audio/wav' }));
}

function setupMessage(): void {
  $('message-btn')?.addEventListener('click', openMessageModal);
  $('message-dice')?.addEventListener('click', rollDice);
  $('message-cancel')?.addEventListener('click', closeMessageModal);
  $('message-input')?.addEventListener('input', updateMessageCount);
  $('message-form')?.addEventListener('submit', (e) => {
    e.preventDefault();
    void generateMessage();
  });
  // While open, the dialog owns the keyboard (like the report modal): Esc
  // closes it, and the view's shortcuts (u/l dB, Esc zoom reset) don't fire.
  // Typing and Enter-to-submit still work — only propagation is stopped.
  window.addEventListener(
    'keydown',
    (e) => {
      if (!messageModalOpen() || e.key === 'Tab') return;
      e.stopImmediatePropagation();
      if (e.key === 'Escape') closeMessageModal();
    },
    { capture: true },
  );
  updateMessageButton();
}

// Desktop only: files opened with / passed to the app arrive as paths. Read
// the bytes through the bridge and hand them to the exact same handleFile
// path as a drop or pick (wrapped in a File), so analysis is identical.
function setupDesktopOpenFile(): void {
  const desktop = window.spectregramDesktop;
  if (!desktop) return;
  desktop.onOpenFile((filePath) => {
    void (async () => {
      try {
        const buffer = await desktop.readFile(filePath);
        const name = filePath.split(/[\\/]/).pop() ?? 'audio';
        await handleFile(new File([buffer], name));
      } catch (e) {
        console.error('open-file failed:', e);
        toast('Could not open that file.', 'error');
      }
    })();
  });
}

// --- Cursor crosshair + live readout over the spectrogram --------------------

function setupCrosshair(): void {
  const wrap = el<HTMLElement>('canvas-wrap');
  const v = el<HTMLDivElement>('crosshair-v');
  const h = el<HTMLDivElement>('crosshair-h');
  const label = el<HTMLDivElement>('cursor-label');
  if (!wrap || !v || !h || !label) return;

  wrap.addEventListener('mousemove', (e) => {
    const rect = wrap.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    const px = Math.max(0, Math.min(1, x / rect.width));
    const py = Math.max(0, Math.min(1, y / rect.height));

    const nyq = sampleRate / 2;
    const r = viewRange();
    const span = r.end - r.start;
    const time = r.start + px * span;
    const freq = nyq * (1 - py);

    // Finer readout as the view narrows (≈1 ms per pixel at the minimum zoom).
    const tStr = fmtTime(time, span <= 2 ? 3 : span <= 20 ? 2 : 1);
    const fStr = freq >= 1000 ? `${(freq / 1000).toFixed(freq >= 10000 ? 0 : 1)} kHz` : `${Math.round(freq)} Hz`;

    v.style.display = 'block';
    h.style.display = 'block';
    v.style.left = `${x}px`;
    h.style.top = `${y}px`;
    label.textContent = `${tStr} · ${fStr}`;
    label.style.display = 'block';
    label.style.left = `${Math.min(x + 10, rect.width - 140)}px`;
    label.style.top = `${Math.max(y - 26, 4)}px`;
  });
  wrap.addEventListener('mouseleave', () => {
    v.style.display = 'none';
    h.style.display = 'none';
    label.style.display = 'none';
  });
}

// --- Zoom: drag across the spectrogram to view a time segment ----------------
//
// The zoomed view is re-analyzed in the worker (computeStftSegment) at about
// one column per canvas pixel, so it shows real detail rather than a
// stretched overview. Frequency stays full-range; only time zooms.

/**
 * Minimum zoom span, in STFT windows. Detail shorter than one window
 * (2048 samples ≈ 46 ms at 44.1 kHz) cannot be resolved, so zooming further
 * only widens the smear. At 20 windows each one spans ≤ 5% of the view:
 * ≈ 0.93 s at 44.1 kHz, ≈ 0.85 s at 48 kHz. TUNABLE.
 */
const MIN_ZOOM_WINDOWS = 20;
/** Columns computed for a zoomed view — matches render.ts's canvas width. */
const ZOOM_COLUMNS = 1024;
/** A drag narrower than this many pixels is treated as a click, not a zoom. */
const DRAG_MIN_PX = 4;
/**
 * Ctrl + wheel zoom steepness: span scales by e^(deltaY × rate), so one
 * 100-unit wheel notch changes the span by ×1.42 either way. TUNABLE.
 */
const ZOOM_WHEEL_RATE = 0.0035;

interface TimeView {
  start: number;
  end: number;
}

/** The full-track grid, kept so "Reset zoom" can redraw without recomputing. */
let fullGrid: DbGrid | null = null;
/** Visible time range in seconds; null = the whole track. */
let view: TimeView | null = null;
let zoomReqId = 0;
let zoomBusy = false;
let zoomQueued = false;

/** Duration of the file on screen — from its facts, so it is known even
 *  while a cached file's audio is still re-decoding in the background. */
function trackDuration(): number {
  return currentDurationSec;
}

function viewRange(): TimeView {
  return view ?? { start: 0, end: trackDuration() };
}

function minZoomSec(): number {
  return sampleRate > 0 ? (MIN_ZOOM_WINDOWS * DEFAULT_STFT.fftSize) / sampleRate : 1;
}

function spectrogramCtx(): CanvasRenderingContext2D | null {
  const canvas = el<HTMLCanvasElement>('canvas');
  return canvas ? canvas.getContext('2d') : null;
}

/** Forget any zoom (a new file is loading). */
function resetZoomState(): void {
  fullGrid = null;
  updateMessageButton();
  view = null;
  zoomReqId++;
  zoomBusy = false;
  zoomQueued = false;
  updateZoomChrome();
}

/** Show/hide the reset button and position the scroll indicator. */
function updateZoomChrome(): void {
  const btn = el<HTMLButtonElement>('zoom-reset');
  const thumb = $('zoom-thumb');
  const dur = trackDuration();
  if (btn) {
    btn.hidden = view === null;
    if (view) {
      btn.title = `Reset zoom (showing ${fmtTime(view.start, 2)} – ${fmtTime(view.end, 2)}) · Esc`;
    }
  }
  if (thumb) {
    thumb.hidden = view === null || !(dur > 0);
    if (view && dur > 0) {
      thumb.style.left = `${(view.start / dur) * 100}%`;
      thumb.style.width = `${((view.end - view.start) / dur) * 100}%`;
    }
  }
}

/** Switch the visible range: rulers and chrome update now, pixels when the worker answers. */
function applyView(next: TimeView | null): void {
  view = next;
  const r = viewRange();
  setTimeRuler(r.start, r.end, view === null);
  updateZoomChrome();
  showCue(); // keep a stopped, cued playhead at its time (ruler seek, R4)
  if (view) {
    requestZoomGrid();
  } else {
    zoomReqId++; // drop any in-flight zoom result
    zoomQueued = false;
    const ctx = spectrogramCtx();
    if (ctx && fullGrid) renderSpectrogram(ctx, fullGrid);
  }
}

/**
 * Ask the worker for the current view's grid. At most one request is in
 * flight; scrolling while one is busy just marks the view dirty, and the
 * latest view is requested when the current one lands.
 */
function requestZoomGrid(): void {
  if (!view || !worker || !(sampleRate > 0)) return;
  if (zoomBusy) {
    zoomQueued = true;
    return;
  }
  zoomBusy = true;
  const req: ZoomRequest = {
    type: 'zoom',
    id: ++zoomReqId,
    startSample: view.start * sampleRate,
    endSample: view.end * sampleRate,
    columns: ZOOM_COLUMNS,
  };
  worker.postMessage(req);
}

function onZoomResult(id: number, grid: DbGrid | null): void {
  zoomBusy = false;
  // Paint even if a newer view is queued: during continuous scrolling this
  // keeps the picture moving instead of freezing until the wheel stops.
  if (grid && id === zoomReqId && view) {
    const ctx = spectrogramCtx();
    if (ctx) renderSpectrogram(ctx, grid);
  }
  if (zoomQueued) {
    zoomQueued = false;
    requestZoomGrid();
  }
}

/** Zoom to [t0, t1] seconds, widened to the minimum span if needed. */
function zoomTo(t0: number, t1: number): void {
  const dur = trackDuration();
  const min = minZoomSec();
  if (!fullGrid || !(dur > 0)) return;
  if (!audioBuffer) {
    // A cached file's audio is still re-decoding; the worker has no samples yet.
    toast(t('toastAudioLoading'));
    return;
  }
  if (dur <= min) {
    toast(`Track is shorter than the ${fmtTime(min, 2)} minimum zoom.`);
    return;
  }
  let a = Math.max(0, Math.min(t0, t1));
  let b = Math.min(dur, Math.max(t0, t1));
  // Already at the minimum span: a smaller selection can't zoom further, so
  // keep the view where it is (re-centering here would read as a jump).
  if (view && view.end - view.start <= min * 1.001 && b - a < view.end - view.start) {
    toast(`That's the minimum zoom (${fmtTime(min, 2)})`);
    return;
  }
  if (b - a < min) {
    const c = (a + b) / 2;
    a = c - min / 2;
    b = c + min / 2;
    if (a < 0) {
      b -= a;
      a = 0;
    }
    if (b > dur) {
      a -= b - dur;
      b = dur;
    }
    a = Math.max(0, a);
    toast(`Zoomed to the ${fmtTime(min, 2)} minimum`);
  }
  // A selection covering (almost) the whole track is just the full view.
  if (b - a >= dur * 0.999) {
    applyView(null);
    return;
  }
  applyView({ start: a, end: b });
}

/**
 * Zoom in/out by `factor` (> 1 zooms out), keeping the time at `frac`
 * (0–1 across the visible range, i.e. under the pointer) where it is.
 */
function zoomByAt(frac: number, factor: number): void {
  const dur = trackDuration();
  // No audio yet (a cached file still re-decoding) means the worker cannot
  // serve a segment, so stay put instead of asking and toasting an error.
  if (!fullGrid || !audioBuffer || !(dur > 0)) return;
  const r = viewRange();
  const span = r.end - r.start;
  const anchor = r.start + frac * span;
  const nextSpan = Math.min(dur, Math.max(minZoomSec(), span * factor));
  if (nextSpan === span) return; // already at the minimum zoom or the whole track
  if (nextSpan >= dur * 0.999) {
    applyView(null);
    return;
  }
  const start = Math.max(0, Math.min(dur - nextSpan, anchor - frac * nextSpan));
  applyView({ start, end: start + nextSpan });
}

/** Scroll the zoomed view by `dt` seconds, clamped to the track. */
function panBy(dt: number): void {
  if (!view) return;
  const dur = trackDuration();
  const span = view.end - view.start;
  const start = Math.max(0, Math.min(dur - span, view.start + dt));
  if (start === view.start) return;
  applyView({ start, end: start + span });
}

function setupZoom(): void {
  const wrap = el<HTMLElement>('canvas-wrap');
  const sel = el<HTMLDivElement>('zoom-select');
  const btn = el<HTMLButtonElement>('zoom-reset');
  if (!wrap || !sel || !btn) return;

  let dragX0 = -1;
  let dragId = -1;
  const xIn = (e: PointerEvent): number => {
    const rect = wrap.getBoundingClientRect();
    return Math.max(0, Math.min(rect.width, e.clientX - rect.left));
  };
  const endDrag = (): void => {
    if (dragId >= 0 && wrap.hasPointerCapture(dragId)) wrap.releasePointerCapture(dragId);
    dragX0 = -1;
    dragId = -1;
    sel.style.display = 'none';
  };

  wrap.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || !fullGrid) return;
    if ((e.target as HTMLElement).closest('#zoom-reset')) return;
    e.preventDefault();
    dragX0 = xIn(e);
    dragId = e.pointerId;
    wrap.setPointerCapture(e.pointerId);
    sel.style.left = `${dragX0}px`;
    sel.style.width = '0px';
    sel.style.display = 'block';
  });
  wrap.addEventListener('pointermove', (e) => {
    if (dragX0 < 0 || e.pointerId !== dragId) return;
    const x = xIn(e);
    sel.style.left = `${Math.min(dragX0, x)}px`;
    sel.style.width = `${Math.abs(x - dragX0)}px`;
  });
  wrap.addEventListener('pointerup', (e) => {
    if (dragX0 < 0 || e.pointerId !== dragId) return;
    const x0 = dragX0;
    const x1 = xIn(e);
    const width = wrap.getBoundingClientRect().width;
    endDrag();
    if (Math.abs(x1 - x0) < DRAG_MIN_PX || !(width > 0)) return; // a click, not a drag
    const r = viewRange();
    const span = r.end - r.start;
    zoomTo(r.start + (x0 / width) * span, r.start + (x1 / width) * span);
  });
  wrap.addEventListener('pointercancel', endDrag);

  // While Ctrl/⌘ is held the wheel zooms, so the graph shows a magnifier.
  // The class lives on the wrap (not the body) so only the graph is affected.
  const setZoomCursor = (on: boolean): void => {
    wrap.classList.toggle('zoom-mod', on);
  };
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Control' || e.key === 'Meta') setZoomCursor(true);
  });
  window.addEventListener('keyup', (e) => {
    if (e.key === 'Control' || e.key === 'Meta') setZoomCursor(false);
  });
  // A release outside the window never reaches keyup — drop the cursor then.
  window.addEventListener('blur', () => setZoomCursor(false));

  // Mouse wheel / trackpad scrolls the zoomed view horizontally; Ctrl/⌘ +
  // wheel zooms in and out around the pointer, like a map. Both gestures
  // suppress the browser's own page zoom.
  wrap.addEventListener(
    'wheel',
    (e) => {
      const rect = wrap.getBoundingClientRect();
      const width = rect.width;
      if (!(width > 0)) return;
      const raw = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
      const px = e.deltaMode === 1 ? raw * 16 : e.deltaMode === 2 ? raw * width : raw;
      if (e.ctrlKey || e.metaKey) {
        // Suppress the page zoom even with no file loaded, so the graph never
        // scales the whole UI instead of the view.
        e.preventDefault();
        if (!fullGrid) return; // nothing to zoom into yet
        // Exponential so wheel notches and pinch gestures both feel even.
        const step = Math.max(-300, Math.min(300, px));
        const frac = Math.max(0, Math.min(1, (e.clientX - rect.left) / width));
        zoomByAt(frac, Math.exp(step * ZOOM_WHEEL_RATE));
        return;
      }
      if (!view) return;
      e.preventDefault();
      panBy((px / width) * (view.end - view.start));
    },
    { passive: false },
  );

  btn.addEventListener('click', () => applyView(null));
  window.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (dragX0 >= 0) endDrag();
    else if (view) applyView(null);
  });
}

// --- Playhead (optional, guardrailed) ---------------------------------------

function playbackCtor(): typeof AudioContext | null {
  const w = window as unknown as { AudioContext?: typeof AudioContext; webkitAudioContext?: typeof AudioContext };
  return w.AudioContext || w.webkitAudioContext || null;
}

function startPlayback(): void {
  if (!audioBuffer) {
    if (fullGrid) toast('Audio is still loading — try again in a moment.');
    return;
  }
  // A paused track resumes where it was; otherwise Play starts at the cue.
  const resume = pausedAt;
  stopPlayback();
  const Ctor = playbackCtor();
  if (!Ctor) return;
  if (!playCtx) playCtx = new Ctor();
  if (playCtx.state === 'suspended') void playCtx.resume();

  playSource = playCtx.createBufferSource();
  playSource.buffer = audioBuffer;
  playSource.connect(playCtx.destination);
  // Start from the paused position or the cue (ruler seek, R3); a position
  // right at the end restarts from the top.
  const from = resume >= 0 ? resume : cueSec;
  const offset = from < audioBuffer.duration - 0.05 ? Math.max(0, from) : 0;
  const src = playSource;
  playSource.onended = () => {
    // Only a source that played to the end resets the cue — not one that
    // was stopped to jump elsewhere.
    if (playSource === src) stopPlayback('end');
  };
  // `elapsed` (now − start) is then the position in the track.
  playStartCtxTime = playCtx.currentTime - offset;
  playSource.start(0, offset);
  isPlaying = true;
  updatePlayButton();
  rafLoop();
}

/** Tear down the playing source and its animation loop, leaving state alone. */
function endPlaybackSource(): void {
  if (playSource) {
    try {
      playSource.stop();
    } catch {
      /* already stopped */
    }
    playSource.disconnect();
    playSource = null;
  }
  if (rafId) {
    cancelAnimationFrame(rafId);
    rafId = 0;
  }
}

/**
 * Stop playback. `'end'` (the track finished) resets the cue to 0:00 and
 * hides the playhead; a user stop puts the playhead back at the cue
 * (hidden at 0:00) — ruler seek, R3.
 */
function stopPlayback(reason: 'user' | 'end' = 'user'): void {
  endPlaybackSource();
  isPlaying = false;
  pausedAt = -1;
  updatePlayButton();
  if (reason === 'end') cueSec = 0;
  showCue();
}

/** Jump to 0:00: stop, clear the cue and forget the pause point. */
function backToStart(): void {
  if (!fullGrid) return;
  cueSec = 0;
  stopPlayback();
}

/** Pause where we are: the sound stops, the playhead and resume point stay. */
function pausePlayback(): void {
  if (!isPlaying || !playCtx) return;
  const pos = Math.max(0, playCtx.currentTime - playStartCtxTime);
  pausedAt = audioBuffer ? Math.min(pos, audioBuffer.duration) : pos;
  endPlaybackSource();
  isPlaying = false;
  updatePlayButton();
  movePlayhead(pausedAt, pausedAt > 0);
}

/**
 * Show the playhead where a stopped track sits: a paused track keeps its own
 * position, a stopped one returns to the cue (hidden at 0:00).
 */
function showCue(): void {
  if (isPlaying) return;
  const pos = pausedAt >= 0 ? pausedAt : cueSec;
  movePlayhead(pos, pos > 0);
  // The cue is what decides whether Back to start has anywhere to go.
  updatePlayButton();
}

function rafLoop(): void {
  if (!isPlaying || !playCtx || !audioBuffer) return;
  const elapsed = playCtx.currentTime - playStartCtxTime;
  if (elapsed >= audioBuffer.duration) {
    stopPlayback('end');
    return;
  }
  movePlayhead(elapsed, true);
  rafId = requestAnimationFrame(rafLoop);
}

/** Place the playhead at `timeSec`; hidden when outside the visible range. */
function movePlayhead(timeSec: number, visible: boolean): void {
  const ph = $('playhead');
  const wrap = $('canvas-wrap');
  if (!ph || !wrap) return;
  const r = viewRange();
  const span = r.end - r.start;
  const inView = span > 0 && timeSec >= r.start && timeSec <= r.end;
  ph.style.display = visible && inView ? 'block' : 'none';
  if (inView) ph.style.left = `${(((timeSec - r.start) / span) * wrap.clientWidth).toFixed(1)}px`;
}

/**
 * Play/pause toggle: icon, tooltip and label follow the playback state. Stop
 * is live only while a track is playing or paused (there is something to
 * stop); Back to start is live unless we are already idle at 0:00.
 */
function updatePlayButton(): void {
  const busy = isPlaying || pausedAt >= 0;
  const stop = el<HTMLButtonElement>('stop-btn');
  const start = el<HTMLButtonElement>('start-btn');
  if (stop) stop.disabled = !busy;
  if (start) start.disabled = !fullGrid || (!busy && cueSec <= 0);
  const btn = $('play-btn');
  if (!btn) return;
  const label = isPlaying ? t('pause') : t('play');
  btn.classList.toggle('playing', isPlaying);
  btn.title = label;
  btn.setAttribute('aria-label', label);
}

// --- Ruler seek: hover the time ruler to preview, click to cue ----------------
// Spec: .kiro/specs/ruler-seek/. The bottom ruler and the spectrogram share
// their left/right edges, so a fraction across one is the same across the
// other; times come from viewRange(), so this works while zoomed.

function setupRulerSeek(): void {
  const ruler = $('ruler-bottom');
  const wrap = $('canvas-wrap');
  const box = $('spectrogram-box');
  const line = $('seek-hover');
  const tip = $('seek-tooltip');
  if (!ruler || !wrap || !box || !line || !tip) return;

  const ready = (): boolean => !!fullGrid && trackDuration() > 0;
  const pointAt = (clientX: number): { frac: number; time: number; span: number } => {
    const r = ruler.getBoundingClientRect();
    const frac = r.width > 0 ? Math.max(0, Math.min(1, (clientX - r.left) / r.width)) : 0;
    const v = viewRange();
    const span = v.end - v.start;
    return { frac, time: v.start + frac * span, span };
  };
  const hide = (): void => {
    line.hidden = true;
    tip.hidden = true;
  };

  ruler.addEventListener('pointermove', (e) => {
    ruler.classList.toggle('seekable', ready());
    if (!ready()) {
      hide();
      return;
    }
    const { frac, time, span } = pointAt(e.clientX);
    line.style.left = `${(frac * wrap.clientWidth).toFixed(1)}px`;
    line.hidden = false;
    // Same precision rule as the crosshair readout.
    tip.textContent = fmtTime(time, span <= 2 ? 3 : span <= 20 ? 2 : 1);
    tip.hidden = false;
    // Beside the cursor, just above the ruler, kept inside the box.
    const b = box.getBoundingClientRect();
    const rr = ruler.getBoundingClientRect();
    let left = e.clientX - b.left + 10;
    if (left + tip.offsetWidth > b.width - 2) left = e.clientX - b.left - tip.offsetWidth - 10;
    tip.style.left = `${Math.max(2, left)}px`;
    tip.style.top = `${rr.top - b.top - tip.offsetHeight - 3}px`;
  });
  ruler.addEventListener('pointerleave', hide);

  // Click: cue playback there (R2); while playing, jump there now (R3).
  ruler.addEventListener('click', (e) => {
    if (!ready()) return;
    cueSec = Math.max(0, Math.min(pointAt(e.clientX).time, trackDuration()));
    pausedAt = -1; // a new cue wins over a paused position
    if (isPlaying) startPlayback();
    else showCue();
  });
}

/** Is a dialog (or the idle screensaver) covering the view right now? */
function overlayOpen(): boolean {
  const sav = $('screensaver');
  return Boolean(document.querySelector('.report-modal:not([hidden])')) || Boolean(sav && !sav.hidden);
}

/**
 * Space plays and pauses, like the play button. Skipped while typing, while a
 * dialog or the screensaver is up, and while a button has focus — a focused
 * button already activates on space, so toggling here too would undo it.
 */
function setupPlayShortcut(): void {
  window.addEventListener('keydown', (e) => {
    if (e.key !== ' ' && e.key !== 'Spacebar') return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const t = e.target as HTMLElement | null;
    if (
      t &&
      (t.tagName === 'INPUT' ||
        t.tagName === 'TEXTAREA' ||
        t.tagName === 'SELECT' ||
        t.tagName === 'BUTTON' ||
        t.isContentEditable)
    )
      return;
    if (overlayOpen()) return;
    e.preventDefault(); // a page scroll under the graph would be surprising
    if (isPlaying) pausePlayback();
    else startPlayback();
  });
}

function setupPlay(): void {
  $('play-btn')?.addEventListener('click', () => {
    if (isPlaying) pausePlayback();
    else startPlayback();
  });
  // Stop rewinds to the cue; Back to start goes all the way to 0:00.
  $('stop-btn')?.addEventListener('click', () => stopPlayback());
  $('start-btn')?.addEventListener('click', () => backToStart());
  // Back/Skip move through the folder listing; both start disabled (no folder).
  $('prev-btn')?.addEventListener('click', () => stepFolder(-1));
  $('next-btn')?.addEventListener('click', () => stepFolder(1));
  setupPlayShortcut();
  updatePlayButton();
  updateTransportButtons();
}

// --- Screensaver --------------------------------------------------------------

// Idle screensaver: after this long with no user input, the ghost takes
// over the whole window (screensaver.mp4, reframed to the window's aspect)
// until the next input arrives.
const IDLE_MS = 60_000;

// After a manual "Show Screensaver", ignore input this long so the mouse
// movement from closing the menu doesn't dismiss it instantly.
const MANUAL_SHOW_GRACE_MS = 800;

interface ScreensaverControls {
  /** Turn the idle timer on/off (Options > Disable Screensaver). */
  setEnabled(enabled: boolean): void;
  /** Show it right now, even when the idle timer is disabled. */
  showNow(): void;
}

function setupScreensaver(): ScreensaverControls | null {
  const overlay = $('screensaver');
  const video = el<HTMLVideoElement>('screensaver-video');
  if (!overlay || !video) return null;
  let timer = 0;
  let enabled = true;
  let ignoreUntil = 0;
  const show = (): void => {
    overlay.hidden = false;
    void video.play().catch(() => undefined);
  };
  const hide = (): void => {
    if (overlay.hidden) return;
    overlay.hidden = true;
    video.pause();
  };
  const arm = (): void => {
    window.clearTimeout(timer);
    if (enabled) timer = window.setTimeout(show, IDLE_MS);
  };
  const onActivity = (): void => {
    if (performance.now() < ignoreUntil) return;
    hide();
    arm();
  };
  for (const evt of ['mousemove', 'mousedown', 'keydown', 'wheel', 'touchstart', 'drop']) {
    window.addEventListener(evt, onActivity, { passive: true });
  }
  arm();
  return {
    setEnabled(next) {
      enabled = next;
      if (!enabled) hide();
      arm();
    },
    showNow() {
      ignoreUntil = performance.now() + MANUAL_SHOW_GRACE_MS;
      window.clearTimeout(timer);
      show();
    },
  };
}

/** Desktop Options menu: screensaver toggle + development helpers. */
function setupMenuActions(screensaver: ScreensaverControls | null): void {
  const desktop = window.spectregramDesktop;
  if (!desktop) return;
  desktop.onMenuAction((action, value) => {
    if (action === 'screensaver-enabled') {
      screensaver?.setEnabled(value === true);
      toast(value === true ? t('toastScreensaverOn') : t('toastScreensaverOff'));
    } else if (action === 'advanced-export') {
      advancedExport = value !== false;
      toast(advancedExport ? t('toastAdvancedOn') : t('toastAdvancedOff'));
    } else if (action === 'show-screensaver') {
      screensaver?.showNow();
    } else if (action === 'toast') {
      const v = value as { message?: unknown; kind?: unknown } | undefined;
      if (typeof v?.message === 'string') toast(v.message, v.kind === 'error' ? 'error' : 'info');
    } else if (action === 'start-over') {
      startOver();
    }
  });
}

/**
 * Help › Language: apply a pick from the themed card. English is the default
 * and the choice is session state (like the palette), so nothing is written to
 * disk. `lang` follows it for screen readers, hyphenation and font fallback.
 */
function applyInterfaceLanguage(code: string): void {
  setLanguage(code as Lang);
  // The native menu bar lives in the shell, not the DOM, so tell it too.
  window.spectregramDesktop?.setLanguage(code);
  // The start-screen caption is built by JS, so translateDom can't update it.
  refreshEmptyStateText();
  // Static markup is re-translated by setLanguage; re-render the labels this
  // module builds itself, then the verdict (which is generated, not markup).
  updatePaletteButton();
  updateViewButton();
  updatePlayButton();
  scanButtonIdle();
  setFacts(lastFacts);
  updateExportPanel();
  renderVerdict();
}

/** Desktop Help › Language: the shell sends `sg:language`; the card is in the
 *  DOM, so the picker wears the app's styling instead of a native message box. */
function setupLanguageCard(): void {
  const modal = $('language-modal');
  if (!modal) return;
  const isOpen = (): boolean => !modal.hidden;
  window.spectregramDesktop?.onShowLanguage(() => {
    modal.hidden = false;
    modal.querySelector<HTMLInputElement>("input[name='language']:checked")?.focus();
  });
  const close = (): void => {
    modal.hidden = true;
  };
  el<HTMLButtonElement>('language-close')?.addEventListener('click', close);
  // Clicking the dimmed backdrop closes it; clicks inside the card don't.
  modal.addEventListener('click', (e) => {
    if (e.target === modal) close();
  });
  for (const input of modal.querySelectorAll<HTMLInputElement>("input[name='language']")) {
    input.addEventListener('change', () => {
      if (!input.checked) return;
      applyInterfaceLanguage(input.value);
      toast(t('toastLanguage', { name: languageName(input.value as Lang) }));
    });
  }
  // While open the card owns Esc, so it doesn't also reset the zoom.
  window.addEventListener(
    'keydown',
    (e) => {
      if (!isOpen() || e.key !== 'Escape') return;
      e.stopImmediatePropagation();
      close();
    },
    { capture: true },
  );
}

/** Desktop Help › How to Use SpectreGram: the shell sends `sg:guide`. */
function setupGuide(): void {
  const modal = $('guide-modal');
  const closeBtn = el<HTMLButtonElement>('guide-close');
  if (!modal || !closeBtn) return;
  const body = modal.querySelector<HTMLElement>('.guide-body');
  const isOpen = (): boolean => !modal.hidden;
  window.spectregramDesktop?.onShowGuide(() => {
    modal.hidden = false;
    if (body) body.scrollTop = 0;
    closeBtn.focus();
  });
  const close = (): void => {
    modal.hidden = true;
  };
  closeBtn.addEventListener('click', close);
  // Clicking the dimmed backdrop closes it; clicks inside the card don't.
  modal.addEventListener('click', (e) => {
    if (e.target === modal) close();
  });
  // While open the card owns Esc, so it doesn't also reset the zoom.
  window.addEventListener(
    'keydown',
    (e) => {
      if (!isOpen() || e.key !== 'Escape') return;
      e.stopImmediatePropagation();
      close();
    },
    { capture: true },
  );
}

/** Desktop Help › About: the shell sends `sg:about`; the card is in the DOM. */
function setupAbout(): void {
  const modal = $('about-modal');
  const closeBtn = el<HTMLButtonElement>('about-close');
  if (!modal || !closeBtn) return;
  const isOpen = (): boolean => !modal.hidden;
  // Only the desktop shell can open it (Help > About); the card's own
  // interactions work either way, so the web build stays harmless.
  window.spectregramDesktop?.onShowAbout(() => {
    modal.hidden = false;
    closeBtn.focus();
  });
  const close = (): void => {
    modal.hidden = true;
  };
  closeBtn.addEventListener('click', close);
  // Clicking the dimmed backdrop closes it; clicks inside the card don't.
  modal.addEventListener('click', (e) => {
    if (e.target === modal) close();
  });
  // While open the card owns Esc, so it doesn't also reset the zoom.
  window.addEventListener(
    'keydown',
    (e) => {
      if (!isOpen() || e.key !== 'Escape') return;
      e.stopImmediatePropagation();
      close();
    },
    { capture: true },
  );
}

// --- Init -------------------------------------------------------------------

function init(): void {
  setupEmptyState();
  setupIntake();
  setupPaletteToggle();
  setupPhaseToggle();
  setupPng();
  setupExportPanel();
  setupMenuExport();
  setupFolderPanel();
  setupFolderReport();
  setupMessage();
  setupPlay();
  setupRulerSeek();
  setupDesktopOpenFile();
  setupCrosshair();
  setupZoom();
  setupWindowDrop();
  setupDbRangeKeys();
  setupMenuActions(setupScreensaver());
  setupAbout();
  setupGuide();
  setupLanguageCard();
  updateLegend();
  window.addEventListener('beforeunload', () => {
    teardownWorker();
    stopPlayback();
  });
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init);
} else {
  init();
}
