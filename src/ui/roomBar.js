import { showToast } from './toast.js';

const ICONS = {
  link: `<svg viewBox="0 0 24 24"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>`,
  menu: `<svg viewBox="0 0 24 24"><circle cx="12" cy="5" r="1.5" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.5" fill="currentColor" stroke="none"/><circle cx="12" cy="19" r="1.5" fill="currentColor" stroke="none"/></svg>`,
};

/**
 * Generate a short readable random room slug like `math-k7p9`.
 * @returns {string}
 */
export function generateRoomId() {
  const chars = 'abcdefghjkmnpqrstuvwxyz23456789';
  let suffix = '';
  for (let i = 0; i < 8; i++) {
    suffix += chars[Math.floor(Math.random() * chars.length)];
  }
  return `math-${suffix}`;
}

/**
 * Parse room ID from URL hash (`#room=xyz`).
 * @returns {string | null}
 */
export function getRoomIdFromHash() {
  const hash = window.location.hash.replace(/^#/, '');
  const params = new URLSearchParams(hash);
  const raw = params.get('room');
  if (!raw) return null;
  const cleaned = sanitizeRoomId(raw);
  return cleaned || null;
}

/**
 * Sanitize user-entered room slug.
 * @param {string} raw
 * @returns {string}
 */
export function sanitizeRoomId(raw) {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 36);
}

/**
 * Top room bar: brand mark, room switcher, share link, live peer count, and overflow menu.
 */
export class RoomBarUI {
  /**
   * @param {HTMLElement} container
   * @param {HTMLElement} modalRoot
   * @param {{
   *   bus: ReturnType<import('../core/eventBus.js').createEventBus>,
   *   getRoomId: () => string,
   *   getShowGrid: () => boolean,
   *   onSwitchRoom: (roomId: string) => void,
   *   onExportJson: () => void,
   *   onImportJson: (file: File) => void,
   *   onToggleGrid: () => void,
   *   onClearBoard: () => void,
   * }} deps
   */
  constructor(container, modalRoot, deps) {
    this.container = container;
    this.modalRoot = modalRoot;
    this.deps = deps;

    this._menuOpen = false;
    this._modalOpen = false;
    this._peerCount = 1;
    this._status = 'connecting';

    this._build();
    this._bindEvents();
    this.sync();
  }

  isModalOpen() {
    return this._modalOpen;
  }

  _build() {
    this.container.innerHTML = '';

    // Left pill: Brand + Room chip
    const leftPill = document.createElement('div');
    leftPill.className = 'ui-pill';

    const brand = document.createElement('span');
    brand.className = 'brand-mark';
    brand.innerHTML = `<span class="brand-dot"></span><span class="brand-name">nanoboard</span>`;

    this._roomBtn = document.createElement('button');
    this._roomBtn.type = 'button';
    this._roomBtn.className = 'room-chip';
    this._roomBtn.title = 'Switch or create room';
    this._roomBtn.addEventListener('click', () => this._openRoomModal());

    leftPill.appendChild(brand);
    leftPill.appendChild(this._roomBtn);

    // Right pill: Peer status + Copy link + Overflow menu
    const rightPill = document.createElement('div');
    rightPill.className = 'ui-pill';

    this._peerBadge = document.createElement('span');
    this._peerBadge.className = 'peer-badge';
    this._peerBadge.title = 'People in this room';
    this._statusDot = document.createElement('span');
    this._statusDot.className = 'status-dot connecting';
    this._peerText = document.createElement('span');
    this._peerBadge.appendChild(this._statusDot);
    this._peerBadge.appendChild(this._peerText);

    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'icon-btn';
    copyBtn.style.height = '28px';
    copyBtn.title = 'Copy room invite link';
    copyBtn.innerHTML = `${ICONS.link}<span class="copy-label">Share</span>`;
    copyBtn.addEventListener('click', () => this._copyInviteLink());

    const menuWrap = document.createElement('div');
    menuWrap.className = 'menu-wrap';

    this._menuBtn = document.createElement('button');
    this._menuBtn.type = 'button';
    this._menuBtn.className = 'icon-btn';
    this._menuBtn.style.height = '28px';
    this._menuBtn.title = 'Board menu';
    this._menuBtn.setAttribute('aria-label', 'Board menu');
    this._menuBtn.innerHTML = ICONS.menu;
    this._menuBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      this._toggleMenu();
    });

    this._menuEl = document.createElement('div');
    this._menuEl.className = 'dropdown-menu hidden';

    // Hidden file input for JSON import
    this._fileInput = document.createElement('input');
    this._fileInput.type = 'file';
    this._fileInput.accept = '.json,application/json';
    this._fileInput.className = 'hidden';
    this._fileInput.addEventListener('change', () => {
      const file = this._fileInput.files?.[0];
      if (file) {
        this.deps.onImportJson(file);
        this._fileInput.value = '';
      }
    });

    menuWrap.appendChild(this._menuBtn);
    menuWrap.appendChild(this._menuEl);
    menuWrap.appendChild(this._fileInput);

    rightPill.appendChild(this._peerBadge);
    rightPill.appendChild(copyBtn);
    rightPill.appendChild(menuWrap);

    this.container.appendChild(leftPill);
    this.container.appendChild(rightPill);

    document.addEventListener('click', (e) => {
      if (this._menuOpen && !menuWrap.contains(/** @type {Node} */ (e.target))) {
        this._closeMenu();
      }
    });
  }

  _bindEvents() {
    this.deps.bus.on('peers:change', ({ count }) => {
      this._peerCount = count;
      this.sync();
    });
    this.deps.bus.on('sync:status', ({ status }) => {
      this._status = status;
      this.sync();
    });
    this.deps.bus.on('room:change', () => this.sync());
  }

  sync() {
    this._roomBtn.textContent = `#${this.deps.getRoomId()}`;
    this._statusDot.className = `status-dot ${this._status}`;
    this._peerText.textContent = `${this._peerCount}`;
    const statusLabel =
      this._status === 'online'
        ? 'Connected (Live · E2EE)'
        : this._status === 'connecting'
          ? 'Connecting…'
          : 'Offline (local only)';
    this._peerBadge.title = `${statusLabel} · ${this._peerCount} online`;
  }

  async _copyInviteLink() {
    const url = window.location.href;
    try {
      await navigator.clipboard.writeText(url);
      showToast('Room invite link copied!');
    } catch {
      prompt('Copy this room link to collaborate:', url);
    }
  }

  _toggleMenu() {
    if (this._menuOpen) {
      this._closeMenu();
    } else {
      this._renderMenuItems();
      this._menuEl.classList.remove('hidden');
      this._menuOpen = true;
    }
  }

  _closeMenu() {
    this._menuEl.classList.add('hidden');
    this._menuOpen = false;
  }

  _renderMenuItems() {
    const gridOn = this.deps.getShowGrid();
    this._menuEl.innerHTML = '';

    const addItem = (label, hint, onClick, isDanger = false) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `dropdown-item${isDanger ? ' danger' : ''}`;
      btn.innerHTML = `<span>${label}</span>${hint ? `<span class="kbd-hint">${hint}</span>` : ''}`;
      btn.addEventListener('click', () => {
        this._closeMenu();
        onClick();
      });
      this._menuEl.appendChild(btn);
    };

    const addSep = () => {
      const sep = document.createElement('div');
      sep.className = 'dropdown-sep';
      this._menuEl.appendChild(sep);
    };

    addItem('New random room', '', () => this.deps.onSwitchRoom(generateRoomId()));
    addItem('Join / switch room…', '', () => this._openRoomModal());
    addSep();
    addItem(gridOn ? 'Hide dot grid' : 'Show dot grid', '', () => this.deps.onToggleGrid());
    addItem('Export board (.json)', '', () => this.deps.onExportJson());
    addItem('Import board (.json)', '', () => this._fileInput.click());
    addItem('Keyboard shortcuts', '?', () => this._openShortcutsModal());
    addSep();
    addItem('Clear board', '', () => {
      if (confirm('Clear all strokes and LaTeX from this board? (You can Undo)')) {
        this.deps.onClearBoard();
      }
    }, true);
  }

  _openRoomModal() {
    this._modalOpen = true;
    this.modalRoot.classList.remove('hidden');
    this.modalRoot.innerHTML = `
      <div class="modal-card">
        <h2>Join or create a room</h2>
        <p>Anyone with the same room code or share link collaborates live in real time.</p>
        <input type="text" class="modal-input" id="room-input" value="${this.deps.getRoomId()}" placeholder="e.g. calc-101" autocomplete="off" spellcheck="false">
        <div class="modal-actions">
          <button type="button" class="btn-secondary" id="room-random">Random</button>
          <button type="button" class="btn-secondary" id="room-cancel">Cancel</button>
          <button type="button" class="btn-primary" id="room-join">Join room</button>
        </div>
      </div>
    `;

    const input = /** @type {HTMLInputElement} */ (this.modalRoot.querySelector('#room-input'));
    const close = () => this._closeModal();

    const submit = () => {
      const slug = sanitizeRoomId(input.value);
      if (!slug) {
        showToast('Enter a valid room name');
        return;
      }
      close();
      this.deps.onSwitchRoom(slug);
    };

    this.modalRoot.querySelector('#room-random').addEventListener('click', () => {
      input.value = generateRoomId();
      input.focus();
      input.select();
    });
    this.modalRoot.querySelector('#room-cancel').addEventListener('click', close);
    this.modalRoot.querySelector('#room-join').addEventListener('click', submit);
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') submit();
      else if (e.key === 'Escape') close();
    });
    this.modalRoot.onclick = (e) => {
      if (e.target === this.modalRoot) close();
    };

    requestAnimationFrame(() => {
      input.focus();
      input.select();
    });
  }

  _openShortcutsModal() {
    this._modalOpen = true;
    this.modalRoot.classList.remove('hidden');
    this.modalRoot.innerHTML = `
      <div class="modal-card">
        <h2>Shortcuts &amp; Gestures</h2>
        <div class="shortcuts-grid">
          <span>Pen / Math Ink / Eraser / LaTeX / Select / Pan</span><span class="kbd-hint">P / M / E / L / V / H</span>
          <span>Place / Clear active Math Ink</span><span class="kbd-hint">Enter / Esc</span>
          <span>Toggle Whiteboard / Blackboard</span><span class="kbd-hint">B</span>
          <span>Undo / Redo</span><span class="kbd-hint">Ctrl+Z / Ctrl+Shift+Z</span>
          <span>Edit existing LaTeX</span><span class="kbd-hint">Double-click / tap</span>
          <span>Temporary Pan</span><span class="kbd-hint">Space + drag</span>
          <span>Zoom / Pinch</span><span class="kbd-hint">Scroll / 2 fingers</span>
          <span>Reset view</span><span class="kbd-hint">0</span>
          <span>Delete selected</span><span class="kbd-hint">Del / Backspace</span>
        </div>
        <div class="modal-actions">
          <button type="button" class="btn-primary" id="shortcuts-close">Got it</button>
        </div>
      </div>
    `;
    const close = () => this._closeModal();
    this.modalRoot.querySelector('#shortcuts-close').addEventListener('click', close);
    this.modalRoot.onclick = (e) => {
      if (e.target === this.modalRoot) close();
    };
  }

  _closeModal() {
    this._modalOpen = false;
    this.modalRoot.classList.add('hidden');
    this.modalRoot.innerHTML = '';
    this.modalRoot.onclick = null;
  }
}
