import { pushHistory, type StatsSource, type SystemSample } from './system.ts';

/** A Windows machine running LibreHardwareMonitor with its Remote Web Server on. */
export interface LhmTarget {
  host: string;
  /** The web server's port (LibreHardwareMonitor's default is 8085). */
  port?: number;
}

/** One node of LibreHardwareMonitor's data.json tree. */
interface LhmNode {
  Text?: string;
  Value?: string;
  ImageURL?: string;
  /** e.g. "/amdcpu/0/temperature/2"; newer versions only. */
  SensorId?: string;
  Type?: string;
  Children?: LhmNode[];
}

interface Sensor {
  /** The hardware it belongs to: cpu, gpu, ram or other. */
  hw: 'cpu' | 'gpu' | 'ram' | 'other';
  /** Its group under the hardware ("Temperatures", "Load", "Data", ...). */
  group: string;
  name: string;
  value: number;
  unit: string;
}

/**
 * CPU / GPU temperature, CPU / GPU load and RAM in use from a Windows machine's
 * LibreHardwareMonitor (Options → Remote Web Server), polled over HTTP once a
 * second. Gives the TEMP and LOAD keys the same readings macmon does on a Mac.
 */
export class LhmStats implements StatsSource {
  latest: SystemSample | undefined;
  readonly history = { cpuTemp: [] as number[], gpuTemp: [] as number[], ram: [] as number[], cpu: [] as number[], gpu: [] as number[] };
  readonly remote: LhmTarget;
  /** The machine's name, as LibreHardwareMonitor reports it. */
  machineName: string | undefined;
  problem: string | undefined;
  lastSeen: number | undefined;

  #url: string;
  #timer: NodeJS.Timeout | undefined;
  #listeners = new Set<() => void>();
  #stopped = true;

  constructor(target: LhmTarget) {
    this.remote = target;
    this.#url = `http://${target.host}:${target.port ?? 8085}/data.json`;
  }

  start(): void {
    this.#stopped = false;
    void this.#poll();
  }

  stop(): void {
    this.#stopped = true;
    clearTimeout(this.#timer);
  }

  subscribe(fn: () => void): () => void {
    this.#listeners.add(fn);
    return () => this.#listeners.delete(fn);
  }

  async #poll(): Promise<void> {
    let next = 1000;
    try {
      const res = await fetch(this.#url, { signal: AbortSignal.timeout(3000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      this.#take((await res.json()) as LhmNode);
    } catch (err) {
      // Refused: the machine is up but the web server isn't on.
      const code = ((err as Error).cause as NodeJS.ErrnoException | undefined)?.code;
      const problem = code === 'ECONNREFUSED' ? 'no LHM' : 'offline';
      if (problem !== this.problem) console.error(`system stats ${this.remote.host}: ${problem} (${(err as Error).message})`);
      this.problem = problem;
      this.latest = undefined;
      this.#notify();
      next = 5000;
    }
    if (!this.#stopped) this.#timer = setTimeout(() => void this.#poll(), next);
  }

  #take(root: LhmNode): void {
    // Root is "Sensor"; its one child is the machine, named as Windows names it.
    const machine = root.Children?.[0];
    this.machineName ??= machine?.Text?.trim() || undefined;
    const sensors = collect(machine?.Children ?? []);
    const find = (hw: Sensor['hw'], group: string, ...names: RegExp[]) => {
      const pool = sensors.filter((s) => s.hw === hw && s.group === group);
      for (const re of names) {
        const hit = pool.find((s) => re.test(s.name));
        if (hit) return hit;
      }
      return undefined;
    };
    const hottest = (hw: Sensor['hw']) =>
      sensors.filter((s) => s.hw === hw && s.group === 'Temperatures').reduce<Sensor | undefined>((a, s) => (a && a.value >= s.value ? a : s), undefined);

    // AMD reports Tctl/Tdie, Intel a package temperature; else the hottest core.
    const cpuTemp = find('cpu', 'Temperatures', /tctl|tdie/i, /package/i, /core max/i, /core average/i) ?? hottest('cpu');
    const gpuTemp = find('gpu', 'Temperatures', /^gpu core$/i, /core/i) ?? hottest('gpu');
    const cpuLoad = find('cpu', 'Load', /cpu total/i, /total/i);
    const gpuLoad = find('gpu', 'Load', /^gpu core$/i, /core/i, /^d3d 3d$/i);
    const used = find('ram', 'Data', /^(memory used|used memory)$/i);
    const free = find('ram', 'Data', /^(memory available|available memory)$/i);
    const gb = (s: Sensor | undefined) => (s ? s.value * (/^mb$/i.test(s.unit) ? 2 ** 20 : 2 ** 30) : NaN);

    const sample: SystemSample = {
      cpuTemp: cpuTemp?.value ?? NaN,
      gpuTemp: gpuTemp?.value ?? NaN,
      ramUsed: gb(used),
      ramTotal: gb(used) + gb(free),
      swapUsed: 0,
      cpu: cpuLoad?.value ?? NaN,
      gpu: gpuLoad?.value ?? NaN,
      fans: [],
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

/**
 * Every sensor under the machine node, with the hardware and group it sits
 * in. A hardware node is told apart by its icon (cpu.png, nvidia.png, ati.png,
 * ram.png, ...). An integrated GPU only counts when there's no other GPU.
 */
function collect(nodes: LhmNode[]): Sensor[] {
  const out: Sensor[] = [];
  const integrated: Sensor[] = [];
  const kind = (node: LhmNode): Sensor['hw'] | undefined => {
    // Sensor groups ("Load", "Temperatures") have icons too, so only these count.
    const icon = /images_icon\/([a-z]+)\./i.exec(node.ImageURL ?? '')?.[1]?.toLowerCase();
    if (icon === 'cpu') return 'cpu';
    if (icon && ['nvidia', 'ati', 'amd', 'intel', 'gpu'].includes(icon)) return 'gpu';
    // "Virtual Memory" (RAM plus page file) comes before "Total Memory" and shares its icon.
    if (icon === 'ram') return /virtual/i.test(node.Text ?? '') ? 'other' : 'ram';
    if (icon && ['mainboard', 'chip', 'hdd', 'nic', 'battery', 'bigng', 'psu', 'fan', 'controller'].includes(icon)) return 'other';
    return undefined;
  };
  const walk = (node: LhmNode, hw: Sensor['hw'] | undefined, igpu: boolean, group: string) => {
    const here = kind(node);
    if (here) {
      hw = here;
      igpu = here === 'gpu' && /intel/i.test(`${node.ImageURL} ${node.Text}`);
    }
    if (node.Children?.length) {
      for (const child of node.Children) walk(child, hw, igpu, here ? '' : node.Text ?? group);
      return;
    }
    const match = /^\s*(-?[\d.,]+)\s*(\S*)/.exec(node.Value ?? '');
    if (!hw || !match) return;
    const value = Number(match[1]!.replace(',', '.'));
    if (!Number.isFinite(value)) return;
    (igpu ? integrated : out).push({ hw, group, name: node.Text ?? '', value, unit: match[2] ?? '' });
  };
  for (const node of nodes) walk(node, undefined, false, '');
  return out.some((s) => s.hw === 'gpu') ? out : [...out, ...integrated];
}
