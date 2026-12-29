export const MIN_SCALE = 0.15;
export const MAX_SCALE = 6;

/**
 * Infinite 2D canvas camera handling world <-> screen transforms, pan, and focal-point zoom.
 * Centers world origin (0, 0) at the middle of the stage so desktop and mobile open on the same area.
 */
export class Viewport {
  /**
   * @param {{ emit: (event: string, payload?: any) => void }} [bus]
   */
  constructor(bus = null) {
    this.bus = bus;
    this.x = 0;
    this.y = 0;
    this.scale = 1;
    this.stageWidth = 0;
    this.stageHeight = 0;
  }

  /**
   * Update stage dimensions. On initial load (`recenter = true`), places world (0, 0) at screen center.
   * On subsequent resizes (e.g. window resize or phone rotation), keeps the current world center fixed.
   * @param {number} width
   * @param {number} height
   * @param {boolean} [recenter=false]
   */
  setStageSize(width, height, recenter = false) {
    if (width <= 0 || height <= 0) return;
    if (recenter || (this.stageWidth === 0 && this.stageHeight === 0)) {
      this.stageWidth = width;
      this.stageHeight = height;
      this.x = width / 2;
      this.y = height / 2;
      this._notify();
      return;
    }
    if (width === this.stageWidth && height === this.stageHeight) return;
    this.x += (width - this.stageWidth) / 2;
    this.y += (height - this.stageHeight) / 2;
    this.stageWidth = width;
    this.stageHeight = height;
    this._notify();
  }

  /**
   * Convert screen (CSS pixel) coordinates relative to the board stage into world coordinates.
   * @param {number} sx
   * @param {number} sy
   * @returns {{ x: number, y: number }}
   */
  screenToWorld(sx, sy) {
    return {
      x: (sx - this.x) / this.scale,
      y: (sy - this.y) / this.scale,
    };
  }

  /**
   * Convert world coordinates into screen (CSS pixel) coordinates relative to the board stage.
   * @param {number} wx
   * @param {number} wy
   * @returns {{ x: number, y: number }}
   */
  worldToScreen(wx, wy) {
    return {
      x: wx * this.scale + this.x,
      y: wy * this.scale + this.y,
    };
  }

  /**
   * Pan the viewport by screen-space deltas.
   * @param {number} dx
   * @param {number} dy
   */
  panBy(dx, dy) {
    if (dx === 0 && dy === 0) return;
    this.x += dx;
    this.y += dy;
    this._notify();
  }

  /**
   * Zoom by a multiplicative factor while keeping the screen point (sx, sy) anchored to the same world point.
   * @param {number} factor
   * @param {number} sx
   * @param {number} sy
   */
  zoomAt(factor, sx, sy) {
    const nextScale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, this.scale * factor));
    if (nextScale === this.scale) return;
    const worldBefore = this.screenToWorld(sx, sy);
    this.scale = nextScale;
    this.x = sx - worldBefore.x * this.scale;
    this.y = sy - worldBefore.y * this.scale;
    this._notify();
  }

  /**
   * Frame a world-space rectangle cleanly within the stage, accounting for floating UI chrome.
   * Width-fits up to `maxScale` (default 1.0), horizontally centered, and vertically centered if it fits
   * or top-aligned below `topInset` otherwise.
   * @param {{ x: number, y: number, width: number, height: number }} rect
   * @param {{ paddingX?: number, topInset?: number, bottomInset?: number, maxScale?: number, preserveScale?: boolean }} [opts]
   */
  fitRect(rect, opts = {}) {
    if (!rect || rect.width <= 0 || rect.height <= 0) return;
    const sw = this.stageWidth || 1;
    const sh = this.stageHeight || 1;
    const paddingX = opts.paddingX ?? (sw <= 720 ? 12 : 32);
    const topInset = opts.topInset ?? (sw <= 720 ? 60 : 72);
    const bottomInset = opts.bottomInset ?? (sw <= 720 ? 108 : 86);
    const maxScale = opts.maxScale ?? 1;

    const availW = Math.max(80, sw - paddingX * 2);
    const availH = Math.max(80, sh - topInset - bottomInset);

    let nextScale = this.scale;
    if (!opts.preserveScale) {
      nextScale = Math.min(maxScale, availW / rect.width);
      nextScale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, nextScale));
    }

    const scaledW = rect.width * nextScale;
    const scaledH = rect.height * nextScale;
    const centerX = rect.x + rect.width * 0.5;

    this.scale = nextScale;
    this.x = sw * 0.5 - centerX * nextScale;
    if (scaledH <= availH) {
      const centerY = rect.y + rect.height * 0.5;
      this.y = topInset + availH * 0.5 - centerY * nextScale;
    } else {
      this.y = topInset - rect.y * nextScale;
    }
    this._notify();
  }

  /**
   * Reset camera to 100% zoom centered on world (0, 0).
   */
  reset() {
    this.scale = 1;
    this.x = this.stageWidth / 2;
    this.y = this.stageHeight / 2;
    this._notify();
  }

  /**
   * @returns {string} CSS transform matching the canvas world transform 1:1
   */
  getCssTransform() {
    return `translate(${this.x}px, ${this.y}px) scale(${this.scale})`;
  }

  _notify() {
    if (this.bus) {
      this.bus.emit('viewport:change', {
        x: this.x,
        y: this.y,
        scale: this.scale,
      });
    }
  }
}
