import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createCanvas, loadImage, type Image, type SKRSContext2D } from '@napi-rs/canvas';
import { Widget } from '../widget.ts';
import { colors, roundedFill, text } from '../draw.ts';

const run = promisify(execFile);

export type LinkTarget = { url: string } | { app: string };

export interface LinkOptions {
  label?: string;
  /**
   * Icon image URL(s), tried in order. Apps default to their own icon. A
   * path instead of a URL is a local file (relative to the greendeck folder,
   * or starting with ~/), for sites whose icon sits behind a login.
   */
  icon?: string | string[];
  /** Hide the label once the icon has loaded (it still shows if the icon can't). */
  iconOnly?: boolean;
  /**
   * The key's face colour, solid: a CSS colour, or "icon" for the colour of
   * the icon's top-left pixel, so an icon on a flat background blends in.
   */
  background?: string;
  /** Put the label above the icon, a little larger, instead of small below it. */
  labelOnTop?: boolean;
}

/**
 * Opens a web page in the default browser, or launches an app (by bundle id
 * or path). Shows the site's or app's icon, loaded when greendeck starts.
 */
export class LinkButton extends Widget {
  #target: LinkTarget;
  #label: string;
  #icon: Image | undefined;
  #iconOnly: boolean;
  #background: string | undefined;
  #labelOnTop: boolean;
  #face: string | undefined;
  #flashUntil = 0;

  constructor(target: LinkTarget, opts: LinkOptions = {}) {
    super();
    this.#target = target;
    this.#label = opts.label ?? ('url' in target ? new URL(target.url).hostname : target.app.split('/').pop()!.replace(/\.app$/, ''));
    this.#iconOnly = opts.iconOnly ?? false;
    this.#background = opts.background;
    this.#labelOnTop = opts.labelOnTop ?? false;
    // A colour given here is drawn like any lit face (see roundedFill); "icon"
    // is set once the icon loads, as opaque rgba() so it matches exactly.
    if (opts.background && opts.background !== 'icon') this.#face = opts.background;
    void this.#loadIcon(opts.icon);
  }

  /**
   * Load the icon, retrying with backoff (30s, doubling up to 10 minutes) if
   * it fails, so a network blip at startup doesn't lose it until a restart.
   */
  async #loadIcon(icon: string | string[] | undefined, retryMs = 30_000): Promise<void> {
    try {
      if (icon === undefined && 'app' in this.#target) {
        this.#icon = await loadImage(await appIcon(this.#target.app));
      } else {
        const urls = icon === undefined && 'url' in this.#target ? [new URL('/favicon.ico', this.#target.url).href] : [icon ?? []].flat();
        this.#icon = await firstImage(urls);
      }
      if (this.#background === 'icon') this.#face = cornerColor(this.#icon);
      if (retryMs > 30_000) console.log(`link ${this.#label}: icon loaded`);
      this.invalidate();
    } catch (err) {
      if (retryMs === 30_000) console.error(`link ${this.#label}: no icon, will keep retrying:`, (err as Error).message);
      setTimeout(() => void this.#loadIcon(icon, Math.min(retryMs * 2, 600_000)), retryMs).unref();
    }
  }

  onDown(): void {
    const args = 'url' in this.#target ? [this.#target.url] : this.#target.app.includes('/') ? ['-a', this.#target.app] : ['-b', this.#target.app];
    execFile('open', args, (err) => err && console.error(`open ${args.at(-1)}:`, err.message));
    this.#flashUntil = performance.now() + 150;
    this.invalidate();
    setTimeout(() => this.invalidate(), 160);
  }

  render(ctx: SKRSContext2D, s: number): void {
    roundedFill(ctx, s, performance.now() < this.#flashUntil ? '#3a3a3a' : (this.#face ?? colors.bg));
    if (!this.#icon) {
      text(ctx, this.#label, s / 2, s / 2, { size: 16, maxWidth: s - 12 });
      return;
    }
    if (this.#iconOnly) {
      const size = s * 0.62;
      ctx.drawImage(this.#icon, (s - size) / 2, (s - size) / 2, size, size);
      return;
    }
    const size = s * 0.52;
    if (this.#labelOnTop) {
      // Big, a word to a line (two lines at most), with the icon below.
      const words = this.#label.split(/\s+/);
      const lines = words.length > 1 ? [words[0]!, words.slice(1).join(' ')] : words;
      const top = lines.length > 1 ? 0.17 : 0.2;
      lines.forEach((line, i) => text(ctx, line, s / 2, s * (top + i * 0.19), { size: 17, maxWidth: s - 10, color: colors.text }));
      const small = s * 0.4;
      ctx.drawImage(this.#icon, (s - small) / 2, s * (lines.length > 1 ? 0.5 : 0.36), small, small);
      return;
    }
    ctx.drawImage(this.#icon, (s - size) / 2, s * 0.12, size, size);
    text(ctx, this.#label, s / 2, s * 0.8, { size: 11, maxWidth: s - 10, weight: 'normal', color: colors.dim });
  }
}

/** An image's top-left pixel, as an opaque rgba() colour. */
function cornerColor(image: Image): string {
  const canvas = createCanvas(1, 1);
  const ctx = canvas.getContext('2d');
  ctx.drawImage(image, 0, 0, 1, 1, 0, 0, 1, 1);
  const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
  return `rgba(${r}, ${g}, ${b}, 1)`;
}

/** A local icon path: `~/...`, absolute, or relative to the greendeck folder. */
/** An image file, by path from the greendeck folder (or absolute, or ~/). */
export async function loadLocalImage(path: string): Promise<Image> {
  return loadImage(await readFile(localPath(path)));
}

function localPath(path: string): string {
  if (path.startsWith('~/')) return join(homedir(), path.slice(2));
  return path.startsWith('/') ? path : fileURLToPath(new URL(`../../${path}`, import.meta.url));
}

/** The first of these image URLs (or local paths) that loads. */
async function firstImage(urls: string[]): Promise<Image> {
  let last: unknown = new Error('no icon URL');
  for (const url of urls) {
    try {
      if (!/^https?:/.test(url)) return await loadImage(await readFile(localPath(url)));
      const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`);
      let data = Buffer.from(await res.arrayBuffer());
      // Browsers forgive SVG comments containing "--"; the renderer's XML
      // parser doesn't. Comments are never drawn, so drop them.
      if (/svg/.test(res.headers.get('content-type') ?? '') || url.endsWith('.svg')) {
        data = Buffer.from(data.toString('utf8').replace(/<!--[\s\S]*?-->/g, ''));
      }
      return await loadImage(data);
    } catch (err) {
      last = err;
    }
  }
  throw last;
}

/** An app's icon as PNG data, converted from its .icns with macOS's sips. */
async function appIcon(app: string): Promise<Buffer> {
  const path = app.includes('/')
    ? app
    : (await run('mdfind', [`kMDItemCFBundleIdentifier == '${app.replace(/'/g, '')}'`])).stdout.split('\n')[0];
  if (!path) throw new Error(`app ${app} not found`);
  const { stdout } = await run('defaults', ['read', join(path, 'Contents/Info'), 'CFBundleIconFile']);
  const icns = join(path, 'Contents/Resources', stdout.trim().replace(/(\.icns)?$/, '.icns'));
  const png = join(tmpdir(), `greendeck-icon-${process.pid}-${Math.random().toString(36).slice(2)}.png`);
  await run('sips', ['-s', 'format', 'png', icns, '-Z', '256', '--out', png]);
  return readFile(png);
}
