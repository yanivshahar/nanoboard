const STALE_MS = 6500;

/**
 * Lightweight screen-space overlay for remote collaborator cursors.
 */
export class CursorOverlay {
  /**
   * @param {HTMLElement} container
   * @param {import('../core/viewport.js').Viewport} viewport
   */
  constructor(container, viewport) {
    this.container = container;
    this.viewport = viewport;
    /** @type {Map<string, { el: HTMLElement, labelEl: HTMLElement, wx: number, wy: number, lastSeen: number }>} */
    this.cursors = new Map();

    this._cleanupTimer = setInterval(() => this._pruneStale(), 1500);
  }

  /**
   * @param {{ clientId: string, name: string, color: string, wx: number, wy: number }} info
   */
  updateCursor(info) {
    let entry = this.cursors.get(info.clientId);
    if (!entry) {
      const el = document.createElement('div');
      el.className = 'remote-cursor';
      el.innerHTML = `
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
          <path d="M1.5 1.5L13.5 6.5L8.2 8.4L6.3 13.7L1.5 1.5Z" fill="${info.color}" stroke="#ffffff" stroke-width="1.3" stroke-linejoin="round"/>
        </svg>
        <span class="remote-cursor-label"></span>
      `;
      const labelEl = el.querySelector('.remote-cursor-label');
      labelEl.style.background = info.color;
      labelEl.textContent = info.name;
      this.container.appendChild(el);
      entry = { el, labelEl, wx: info.wx, wy: info.wy, lastSeen: Date.now() };
      this.cursors.set(info.clientId, entry);
    }

    entry.wx = info.wx;
    entry.wy = info.wy;
    entry.lastSeen = Date.now();
    entry.el.style.opacity = '1';
    this._positionEntry(entry);
  }

  /**
   * @param {string} clientId
   */
  removeCursor(clientId) {
    const entry = this.cursors.get(clientId);
    if (!entry) return;
    entry.el.remove();
    this.cursors.delete(clientId);
  }

  clear() {
    for (const entry of this.cursors.values()) {
      entry.el.remove();
    }
    this.cursors.clear();
  }

  syncViewport() {
    for (const entry of this.cursors.values()) {
      this._positionEntry(entry);
    }
  }

  _positionEntry(entry) {
    const screen = this.viewport.worldToScreen(entry.wx, entry.wy);
    entry.el.style.transform = `translate(${screen.x}px, ${screen.y}px)`;
  }

  _pruneStale() {
    const now = Date.now();
    for (const [id, entry] of this.cursors.entries()) {
      const age = now - entry.lastSeen;
      if (age > STALE_MS) {
        entry.el.style.opacity = '0';
        if (age > STALE_MS + 4000) {
          entry.el.remove();
          this.cursors.delete(id);
        }
      }
    }
  }

  destroy() {
    clearInterval(this._cleanupTimer);
    this.clear();
  }
}
