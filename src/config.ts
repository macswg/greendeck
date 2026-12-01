import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import type { LinkOptions } from './widgets/link.ts';
import type { SshTarget } from './ssh.ts';

/** Where a button goes: a page and its [row, column]. */
export interface Placement {
  page: string;
  at: [row: number, column: number];
}

export type LinkConfig = Placement & LinkOptions & ({ url: string } | { app: string });

export interface EndOfDayConfig extends Placement {
  url: string;
  /** Who the run is recorded as started by. */
  name: string;
}

/** A Lilliput monitor on the LAN (see lilliput.ts). */
export interface LilliputConfig {
  ip: string;
  /** The monitor's on-screen label text, resent with every tally change. */
  label?: string;
}

/** A person's tally monitor: their name goes on the deck's tally keys. */
export interface PersonTallyConfig extends LilliputConfig {
  name: string;
}

/** The show's TouchDesigner HTTP API (see tdapi.ts). */
export interface TdApiConfig {
  host: string;
  port: number;
  /** Sent as a Bearer token. */
  apiKey: string;
}

/**
 * The show machine's OSC listener HTTP API (see oscrec.ts): its OSC recorder,
 * and the timecode Greenalyzer page it relays record commands to.
 */
export interface OscRecorderConfig {
  host: string;
  port: number;
}

/** The Eagles NOTES TouchDesigner's HTTP API (see oscrec.ts, NotesRecorder). */
export interface NotesConfig {
  host: string;
  port: number;
  /** Sent as X-API-Key, when the NOTES API has one set. */
  apiKey?: string;
  /**
   * The notes Google Sheet's link: tapping PUSH opens it on this Mac, on the
   * show's tab when NOTES' status reports `google_worksheet_gid`.
   */
  sheetUrl?: string;
}

/**
 * Another Mac's FANS / TEMP / LOAD keys, read over SSH (key login, no
 * prompts): macmon and Macs Fan Control have to be installed there.
 */
export interface RemoteSystemConfig extends SshTarget {
  /** Shown before each key's title; that Mac's computer name if left out. */
  name?: string;
  /** Main's key for FANS; TEMP and LOAD go on the next two keys to its right. */
  at?: [row: number, column: number];
}

/**
 * A Windows machine's TEMP / LOAD keys, read from LibreHardwareMonitor's
 * Remote Web Server (Options → Remote Web Server, default port 8085).
 */
export interface WindowsSystemConfig {
  host: string;
  port?: number;
  /** Shown before each key's title; the machine's name if left out. */
  name?: string;
  /** Main's key for TEMP; LOAD goes on the key to its right. */
  at?: [row: number, column: number];
  /**
   * An image (path from the greendeck folder, or absolute / ~/) spread
   * across both keys, TEMP on its left half and LOAD on its right. Best 2:1
   * and dark, so the readings stay legible.
   */
  background?: string;
}

/**
 * Personal buttons (your own sites, apps and machines) live in local,
 * git-ignored files so they never end up in the public repo: one per setup
 * you switch between (the Config page on the deck), as configs/<name>.json.
 * configs/default.json is used when nothing else has been picked. See
 * greendeck.example.json.
 */
export interface LocalConfig {
  links?: LinkConfig[];
  /**
   * Built-in buttons moved to other keys for this config: the button the
   * layout puts on `from` goes on `to` instead (both [row, column]). A key
   * that's already taken keeps what's there and the moved button doesn't show.
   */
  moves?: { page: string; from: [row: number, column: number]; to: [row: number, column: number] }[];
  endOfDay?: EndOfDayConfig;
  /**
   * The Monitors page's SDI monitor, and the people whose tally monitors get
   * red / green keys on its bottom row (up to three, in order).
   */
  lilliput?: { sdi?: LilliputConfig; people?: PersonTallyConfig[] };
  /**
   * The Monitors page. `dells: false` drops the MON 1 / MON 2 rows, moving
   * the Lilliput rows up to the top, and the MON-SHOW / MON-TB presets on Main.
   * `sdiOnMain: true` puts the SDI monitor's SDI 1, SDI 2 and HDMI keys on
   * Main's top left in place of those presets, and its red / green / yellow
   * tallies on the row below (columns 2-4); `sdiTalliesOnMain: false` leaves
   * the tallies off Main (they stay on the Monitors page).
   */
  monitors?: { dells?: boolean; sdiOnMain?: boolean; sdiTalliesOnMain?: boolean };
  /** When set, the REC key drives this TD instead of the local greendeck.tox link. */
  td?: TdApiConfig;
  /** When set, Main gets OSC REC and TC REC keys above REC. */
  oscRecorder?: OscRecorderConfig;
  /** Where TC REC goes, when it isn't the `oscRecorder` machine. */
  greenalyzer?: OscRecorderConfig;
  /** When set, Main swaps REC for the NOTES TD's record, with a PUSH (to Google) key beside it. */
  notes?: NotesConfig;
  /** When set, Main gets another Mac's FANS / TEMP / LOAD keys, beside this one's. */
  remoteSystem?: RemoteSystemConfig;
  /** When set, Main gets a Windows machine's TEMP / LOAD keys, from its LibreHardwareMonitor. */
  windowsSystem?: WindowsSystemConfig;
  /**
   * Which themes the Themes page offers, by id: `hide` drops built-in ones,
   * `add` brings in optional ones (like "eagles").
   */
  themes?: { hide?: string[]; add?: string[] };
}

const ROOT = new URL('../', import.meta.url);
const DIR = new URL('configs/', ROOT);
export const DEFAULT_CONFIG = 'default';
/** Remembers which config was picked last, so a restart comes back to it. */
const ACTIVE_FILE = new URL('active.txt', DIR);

function configFile(name: string): string {
  return `configs/${name}.json`;
}

/** The configs there are files for, "default" first, then by name. */
export function configNames(): string[] {
  let files: string[] = [];
  try {
    files = readdirSync(DIR);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') console.error('configs:', (err as Error).message);
  }
  const names = files.flatMap((f) => (f.endsWith('.json') && !f.startsWith('.') ? [f.slice(0, -'.json'.length)] : []));
  return names.sort((a, b) => (a === DEFAULT_CONFIG ? -1 : b === DEFAULT_CONFIG ? 1 : a.localeCompare(b)));
}

/** A config's settings; a missing or broken file gives an empty config. */
export function loadLocalConfig(name = DEFAULT_CONFIG): LocalConfig {
  const file = configFile(name);
  try {
    return JSON.parse(readFileSync(new URL(file, ROOT), 'utf8')) as LocalConfig;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') console.error(`${file}:`, (err as Error).message);
    return {};
  }
}

/** The config picked last time, if any. */
export function savedConfigName(): string | undefined {
  try {
    return readFileSync(ACTIVE_FILE, 'utf8').trim() || undefined;
  } catch {
    return undefined;
  }
}

export function saveConfigName(name: string): void {
  try {
    writeFileSync(ACTIVE_FILE, `${name}\n`);
  } catch (err) {
    console.error('configs/active.txt:', (err as Error).message);
  }
}

/**
 * The config in use, and whatever is built from it (monitors, recorders, ...).
 * Switching stops what the old config built before building the new one;
 * subscribers then rebuild their layouts.
 */
export class Configs<T extends { stop(): void }> {
  #build: (local: LocalConfig) => T;
  #name: string;
  #local: LocalConfig;
  #current: T;
  #listeners = new Set<() => void>();

  /** Starts on `initial` (e.g. from GREENDECK_CONFIG), else the one picked last. */
  constructor(build: (local: LocalConfig) => T, initial?: string) {
    this.#build = build;
    const names = configNames();
    const wanted = initial || savedConfigName();
    if (initial && !names.includes(initial)) console.error(`no ${configFile(initial)}; using the ${this.#fallback(names)} config`);
    this.#name = wanted && names.includes(wanted) ? wanted : this.#fallback(names);
    this.#local = loadLocalConfig(this.#name);
    this.#current = build(this.#local);
    console.log(`config: ${this.#name}`);
  }

  get name(): string {
    return this.#name;
  }

  /** Read fresh each time, so a config file added while running shows up. */
  get names(): string[] {
    return configNames();
  }

  get local(): LocalConfig {
    return this.#local;
  }

  get current(): T {
    return this.#current;
  }

  /** Switch to a config. Switching to the one in use reloads its file. */
  switch(name: string): void {
    if (!this.names.includes(name)) return;
    this.#current.stop();
    this.#name = name;
    this.#local = loadLocalConfig(name);
    this.#current = this.#build(this.#local);
    saveConfigName(name);
    console.log(`config: ${name}`);
    for (const fn of this.#listeners) fn();
  }

  subscribe(fn: () => void): () => void {
    this.#listeners.add(fn);
    return () => this.#listeners.delete(fn);
  }

  #fallback(names: string[]): string {
    return names.includes(DEFAULT_CONFIG) ? DEFAULT_CONFIG : (names[0] ?? DEFAULT_CONFIG);
  }
}
