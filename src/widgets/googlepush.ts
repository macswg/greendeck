import { Path2D, type SKRSContext2D } from '@napi-rs/canvas';
import { Widget } from '../widget.ts';
import { colors, keyFace, text } from '../draw.ts';
import { drawHoldBar, Hold } from '../hold.ts';
import type { NotesRecorder } from '../oscrec.ts';

type PushResult = 'sending' | 'queued' | 'failed';

/** The Google Sheets icon on a 48x66 grid: green sheet, folded corner, white table. */
const SHEET = new Path2D('M0 4a4 4 0 0 1 4-4h26l18 18v44a4 4 0 0 1-4 4H4a4 4 0 0 1-4-4z');
const FOLD = new Path2D('M30 0v14a4 4 0 0 0 4 4h14z');

/** The Sheets icon centred at (cx, cy), `height` tall; faded when `dim`. */
function drawSheetsIcon(ctx: SKRSContext2D, cx: number, cy: number, height: number, dim: boolean): void {
  const k = height / 66;
  ctx.save();
  ctx.globalAlpha = dim ? 0.35 : 1;
  ctx.translate(cx - 24 * k, cy - 33 * k);
  ctx.scale(k, k);
  ctx.fillStyle = '#0F9D58';
  ctx.fill(SHEET);
  ctx.fillStyle = '#87CEAC';
  ctx.fill(FOLD);
  // The table: white, with green rules making 2 columns x 3 rows.
  ctx.fillStyle = '#fff';
  ctx.fillRect(10, 31, 28, 22);
  ctx.fillStyle = '#0F9D58';
  ctx.fillRect(12, 33, 8, 4.67);
  ctx.fillRect(22, 33, 14, 4.67);
  ctx.fillRect(12, 39.67, 8, 4.67);
  ctx.fillRect(22, 39.67, 14, 4.67);
  ctx.fillRect(12, 46.33, 8, 4.67);
  ctx.fillRect(22, 46.33, 14, 4.67);
  ctx.restore();
}

/**
 * The Google Sheets icon key: the NOTES "Push to Google" button. Hold for a second, so a stray tap
 * doesn't push; then it shows QUEUED once TD takes it (or FAILED). TD
 * uploads after replying and doesn't report how that went.
 */
export class GooglePushButton extends Widget {
  #notes: NotesRecorder;
  #hold: Hold;
  #result: PushResult | undefined;
  #resultTimer: NodeJS.Timeout | undefined;
  #unsubscribe: (() => void) | undefined;

  constructor(notes: NotesRecorder) {
    super();
    this.#notes = notes;
    this.#hold = new Hold(1000, () => void this.#push(), () => this.invalidate());
  }

  mount(): void {
    this.#unsubscribe = this.#notes.subscribe(() => this.invalidate());
  }

  unmount(): void {
    this.#hold.cancel();
    clearTimeout(this.#resultTimer);
    this.#unsubscribe?.();
  }

  onDown(): void {
    if (!this.#notes.online || this.#result === 'sending') return;
    this.#hold.start();
  }

  onUp(): void {
    this.#hold.release();
  }

  async #push(): Promise<void> {
    this.#show('sending');
    this.#show((await this.#notes.pushToGoogle()) ? 'queued' : 'failed');
  }

  #show(result: PushResult): void {
    this.#result = result;
    clearTimeout(this.#resultTimer);
    if (result !== 'sending') {
      this.#resultTimer = setTimeout(() => {
        this.#result = undefined;
        this.invalidate();
      }, 4000);
    }
    this.invalidate();
  }

  render(ctx: SKRSContext2D, s: number): void {
    const online = this.#notes.online;
    const progress = this.#hold.progress;
    keyFace(ctx, s, 'action', this.#result === 'sending' || this.#result === 'queued');
    drawSheetsIcon(ctx, s / 2, s * 0.4, s * 0.48, !online && !this.#result);
    const [line, lineColor] =
      this.#result === 'sending' ? ['pushing…', '#fff']
      : this.#result === 'queued' ? ['QUEUED', '#fff']
      : this.#result === 'failed' ? ['FAILED', colors.error]
      : !online ? ['NOTES offline', colors.pending]
      : progress !== undefined ? ['keep holding', colors.text]
      : this.#hold.hinting ? ['HOLD', colors.pending]
      : ['hold to push', colors.dim];
    text(ctx, line, s / 2, s * 0.78, { size: 12, maxWidth: s - 12, weight: 'bold', color: lineColor });
    if (progress !== undefined) drawHoldBar(ctx, s, progress);
  }
}
