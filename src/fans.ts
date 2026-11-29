import { runner, type Runner, type SshTarget } from './ssh.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export type FanPreset = 'Automatic' | 'Full blast';

const DOMAIN = 'com.crystalidea.macsfancontrol';
const PROCESS = 'Macs Fan Control';
/** Macs Fan Control's built-in presets, as stored in its ActivePreset setting. */
const PRESET_IDS: Record<FanPreset, string> = { Automatic: 'Predefined:0', 'Full blast': 'Predefined:1' };

/** Where Macs Fan Control is installed on the machine `run` runs on. */
async function appPath(run: Runner): Promise<string | undefined> {
  const home = (await run(['printenv', 'HOME'])).trim();
  for (const p of [`${home}/Applications/Macs Fan Control.app`, '/Applications/Macs Fan Control.app']) {
    if (await run(['test', '-d', p]).then(() => true, () => false)) return p;
  }
  return undefined;
}

/** The preset Macs Fan Control has saved as active. */
export async function readFanPreset(run: Runner): Promise<FanPreset | undefined> {
  const id = (await run(['defaults', 'read', DOMAIN, 'ActivePreset'])).trim();
  return (Object.keys(PRESET_IDS) as FanPreset[]).find((p) => PRESET_IDS[p] === id);
}

/**
 * Switch Macs Fan Control's preset without touching its UI. It has no
 * scripting interface and ignores quit requests, so: stop it, write the
 * preset into its settings, and relaunch it with /minimized (its own
 * start-in-the-menu-bar flag, so no window appears); it applies the saved
 * preset on start. The fans fall back to macOS control for about a second.
 * `run` decides which Mac: this one, or another over SSH (whose logged-in
 * user must be the SSH user, for `open` to start the app in their session).
 */
export async function setFanPreset(run: Runner, preset: FanPreset): Promise<void> {
  const app = await appPath(run);
  if (!app) throw new Error('Macs Fan Control not found');
  await run(['pkill', '-TERM', '-x', PROCESS]).catch(() => {});
  for (let i = 0; i < 30; i++) {
    const running = await run(['pgrep', '-x', PROCESS]).then(() => true, () => false);
    if (!running) break;
    if (i === 29) throw new Error('Macs Fan Control did not quit');
    await sleep(100);
  }
  await run(['defaults', 'write', DOMAIN, 'ActivePreset', PRESET_IDS[preset]]);
  await run(['open', '-g', '-j', app, '--args', '/minimized']);
}

/**
 * Current fan preset and switching, shared by every fan key. The preset is
 * read from Macs Fan Control's settings (polled, so changes made in the app
 * show up too); switches run one at a time. With `remote`, it controls
 * another Mac's fans over SSH.
 */
export class FanControl {
  preset: FanPreset | undefined;
  busy = false;
  #run: Runner;
  #timer: NodeJS.Timeout | undefined;
  #listeners = new Set<() => void>();

  constructor(remote?: SshTarget) {
    this.#run = runner(remote);
  }

  start(pollMs = 5000): void {
    void this.#poll();
    this.#timer = setInterval(() => void this.#poll(), pollMs);
    this.#timer.unref();
  }

  stop(): void {
    clearInterval(this.#timer);
  }

  async toggle(): Promise<void> {
    if (this.busy) return;
    const target: FanPreset = this.preset === 'Full blast' ? 'Automatic' : 'Full blast';
    this.busy = true;
    this.#notify();
    try {
      await setFanPreset(this.#run, target);
      this.preset = target;
    } catch (err) {
      console.error('fans:', (err as Error).message);
      await this.#poll();
    } finally {
      this.busy = false;
      this.#notify();
    }
  }

  subscribe(fn: () => void): () => void {
    this.#listeners.add(fn);
    return () => this.#listeners.delete(fn);
  }

  async #poll(): Promise<void> {
    if (this.busy) return;
    const preset = await readFanPreset(this.#run).catch(() => undefined);
    if (preset !== this.preset) {
      this.preset = preset;
      this.#notify();
    }
  }

  #notify(): void {
    for (const fn of this.#listeners) fn();
  }
}
