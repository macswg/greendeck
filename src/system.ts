import { spawn, type ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';
import { remoteCommand, runner, sshArgs, sshProblem, type SshTarget } from './ssh.ts';

export interface SystemSample {
  cpuTemp: number;
  gpuTemp: number;
  ramUsed: number;
  ramTotal: number;
  swapUsed: number;
  /** CPU busy %, from macmon (used for a remote machine; this Mac's LOAD key reads its own CPU times). */
  cpu: number;
  /** GPU busy %, from macmon or LibreHardwareMonitor; NaN when the source doesn't report it. */
  gpu: number;
  fans: { rpm: number; maxRpm: number }[];
}

const HISTORY = 48;

/** What the TEMP and LOAD keys read: macmon here or on another Mac, or a Windows machine's LibreHardwareMonitor. */
export interface StatsSource {
  readonly latest: SystemSample | undefined;
  readonly history: { cpuTemp: number[]; gpuTemp: number[]; ram: number[]; cpu: number[]; gpu: number[] };
  /** The machine read, when it isn't this one. */
  readonly remote: { host: string } | undefined;
  readonly machineName: string | undefined;
  readonly problem: string | undefined;
  /** When the last sample arrived (ms since epoch), if one ever has. */
  readonly lastSeen: number | undefined;
  subscribe(fn: () => void): () => void;
}

/**
 * Temperatures and memory for the deck, from macmon (`brew install macmon`),
 * which reads Apple Silicon sensors without sudo. One macmon process streams
 * a JSON sample a second for every key that shows these; it's restarted if it
 * exits. With `remote`, macmon runs on another Mac over SSH instead.
 */
export class SystemStats implements StatsSource {
  latest: SystemSample | undefined;
  readonly history = { cpuTemp: [] as number[], gpuTemp: [] as number[], ram: [] as number[], cpu: [] as number[], gpu: [] as number[] };
  /** The Mac this reads, when it isn't this one. */
  readonly remote: SshTarget | undefined;
  /** That Mac's computer name (as in its Sharing settings), once it's been asked. */
  machineName: string | undefined;
  /** Why there's no data, if there isn't (e.g. macmon not installed). */
  problem: string | undefined;
  lastSeen: number | undefined;

  #intervalMs: number;
  #child: ChildProcess | undefined;
  #listeners = new Set<() => void>();
  #stopped = false;

  constructor(opts: { intervalMs?: number; remote?: SshTarget } = {}) {
    this.#intervalMs = opts.intervalMs ?? 1000;
    this.remote = opts.remote;
  }

  start(): void {
    this.#stopped = false;
    const argv = ['macmon', 'pipe', '-i', String(this.#intervalMs)];
    const remote = this.remote;
    if (remote && !this.machineName) {
      runner(remote)(['scutil', '--get', 'ComputerName']).then(
        (name) => {
          this.machineName = name.trim() || undefined;
          this.#notify();
        },
        () => {}, // asked again on the next (re)start
      );
    }
    const child = remote
      ? spawn('ssh', [...sshArgs(remote), remoteCommand(argv)], { stdio: ['ignore', 'pipe', 'ignore'] })
      : spawn(argv[0]!, argv.slice(1), { stdio: ['ignore', 'pipe', 'ignore'] });
    this.#child = child;
    child.on('error', (err) => {
      this.problem = (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'no macmon' : 'macmon failed';
      if (this.problem === 'no macmon') console.error('system stats: macmon not found (brew install macmon)');
      this.#notify();
    });
    child.on('exit', (code) => {
      if (this.#stopped) return;
      if (!remote) {
        if (this.problem !== 'no macmon') setTimeout(() => this.start(), 5000);
        return;
      }
      // A remote Mac can come back (or get macmon) later, so keep trying.
      const problem = sshProblem(code) ?? 'offline';
      if (problem !== this.problem) console.error(`system stats ${remote.host}: ${problem} (ssh exit ${code})`);
      this.problem = problem;
      this.latest = undefined;
      this.#notify();
      setTimeout(() => this.start(), 10_000);
    });
    createInterface({ input: child.stdout! }).on('line', (line) => this.#parse(line));
  }

  stop(): void {
    this.#stopped = true;
    this.#child?.kill();
  }

  subscribe(fn: () => void): () => void {
    this.#listeners.add(fn);
    return () => this.#listeners.delete(fn);
  }

  #parse(line: string): void {
    let raw: {
      temp?: { cpu_temp_avg?: number; gpu_temp_avg?: number };
      cpu_active_ratio?: number;
      cpu_usage_pct?: number;
      gpu_active_ratio?: number;
      /** [MHz, busy ratio]; older macmon versions only have this. */
      gpu_usage?: [number, number];
      memory?: Record<string, number>;
      fans?: { rpm?: number; max_rpm?: number }[];
    };
    try {
      raw = JSON.parse(line);
    } catch {
      return;
    }
    const mem = raw.memory ?? {};
    const sample: SystemSample = {
      cpuTemp: raw.temp?.cpu_temp_avg ?? NaN,
      gpuTemp: raw.temp?.gpu_temp_avg ?? NaN,
      ramUsed: mem.ram_usage ?? NaN,
      ramTotal: mem.ram_total ?? NaN,
      swapUsed: mem.swap_usage ?? 0,
      cpu: (raw.cpu_active_ratio ?? raw.cpu_usage_pct ?? NaN) * 100,
      gpu: (raw.gpu_active_ratio ?? raw.gpu_usage?.[1] ?? NaN) * 100,
      fans: (raw.fans ?? []).map((f) => ({ rpm: f.rpm ?? 0, maxRpm: f.max_rpm ?? 0 })),
    };
    this.latest = sample;
    this.lastSeen = Date.now();
    this.problem = undefined;
    pushHistory(this.history, sample);
    this.#notify();
  }

  #notify(): void {
    for (const fn of this.#listeners) fn();
  }
}

/** Adds a sample's readings to the history lines. */
export function pushHistory(history: StatsSource['history'], sample: SystemSample): void {
  push(history.cpuTemp, sample.cpuTemp);
  push(history.gpuTemp, sample.gpuTemp);
  push(history.ram, (sample.ramUsed / sample.ramTotal) * 100);
  push(history.cpu, sample.cpu);
  push(history.gpu, sample.gpu);
}

function push(list: number[], value: number): void {
  if (!Number.isFinite(value)) return;
  list.push(value);
  if (list.length > HISTORY) list.shift();
}
