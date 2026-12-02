import { execFile } from 'node:child_process';
import { cpus } from 'node:os';
import type { Image, SKRSContext2D } from '@napi-rs/canvas';
import { Widget } from '../widget.ts';
import { colors, FONT, keyFace, roundedFill, sparkline, text } from '../draw.ts';
import type { FanControl } from '../fans.ts';
import { drawHoldBar, drawHoldHint, Hold } from '../hold.ts';
import type { Engine } from '../engine.ts';
import type { PushHub } from '../push.ts';
import type { StatsSource, SystemStats } from '../system.ts';

/** HH:MM:SS, redrawn on each second boundary. */
export class Clock extends Widget {
  #timer: NodeJS.Timeout | undefined;

  mount(): void {
    const tick = () => {
      this.invalidate();
      this.#timer = setTimeout(tick, 1000 - (Date.now() % 1000));
    };
    tick();
  }

  unmount(): void {
    clearTimeout(this.#timer);
  }

  render(ctx: SKRSContext2D, s: number): void {
    roundedFill(ctx, s, colors.bg);
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    text(ctx, `${pad(now.getHours())}:${pad(now.getMinutes())}`, s / 2, s * 0.4, { size: 30, maxWidth: s - 8 });
    text(ctx, pad(now.getSeconds()), s / 2, s * 0.72, { size: 22, maxWidth: s - 8, color: colors.accent });
  }
}

function cpuTimes(): { idle: number; total: number } {
  let idle = 0;
  let total = 0;
  for (const { times } of cpus()) {
    idle += times.idle;
    total += times.user + times.nice + times.sys + times.idle + times.irq;
  }
  return { idle, total };
}

/**
 * A value pushed in from outside over UDP (see push.ts). Numeric values also
 * get a history graph.
 */
export class PushValue extends Widget {
  #hub: PushHub;
  #id: string;
  #label: string;
  #value = '—';
  #history: number[] = [];
  #unsubscribe: (() => void) | undefined;

  constructor(hub: PushHub, id: string, label = id) {
    super();
    this.#hub = hub;
    this.#id = id;
    this.#label = label;
  }

  mount(): void {
    this.#unsubscribe = this.#hub.subscribe(this.#id, (value) => {
      this.#value = value;
      const n = Number(value);
      if (value !== '' && Number.isFinite(n)) {
        this.#history.push(n);
        if (this.#history.length > 48) this.#history.shift();
      }
      this.invalidate();
    });
  }

  unmount(): void {
    this.#unsubscribe?.();
  }

  render(ctx: SKRSContext2D, s: number): void {
    roundedFill(ctx, s, colors.bg);
    if (this.#history.length > 1) {
      const min = Math.min(...this.#history);
      const max = Math.max(...this.#history);
      sparkline(ctx, this.#history, { x: 0, y: s * 0.55, w: s, h: s * 0.45 }, { min, max: max === min ? min + 1 : max, color: colors.active });
    }
    text(ctx, this.#label, s / 2, s * 0.15, { size: 14, maxWidth: s - 8, color: colors.dim });
    text(ctx, this.#value, s / 2, s * 0.42, { size: 26, maxWidth: s - 8 });
  }
}

/** Live deck throughput, handy when tuning how much realtime data to show. */
export class EngineStatsWidget extends Widget {
  #engine: Engine;
  #unsubscribe: (() => void) | undefined;

  constructor(engine: Engine) {
    super();
    this.#engine = engine;
  }

  mount(): void {
    this.#unsubscribe = this.#engine.onStats(() => this.invalidate());
  }

  unmount(): void {
    this.#unsubscribe?.();
  }

  render(ctx: SKRSContext2D, s: number): void {
    roundedFill(ctx, s, colors.bg);
    const { fps, keysPerSec, frameMs } = this.#engine.stats;
    text(ctx, 'DECK', s / 2, s * 0.15, { size: 14, maxWidth: s - 8, color: colors.dim });
    text(ctx, `${fps} fps`, s / 2, s * 0.4, { size: 20, maxWidth: s - 8 });
    text(ctx, `${keysPerSec} keys/s`, s / 2, s * 0.62, { size: 13, maxWidth: s - 8, weight: 'normal', color: colors.dim });
    text(ctx, `${frameMs.toFixed(1)} ms`, s / 2, s * 0.8, { size: 13, maxWidth: s - 8, weight: 'normal', color: colors.dim });
  }
}

/**
 * An image spread across several keys side by side: each key draws its
 * `part` of `of` equal slices, left to right.
 */
export interface Backdrop {
  image: Promise<Image>;
  part: number;
  of: number;
}

abstract class SystemWidget<S extends StatsSource = StatsSource> extends Widget {
  protected stats: S;
  /** The machine's name, shown before the key's title, for a remote machine. */
  protected name: string | undefined;
  #unsubscribe: (() => void) | undefined;
  #backdrop: Backdrop | undefined;
  #image: Image | undefined;

  constructor(stats: S, name?: string, backdrop?: Backdrop) {
    super();
    this.stats = stats;
    this.name = name;
    this.#backdrop = backdrop;
    backdrop?.image.then(
      (image) => {
        this.#image = image;
        this.invalidate();
      },
      (err) => console.error('key background:', (err as Error).message),
    );
  }

  /** The key's face: its slice of the backdrop when there is one, else the usual translucent black. */
  protected face(ctx: SKRSContext2D, s: number): void {
    const image = this.#image;
    const backdrop = this.#backdrop;
    if (!image || !backdrop) return roundedFill(ctx, s, colors.bg);
    const w = image.width / backdrop.of;
    ctx.save();
    ctx.beginPath();
    ctx.roundRect(4, 4, s - 8, s - 8, 12);
    ctx.clip();
    ctx.drawImage(image, w * backdrop.part, 0, w, image.height, 4, 4, s - 8, s - 8);
    ctx.restore();
  }

  /**
   * The key's title. A remote machine's keys lead with its name: the one
   * given, else its computer name, else its host.
   */
  protected title(base: string): string {
    const remote = this.stats.remote;
    const name = this.name ?? (remote && (this.stats.machineName ?? remote.host));
    return name ? `${name} ${base}` : base;
  }

  /**
   * A remote machine that isn't answering (or can't be read) gets its own
   * face instead of readings: the key dimmed, no stale history lines, the
   * problem in large type, and how long ago it was last heard from. `offline`
   * is grey (the machine is just off); anything else (`no LHM`, `no ssh`,
   * `no macmon`) is amber, since it's something to fix on that machine.
   * Returns whether it drew it.
   */
  protected down(ctx: SKRSContext2D, s: number, base: string): boolean {
    const { remote, problem, latest, lastSeen } = this.stats;
    if (!remote || problem === undefined || latest) return false;
    this.face(ctx, s);
    roundedFill(ctx, s, 'rgba(0, 0, 0, 0.6)');
    const offline = problem === 'offline';
    const color = offline ? colors.dim : colors.pending;
    // A dashed outline, so it reads as "not there" at a glance.
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = 2;
    ctx.setLineDash([6, 5]);
    ctx.beginPath();
    ctx.roundRect(6, 6, s - 12, s - 12, 10);
    ctx.stroke();
    ctx.restore();
    text(ctx, this.title(base), s / 2, s * 0.16, { size: 11, maxWidth: s - 16, color: colors.dim });
    text(ctx, problem.toUpperCase(), s / 2, s * 0.47, { size: 17, maxWidth: s - 16, color: offline ? colors.text : colors.pending });
    if (lastSeen !== undefined) {
      text(ctx, `seen ${ago(Date.now() - lastSeen)}`, s / 2, s * 0.74, { size: 11, maxWidth: s - 16, weight: 'normal', color: colors.dim });
    }
    return true;
  }

  mount(): void {
    this.#unsubscribe = this.stats.subscribe(() => this.invalidate());
  }

  unmount(): void {
    this.#unsubscribe?.();
  }
}

/** A duration, roughly: "12s ago", "4m ago", "2h ago", "3d ago". */
function ago(ms: number): string {
  const sec = Math.max(0, Math.round(ms / 1000));
  if (sec < 60) return `${sec}s ago`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m ago`;
  if (sec < 86400) return `${Math.floor(sec / 3600)}h ago`;
  return `${Math.floor(sec / 86400)}d ago`;
}

/** One "LABEL  value" line of a two-reading key. */
function reading(ctx: SKRSContext2D, s: number, label: string, value: string, color: string, y: number, size = 20): void {
  ctx.textBaseline = 'middle';
  ctx.font = `normal 11px ${FONT}`;
  ctx.textAlign = 'left';
  ctx.fillStyle = colors.dim;
  ctx.fillText(label, 12, y);
  ctx.font = `bold ${size}px ${FONT}`;
  ctx.textAlign = 'right';
  ctx.fillStyle = color;
  ctx.fillText(value, s - 10, y);
}

/**
 * CPU and GPU temperature (°C) on one key, each with its own history line.
 * Each reading turns amber when warm (70°) and red when hot (90°). A Windows
 * machine's key opens its LibreHardwareMonitor web page when pressed.
 */
export class TempKey extends SystemWidget {
  /** A page to open when the key is pressed, e.g. the machine's LibreHardwareMonitor. */
  #opens: string | undefined;

  constructor(stats: StatsSource, name?: string, backdrop?: Backdrop, opens?: string) {
    super(stats, name, backdrop);
    this.#opens = opens;
  }

  onDown(): void {
    const url = this.#opens;
    if (url) execFile('open', [url], (err) => err && console.error(`open ${url}:`, err.message));
  }

  render(ctx: SKRSContext2D, s: number): void {
    if (this.down(ctx, s, 'TEMP')) return;
    this.face(ctx, s);
    const { cpuTemp, gpuTemp } = this.stats.history;
    const cpu = cpuTemp.at(-1);
    const gpu = gpuTemp.at(-1);
    const heat = (t: number | undefined, normal: string) =>
      t === undefined ? colors.dim : t >= 90 ? colors.error : t >= 70 ? colors.pending : normal;

    // History lines first, under the readings.
    const box = { x: 0, y: s * 0.7, w: s, h: s * 0.3 };
    sparkline(ctx, gpuTemp, box, { min: 30, max: 100, color: heat(gpu, colors.dim) });
    sparkline(ctx, cpuTemp, box, { min: 30, max: 100, color: heat(cpu, colors.accent) });

    text(ctx, this.title('TEMP'), s / 2, s * 0.13, { size: 11, maxWidth: s - 8, color: colors.dim });
    if (cpu === undefined && gpu === undefined) {
      text(ctx, this.stats.problem ?? '—', s / 2, s * 0.42, { size: 13, maxWidth: s - 8 });
      return;
    }
    const deg = (t: number | undefined) => (t === undefined ? '—' : `${Math.round(t)}°`);
    reading(ctx, s, 'CPU', deg(cpu), heat(cpu, colors.text), s * 0.35);
    reading(ctx, s, 'GPU', deg(gpu), heat(gpu, colors.text), s * 0.57);
  }
}

/**
 * CPU usage and RAM in use on one key, each with its own history line, plus
 * GPU usage when the machine reports it (a Windows machine's
 * LibreHardwareMonitor). CPU and GPU turn red above 80%; RAM amber above 85%
 * and red above 95%. This Mac's CPU is read here twice a second; a remote
 * machine's comes from its macmon or LibreHardwareMonitor.
 */
export class LoadKey extends SystemWidget {
  #local: number[] = [];
  #prev = cpuTimes();
  #timer: NodeJS.Timeout | undefined;

  get #cpu(): number[] {
    return this.stats.remote ? this.stats.history.cpu : this.#local;
  }

  mount(): void {
    super.mount();
    if (this.stats.remote) return;
    this.#timer = setInterval(() => {
      const next = cpuTimes();
      const total = next.total - this.#prev.total;
      const idle = next.idle - this.#prev.idle;
      this.#prev = next;
      this.#local.push(total ? 100 * (1 - idle / total) : 0);
      if (this.#local.length > 48) this.#local.shift();
      this.invalidate();
    }, 500);
  }

  unmount(): void {
    clearInterval(this.#timer);
    super.unmount();
  }

  render(ctx: SKRSContext2D, s: number): void {
    if (this.down(ctx, s, 'LOAD')) return;
    this.face(ctx, s);
    const cpu = this.#cpu.at(-1);
    const sample = this.stats.latest;
    const ram = sample && Number.isFinite(sample.ramUsed) ? (sample.ramUsed / sample.ramTotal) * 100 : undefined;
    const cpuColor = cpu !== undefined && cpu > 80 ? colors.error : colors.accent;
    const ramColor = ram === undefined ? colors.dim : ram >= 95 ? colors.error : ram >= 85 ? colors.pending : colors.dim;

    // A GPU row only on a machine that reports GPU load; three rows sit tighter.
    const gpuHistory = this.stats.history.gpu;
    const gpu = sample && Number.isFinite(sample.gpu) ? sample.gpu : undefined;
    const three = gpuHistory.length > 0;
    const gpuHot = gpu !== undefined && gpu > 80;

    const box = three ? { x: 0, y: s * 0.76, w: s, h: s * 0.24 } : { x: 0, y: s * 0.7, w: s, h: s * 0.3 };
    sparkline(ctx, this.stats.history.ram, box, { min: 0, max: 100, color: ramColor });
    if (three) sparkline(ctx, gpuHistory, box, { min: 0, max: 100, color: gpuHot ? colors.error : colors.active });
    sparkline(ctx, this.#cpu, box, { min: 0, max: 100, color: cpuColor });

    text(ctx, this.title('LOAD'), s / 2, s * 0.13, { size: 11, maxWidth: s - 8, color: colors.dim });
    const rows = three ? [0.31, 0.48, 0.65] : [0.35, 0.57];
    const size = three ? 17 : 20;
    const pct = (n: number | undefined) => (n === undefined ? '—' : `${Math.round(n)}%`);
    reading(ctx, s, 'CPU', pct(cpu), cpu !== undefined && cpu > 80 ? colors.error : colors.text, s * rows[0]!, size);
    if (three) reading(ctx, s, 'GPU', pct(gpu), gpuHot ? colors.error : colors.text, s * rows[1]!, size);
    const gb = sample && Number.isFinite(sample.ramUsed) ? `${Math.round(sample.ramUsed / 2 ** 30)}G` : (this.stats.problem ?? '—');
    reading(ctx, s, 'RAM', gb, ram !== undefined && ram >= 85 ? ramColor : colors.text, s * rows.at(-1)!, size);
  }
}

/**
 * Fans: hold to toggle Macs Fan Control between Automatic and Full blast.
 * Black on Automatic, orange on Full blast (loud in the room, but on purpose,
 * so not an alarm red). Shows the app's active preset and the live fan speed.
 */
export class FanKey extends SystemWidget<SystemStats> {
  #fans: FanControl;
  #hold: Hold;
  #unsubscribeFans: (() => void) | undefined;

  constructor(stats: SystemStats, fans: FanControl, name?: string) {
    super(stats, name);
    this.#fans = fans;
    this.#hold = new Hold(1000, () => void fans.toggle(), () => this.invalidate());
  }

  mount(): void {
    super.mount();
    this.#unsubscribeFans = this.#fans.subscribe(() => this.invalidate());
  }

  unmount(): void {
    this.#hold.cancel();
    this.#unsubscribeFans?.();
    super.unmount();
  }

  onDown(): void {
    if (!this.#fans.busy) this.#hold.start();
  }

  onUp(): void {
    this.#hold.release();
  }

  render(ctx: SKRSContext2D, s: number): void {
    const { busy, preset } = this.#fans;
    const full = preset === 'Full blast';
    const fans = this.stats.latest?.fans ?? [];
    const rpm = fans.length ? Math.round(fans.reduce((n, f) => n + f.rpm, 0) / fans.length) : undefined;

    if (busy) roundedFill(ctx, s, colors.pending);
    else if (full) roundedFill(ctx, s, colors.orange);
    else keyFace(ctx, s, 'action');
    const lit = busy || full;
    const progress = this.#hold.progress;
    const hint = this.#hold.hinting;
    // The top line is the title, or the hold's description while holding.
    const top = progress !== undefined ? 'keep holding' : hint ? 'HOLD' : this.title('FANS');
    drawHoldHint(ctx, s, top, { size: hint ? 14 : 12, weight: 'bold', color: lit ? '#000' : hint ? colors.text : colors.dim });
    const label = busy ? (full ? 'AUTO…' : 'FULL…') : preset === undefined ? '?' : full ? 'FULL' : 'AUTO';
    text(ctx, label, s / 2, s * 0.5, { size: 22, maxWidth: s - 10, color: lit ? '#000' : colors.text });
    text(ctx, rpm === undefined ? (this.stats.problem ?? '—') : `${rpm} rpm`, s / 2, s * 0.74, {
      size: 11,
      maxWidth: s - 10,
      weight: 'normal',
      color: lit ? '#000' : colors.dim,
    });
    if (progress !== undefined) drawHoldBar(ctx, s, progress, full ? '#fff' : colors.text);
  }
}
