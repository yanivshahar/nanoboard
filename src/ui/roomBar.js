import { isNotebookLayout } from '../model/notebook.js?v=17';
import { THEME_LABELS, nextTheme } from '../model/palette.js?v=14';
import {
  INK_MODEL_CACHE_NAME,
  INK_MODELS,
  formatModelSize,
  getInkModel,
} from '../ink/models.js?v=1';
import { showToast } from './toast.js';

const REPO_URL = 'https://github.com/yanivshahar/nanoboard';

const ICONS = {
  github: `<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">  <path d="M12 2C6.477 2 2 6.484 2 12.017c0 4.425 2.865 8.18 6.839 9.504.5.092.682-.217.682-.483 0-.237-.008-.868-.013-1.703-2.782.605-3.369-1.343-3.369-1.343-.454-1.158-1.11-1.466-1.11-1.466-.908-.62.069-.608.069-.608 1.003.07 1.53 1.032 1.53 1.032.892 1.53 2.341 1.088 2.91.832.092-.647.35-1.088.636-1.338-2.22-.253-4.555-1.113-4.555-4.951 0-1.093.39-1.988 1.029-2.688-.103-.253-.446-1.272.098-2.65 0 0 .84-.27 2.75 1.026A9.564 9.564 0 0 1 12 6.844a9.59 9.59 0 0 1 2.504.337c1.909-1.296 2.747-1.027 2.747-1.027.546 1.379.202 2.398.1 2.651.64.7 1.028 1.595 1.028 2.688 0 3.848-2.339 4.695-4.566 4.943.359.309.678.92.678 1.855 0 1.338-.012 2.419-.012 2.747 0 .268.18.58.688.482A10.02 10.02 0 0 0 22 12.017C22 6.484 17.522 2 12 2Z"/></svg>`,
  whiteboard: `<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="m4.93 4.93 1.41 1.41"/><path d="m17.66 17.66 1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="m6.34 17.66-1.41 1.41"/><path d="m19.07 4.93-1.41 1.41"/></svg>`,
  yellow: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 3h12a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Z"/><path d="M8 8h8"/><path d="M8 12h8"/><path d="M8 16h5"/></svg>`,
  blackboard: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/></svg>`,
  paper: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z"/><path d="M14 2v6h6"/><path d="M8 13h8"/><path d="M8 17h5"/></svg>`,
  link: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>`,
  menu: `<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="5" r="1.5" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.5" fill="currentColor" stroke="none"/><circle cx="12" cy="19" r="1.5" fill="currentColor" stroke="none"/></svg>`,
};

/**
 * Generate a short readable random room slug like `math-k7p9x2ab`.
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
 * Top room bar: brand mark, room switcher, Paper settings popover (surface, pattern, layout),
 * share link, live peer count, and grouped overflow / export menu.
 */
export class RoomBarUI {
  /**
   * @param {HTMLElement} container
   * @param {HTMLElement} modalRoot
   * @param {{
   *   bus: ReturnType<import('../core/eventBus.js').createEventBus>,
   *   getRoomId: () => string,
   *   getTheme: () => import('../model/types.js').ThemeMode,
   *   getConfig: () => import('../model/types.js').BoardConfig,
   *   onSelectTheme: (theme: import('../model/types.js').ThemeMode) => void,
   *   onSelectPattern: (pattern: import('../model/types.js').PaperPattern) => void,
   *   onSelectLayout: (layout: import('../model/types.js').BoardLayout) => void,
   *   onSelectOrientation: (orientation: import('../model/types.js').PageOrientation) => void,
   *   onFitView: () => void,
   *   onSwitchRoom: (roomId: string) => void,
   *   onExportPdf: () => void,
   *   onExportLatex: () => void,
   *   onCopyLatex?: () => void,
   *   onExportJson: () => void,
   *   onImportJson: (file: File) => void,
   *   onClearBoard: () => void,
   *   getInkModelId?: () => string,
   *   getInkModelStatus?: () => { state: string, progress: number, modelId: string },
   *   onSelectInkModel?: (modelId: string) => void,
   * }} deps
   */
  constructor(container, modalRoot, deps) {
    this.container = container;
    this.modalRoot = modalRoot;
    this.deps = deps;

    this._menuOpen = false;
    this._paperOpen = false;
    this._modalOpen = false;
    /** @type {((e: KeyboardEvent) => void) | null} */
    this._modalKeyHandler = null;
    /** @type {HTMLElement | null} */
    this._lastFocusedEl = null;
    this._peerCount = 1;
    this._status = 'connecting';

    this._build();
    this._bindEvents();
    this.sync();
  }

  isModalOpen() {
    return this._modalOpen;
  }

  closeModal() {
    if (this._modalOpen) this._closeModal();
  }

  openShortcutsModal() {
    this._openShortcutsModal();
  }

  closePopovers() {
    let closed = false;
    if (this._menuOpen) {
      this._closeMenu();
      closed = true;
    }
    if (this._paperOpen) {
      this._closePaper();
      closed = true;
    }
    return closed;
  }

  _build() {
    this.container.innerHTML = '';

    // Left pill: Brand + Room chip
    const leftPill = document.createElement('div');
    leftPill.className = 'ui-pill';

    const brand = document.createElement('span');
    brand.className = 'brand-mark';
    brand.innerHTML = `<span class="brand-dot" aria-hidden="true"></span><span class="brand-name">nanoboard</span>`;

    this._roomBtn = document.createElement('button');
    this._roomBtn.type = 'button';
    this._roomBtn.className = 'room-chip';
    this._roomBtn.title = 'Switch or create room';
    this._roomBtn.addEventListener('click', () => {
      this.closePopovers();
      this._openRoomModal();
    });

    leftPill.appendChild(brand);
    leftPill.appendChild(this._roomBtn);

    // Right pill: Peer status + Paper settings + Share + Overflow menu
    const rightPill = document.createElement('div');
    rightPill.className = 'ui-pill';

    this._peerBadge = document.createElement('span');
    this._peerBadge.className = 'peer-badge';
    this._peerBadge.title = 'People in this room';
    this._statusDot = document.createElement('span');
    this._statusDot.className = 'status-dot connecting';
    this._statusDot.setAttribute('aria-hidden', 'true');
    this._peerText = document.createElement('span');
    this._peerBadge.appendChild(this._statusDot);
    this._peerBadge.appendChild(this._peerText);

    // Dedicated Surface toggle button (Whiteboard / Yellow Pad / Blackboard — local viewer preference)
    this._themeBtn = document.createElement('button');
    this._themeBtn.type = 'button';
    this._themeBtn.className = 'icon-btn';
    this._themeBtn.style.height = '28px';
    this._themeBtn.title = 'Cycle surface (B)';
    this._themeBtn.setAttribute('aria-label', 'Cycle board surface');
    this._themeBtn.addEventListener('click', () => {
      this.closePopovers();
      this.deps.onToggleTheme?.();
    });

    // Paper settings button (popover anchored to rightPill so it aligns cleanly on 320px-1440px screens)
    this._paperBtn = document.createElement('button');
    this._paperBtn.type = 'button';
    this._paperBtn.className = 'icon-btn';
    this._paperBtn.style.height = '28px';
    this._paperBtn.title = 'Paper & Notebook settings';
    this._paperBtn.setAttribute('aria-label', 'Paper and notebook settings');
    this._paperBtn.setAttribute('aria-haspopup', 'true');
    this._paperBtn.setAttribute('aria-expanded', 'false');
    this._paperBtn.setAttribute('aria-controls', 'paper-popover');
    this._paperBtn.innerHTML = `${ICONS.paper}<span class="paper-label">Paper</span>`;
    this._paperBtn.addEventListener('click', () => this._togglePaper());

    this._paperEl = document.createElement('div');
    this._paperEl.id = 'paper-popover';
    this._paperEl.className = 'paper-popover hidden';
    this._paperEl.setAttribute('role', 'region');
    this._paperEl.setAttribute('aria-label', 'Paper settings');

    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'icon-btn';
    copyBtn.style.height = '28px';
    copyBtn.title = 'Copy room invite link';
    copyBtn.setAttribute('aria-label', 'Copy room invite link');
    copyBtn.innerHTML = `${ICONS.link}<span class="copy-label">Share</span>`;
    copyBtn.addEventListener('click', () => {
      this.closePopovers();
      this._copyInviteLink();
    });

    const menuWrap = document.createElement('div');
    menuWrap.className = 'menu-wrap';

    this._menuBtn = document.createElement('button');
    this._menuBtn.type = 'button';
    this._menuBtn.className = 'icon-btn';
    this._menuBtn.style.height = '28px';
    this._menuBtn.title = 'Board menu & export';
    this._menuBtn.setAttribute('aria-label', 'Board menu and export');
    this._menuBtn.setAttribute('aria-haspopup', 'true');
    this._menuBtn.setAttribute('aria-expanded', 'false');
    this._menuBtn.innerHTML = ICONS.menu;
    this._menuBtn.addEventListener('click', () => this._toggleMenu());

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
    rightPill.appendChild(this._themeBtn);
    rightPill.appendChild(this._paperBtn);
    rightPill.appendChild(copyBtn);
    rightPill.appendChild(menuWrap);
    rightPill.appendChild(this._paperEl);

    const github = document.createElement('a');
    github.id = 'github-link';
    github.href = REPO_URL;
    github.target = '_blank';
    github.rel = 'noopener noreferrer';
    github.title = 'View nanoboard on GitHub';
    github.setAttribute('aria-label', github.title);
    github.innerHTML = ICONS.github;

    this.container.append(leftPill, github, rightPill);

    document.addEventListener('click', (e) => {
      const target = /** @type {Node} */ (e.target);
      const path = typeof e.composedPath === 'function' ? e.composedPath() : [];
      if (this._menuOpen && !menuWrap.contains(target) && !path.includes(menuWrap)) {
        this._closeMenu();
      }
      if (
        this._paperOpen &&
        !this._paperBtn.contains(target) &&
        !this._paperEl.contains(target) &&
        !path.includes(this._paperBtn) &&
        !path.includes(this._paperEl)
      ) {
        this._closePaper();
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
    this.deps.bus.on('theme:change', () => {
      this._syncThemeButton();
    });
    this.deps.bus.on('config:change', () => {
      this._syncPaperButton();
      if (this._paperOpen) this._renderPaperPopover();
    });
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
    const fullLabel = `${statusLabel} · ${this._peerCount} online`;
    this._peerBadge.title = fullLabel;
    this._peerBadge.setAttribute('aria-label', fullLabel);
    this._syncThemeButton();
    this._syncPaperButton();
  }

  _syncThemeButton() {
    const theme = this.deps.getTheme();
    const upcoming = nextTheme(theme);
    const label = `Surface: ${THEME_LABELS[theme]} — switch to ${THEME_LABELS[upcoming]}`;
    this._themeBtn.innerHTML = ICONS[theme] || ICONS.whiteboard;
    this._themeBtn.title = `${label} (B)`;
    this._themeBtn.setAttribute('aria-label', label);
  }

  _syncPaperButton() {
    const cfg = this.deps.getConfig();
    const labelEl = this._paperBtn.querySelector('.paper-label');
    if (labelEl) {
      labelEl.textContent = isNotebookLayout(cfg.layout) ? cfg.layout.toUpperCase() : 'Paper';
    }
    this._paperBtn.classList.toggle('is-active', this._paperOpen || isNotebookLayout(cfg.layout));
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

  _togglePaper() {
    if (this._paperOpen) {
      this._closePaper();
    } else {
      this._closeMenu();
      this._renderPaperPopover();
      this._paperEl.classList.remove('hidden');
      this._paperBtn.setAttribute('aria-expanded', 'true');
      this._paperOpen = true;
      this._syncPaperButton();
    }
  }

  _closePaper() {
    if (!this._paperOpen) return;
    this._paperEl.classList.add('hidden');
    this._paperBtn.setAttribute('aria-expanded', 'false');
    this._paperOpen = false;
    this._syncPaperButton();
  }

  _renderPaperPopover() {
    const cfg = this.deps.getConfig();
    this._paperEl.innerHTML = '';

    const buildGroup = (title, shortcut, options, currentVal, onSelect) => {
      const section = document.createElement('div');
      section.className = 'paper-section';

      const head = document.createElement('div');
      head.className = 'paper-section-head';
      head.innerHTML = `<span>${title}</span>${shortcut ? `<span class="kbd-hint">${shortcut}</span>` : ''}`;

      const seg = document.createElement('div');
      seg.className = `seg-control${options.length === 2 ? ' seg-2' : ''}`;
      seg.setAttribute('role', 'group');
      seg.setAttribute('aria-label', title);

      for (const opt of options) {
        const btn = document.createElement('button');
        btn.type = 'button';
        const active = opt.value === currentVal;
        btn.className = `seg-btn${active ? ' is-active' : ''}`;
        btn.setAttribute('aria-pressed', active ? 'true' : 'false');
        if (opt.title) btn.title = opt.title;
        btn.dataset.value = opt.value;
        btn.innerHTML = `${opt.dot ? `<span class="surface-dot" style="background:${opt.dot}" aria-hidden="true"></span>` : ''}<span>${opt.label}</span>`;
        btn.addEventListener('click', () => onSelect(opt.value));
        seg.appendChild(btn);
      }

      section.appendChild(head);
      section.appendChild(seg);
      return section;
    };

    this._paperEl.appendChild(
      buildGroup(
        'Pattern',
        'G',
        [
          { value: 'blank', label: 'Blank' },
          { value: 'dotted', label: 'Dotted' },
          { value: 'lines', label: 'Lined' },
        ],
        cfg.pattern,
        (val) => this.deps.onSelectPattern(val)
      )
    );

    this._paperEl.appendChild(
      buildGroup(
        'Layout',
        '',
        [
          { value: 'infinite', label: 'Infinite' },
          { value: 'a4', label: 'A4' },
          { value: 'a5', label: 'A5' },
        ],
        cfg.layout,
        (val) => this.deps.onSelectLayout(val)
      )
    );

    if (isNotebookLayout(cfg.layout)) {
      this._paperEl.appendChild(
        buildGroup(
          'Orientation',
          '',
          [
            { value: 'portrait', label: 'Portrait' },
            { value: 'landscape', label: 'Landscape' },
          ],
          cfg.orientation || 'portrait',
          (val) => this.deps.onSelectOrientation(val)
        )
      );

      const footer = document.createElement('div');
      footer.className = 'paper-footer';
      const orientLabel = cfg.orientation === 'landscape' ? 'Landscape' : 'Portrait';
      const label = `${cfg.pageCount} ${cfg.pageCount === 1 ? 'page' : 'pages'} · ${cfg.layout.toUpperCase()} ${orientLabel}`;
      const info = document.createElement('span');
      info.textContent = label;

      const fitBtn = document.createElement('button');
      fitBtn.type = 'button';
      fitBtn.className = 'paper-fit-btn';
      fitBtn.textContent = 'Fit page';
      fitBtn.title = 'Fit page to view (0)';
      fitBtn.addEventListener('click', () => {
        this._closePaper();
        this.deps.onFitView();
      });

      footer.appendChild(info);
      footer.appendChild(fitBtn);
      this._paperEl.appendChild(footer);
    }
  }

  _toggleMenu() {
    if (this._menuOpen) {
      this._closeMenu();
    } else {
      this._closePaper();
      this._renderMenuItems();
      this._menuEl.classList.remove('hidden');
      this._menuBtn.setAttribute('aria-expanded', 'true');
      this._menuOpen = true;
    }
  }

  _closeMenu() {
    if (!this._menuOpen) return;
    this._menuEl.classList.add('hidden');
    this._menuBtn.setAttribute('aria-expanded', 'false');
    this._menuOpen = false;
  }

  _renderMenuItems() {
    this._menuEl.innerHTML = '';

    const addSectionLabel = (text) => {
      const el = document.createElement('div');
      el.className = 'dropdown-section-label';
      el.textContent = text;
      this._menuEl.appendChild(el);
    };

    const addItem = (label, hint, onClick, isDanger = false, extraClass = '') => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `dropdown-item${isDanger ? ' danger' : ''}${extraClass ? ` ${extraClass}` : ''}`;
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

    addSectionLabel('Export');
    addItem('Export PDF (Print)', '.pdf', () => this.deps.onExportPdf());
    addItem('Export LaTeX', '.tex', () => this.deps.onExportLatex());
    if (this.deps.onCopyLatex) {
      addItem('Copy LaTeX source', 'clipboard', () => this.deps.onCopyLatex());
    }
    addItem('Export board data', '.json', () => this.deps.onExportJson());
    addSep();
    addItem('Import board data', '.json', () => this._fileInput.click());
    addSep();
    addItem('New random room', '', () => this.deps.onSwitchRoom(generateRoomId()));
    addItem('Join / switch room…', '', () => this._openRoomModal());
    if (this.deps.onToggleCompactToolbar) {
      const compact = Boolean(this.deps.getCompactToolbar?.());
      addItem('Compact toolbar', compact ? 'On' : 'Off', () => this.deps.onToggleCompactToolbar(), false, 'desktop-only-item');
    }
    if (this.deps.onSelectInkModel) {
      const activeModel = getInkModel(this.deps.getInkModelId?.());
      addItem(
        'Math Ink model…',
        `${activeModel.shortLabel} · ${formatModelSize(activeModel.sizeBytes)}`,
        () => this._openMathInkModelModal()
      );
    }
    addItem('Keyboard shortcuts', '?', () => this._openShortcutsModal());
    addItem('About nanoboard', '', () => this._openAboutModal());
    addSep();
    addItem(
      'Clear board',
      '',
      () => {
        if (confirm('Clear all strokes and LaTeX from this board? (You can Undo)')) {
          this.deps.onClearBoard();
        }
      },
      true
    );
  }

  /** @param {string} headingId */
  _openModalShell(headingId) {
    this._lastFocusedEl = /** @type {HTMLElement | null} */ (document.activeElement);
    this._modalOpen = true;
    this.modalRoot.setAttribute('aria-labelledby', headingId);
    this.modalRoot.classList.remove('hidden');
    if (this._modalKeyHandler) {
      document.removeEventListener('keydown', this._modalKeyHandler);
    }
    this._modalKeyHandler = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        this._closeModal();
      }
    };
    document.addEventListener('keydown', this._modalKeyHandler);
  }

  _openRoomModal() {
    this._openModalShell('room-modal-title');
    this.modalRoot.innerHTML = `
      <div class="modal-card">
        <h2 id="room-modal-title">Join or create a room</h2>
        <p>Anyone with the same room code or share link collaborates live in real time.</p>
        <input type="text" class="modal-input" id="room-input" placeholder="e.g. calc-101" autocomplete="off" spellcheck="false">
        <div class="modal-actions">
          <button type="button" class="btn-secondary" id="room-random">Random</button>
          <button type="button" class="btn-secondary" id="room-cancel">Cancel</button>
          <button type="button" class="btn-primary" id="room-join">Join room</button>
        </div>
      </div>
    `;

    const input = /** @type {HTMLInputElement} */ (this.modalRoot.querySelector('#room-input'));
    input.value = this.deps.getRoomId();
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
    });
    this.modalRoot.onclick = (e) => {
      if (e.target === this.modalRoot) close();
    };

    requestAnimationFrame(() => {
      input.focus();
      input.select();
    });
  }

  _openMathInkModelModal() {
    this._openModalShell('ink-model-modal-title');
    this.modalRoot.innerHTML = `
      <div class="modal-card ink-model-modal">
        <h2 id="ink-model-modal-title">Math Ink Model</h2>
        <p>Choose which local handwriting model runs on this device. Models download lazily only when Math Ink (<code>M</code>) is active and stay cached offline.</p>
        <div class="ink-model-list" id="ink-model-list" role="radiogroup" aria-label="Math Ink recognition models"></div>
        ${
          INK_MODELS.length === 1
            ? '<p class="ink-model-note">Additional model sizes will appear here as they become available.</p>'
            : ''
        }
        <div class="modal-actions ink-model-actions">
          <button type="button" class="btn-secondary hidden" id="ink-model-clear-cache">Clear offline cache</button>
          <button type="button" class="btn-primary" id="ink-model-done">Done</button>
        </div>
      </div>
    `;

    const listEl = /** @type {HTMLElement} */ (this.modalRoot.querySelector('#ink-model-list'));
    const clearCacheBtn = /** @type {HTMLButtonElement} */ (
      this.modalRoot.querySelector('#ink-model-clear-cache')
    );
    const doneBtn = /** @type {HTMLButtonElement} */ (this.modalRoot.querySelector('#ink-model-done'));

    /** @type {Set<string>} */
    const cachedPaths = new Set();

    const renderList = () => {
      const selectedId = getInkModel(this.deps.getInkModelId?.()).id;
      const status = this.deps.getInkModelStatus?.() || { state: 'idle', modelId: selectedId };
      listEl.innerHTML = '';

      for (const entry of INK_MODELS) {
        const isSelected = entry.id === selectedId;
        const isLoaded = isSelected && status.state === 'ready' && status.modelId === entry.id;
        const isLoading = isSelected && status.state === 'loading' && status.modelId === entry.id;
        const isCached = cachedPaths.has(entry.weightsPath);

        const card = document.createElement('button');
        card.type = 'button';
        card.className = `ink-model-card${isSelected ? ' is-active' : ''}`;
        card.setAttribute('role', 'radio');
        card.setAttribute('aria-checked', isSelected ? 'true' : 'false');
        card.dataset.modelId = entry.id;

        let stateLabel = isCached ? 'Cached offline' : 'Lazy download';
        if (isLoading) stateLabel = 'Loading…';
        else if (isLoaded) stateLabel = 'Loaded';
        else if (isSelected && isCached) stateLabel = 'Selected · Cached';
        else if (isSelected) stateLabel = 'Selected';

        card.innerHTML = `
          <div class="ink-model-card-head">
            <span class="ink-model-name">${this._escapeHtml(entry.name)}</span>
            <span class="ink-model-badges">
              <span class="ink-model-badge">${formatModelSize(entry.sizeBytes)}</span>
              <span class="ink-model-badge">${this._escapeHtml(entry.speedLabel)}</span>
              <span class="ink-model-badge ink-model-state${isSelected ? ' is-selected' : ''}">${stateLabel}</span>
            </span>
          </div>
          <span class="ink-model-summary">${this._escapeHtml(entry.summary)}</span>
        `;

        card.addEventListener('click', () => {
          this.deps.onSelectInkModel?.(entry.id);
          renderList();
        });
        listEl.appendChild(card);
      }
    };

    renderList();

    // Inspect Cache API asynchronously (0 network requests) so cached models show offline status.
    if (typeof caches !== 'undefined') {
      caches
        .open(INK_MODEL_CACHE_NAME)
        .then((cache) => cache.keys())
        .then((keys) => {
          if (!this._modalOpen) return;
          if (keys.length > 0) {
            clearCacheBtn.classList.remove('hidden');
            for (const req of keys) {
              let pathname = req.url;
              try {
                pathname = new URL(req.url).pathname;
              } catch {
                // Keep raw url fallback
              }
              for (const entry of INK_MODELS) {
                const cleanFile = entry.weightsPath.replace(/^\.\//, '');
                if (pathname.endsWith(`/${cleanFile}`) || pathname === cleanFile) {
                  cachedPaths.add(entry.weightsPath);
                }
              }
            }
            renderList();
          }
        })
        .catch(() => {});
    }

    clearCacheBtn.addEventListener('click', async () => {
      if (typeof caches === 'undefined') return;
      try {
        await caches.delete(INK_MODEL_CACHE_NAME);
        cachedPaths.clear();
        clearCacheBtn.classList.add('hidden');
        renderList();
        showToast('Cleared cached Math Ink models');
      } catch {
        showToast('Could not clear model cache');
      }
    });

    if (this._menuEl.contains(this._lastFocusedEl)) this._lastFocusedEl = this._menuBtn;
    const close = () => this._closeModal();
    doneBtn.addEventListener('click', close);
    this.modalRoot.onclick = (e) => {
      if (e.target === this.modalRoot) close();
    };
    requestAnimationFrame(() => doneBtn.focus());
  }

  _escapeHtml(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  _openAboutModal() {
    this._openModalShell('about-title');
    this.modalRoot.innerHTML = `
      <div class="modal-card">
        <h2 id="about-title">About nanoboard</h2>
        <p>A lightweight math whiteboard and blackboard for phones and computers. Share a room link to draw together, write equations by hand, or type LaTeX and see it rendered live.</p>
        <p><a href="${REPO_URL}" target="_blank" rel="noopener noreferrer">View on GitHub</a></p>
        <div class="modal-actions">
          <button type="button" class="btn-primary">Close</button>
        </div>
      </div>
    `;
    this._bindInfoModal();
  }

  _openShortcutsModal() {
    this._openModalShell('shortcuts-modal-title');
    this.modalRoot.innerHTML = `
      <div class="modal-card">
        <h2 id="shortcuts-modal-title">Shortcuts &amp; Gestures</h2>
        <div class="shortcuts-grid">
          <span>Pen / Math Ink / Eraser / LaTeX / Select / Pan</span><span class="kbd-hint">P / M / E / L / V / H</span>
          <span>Place / Clear active Math Ink</span><span class="kbd-hint">Enter / Esc</span>
          <span>Cycle Surface (White / Yellow / Dark)</span><span class="kbd-hint">B</span>
          <span>Cycle Pattern (Blank / Dotted / Lined)</span><span class="kbd-hint">G</span>
          <span>Previous / Next notebook page</span><span class="kbd-hint">PgUp / PgDn · Alt+↑/↓</span>
          <span>Undo / Redo</span><span class="kbd-hint">Ctrl+Z / Ctrl+Shift+Z</span>
          <span>Edit existing LaTeX</span><span class="kbd-hint">Double-click / tap</span>
          <span>Scroll pages (Notebook)</span><span class="kbd-hint">Scroll · Shift+Scroll</span>
          <span>Zoom (Notebook / Infinite)</span><span class="kbd-hint">Ctrl+Scroll / Scroll · 2 fingers</span>
          <span>Zoom in / out / Fit</span><span class="kbd-hint">+ / − / 0</span>
          <span>Temporary Pan</span><span class="kbd-hint">Space + drag</span>
          <span>Delete selected</span><span class="kbd-hint">Del / Backspace</span>
        </div>
        <div class="modal-actions">
          <button type="button" class="btn-primary">Got it</button>
        </div>
      </div>
    `;
    this._bindInfoModal();
  }

  _bindInfoModal() {
    if (this._menuEl.contains(this._lastFocusedEl)) this._lastFocusedEl = this._menuBtn;
    const close = () => this._closeModal();
    const closeBtn = /** @type {HTMLButtonElement} */ (this.modalRoot.querySelector('.btn-primary'));
    closeBtn.addEventListener('click', close);
    this.modalRoot.onclick = (e) => {
      if (e.target === this.modalRoot) close();
    };
    requestAnimationFrame(() => closeBtn.focus());
  }

  _closeModal() {
    this._modalOpen = false;
    if (this._modalKeyHandler) {
      document.removeEventListener('keydown', this._modalKeyHandler);
      this._modalKeyHandler = null;
    }
    this.modalRoot.classList.add('hidden');
    this.modalRoot.removeAttribute('aria-labelledby');
    this.modalRoot.innerHTML = '';
    this.modalRoot.onclick = null;
    if (this._lastFocusedEl && typeof this._lastFocusedEl.focus === 'function' && this._lastFocusedEl.isConnected) {
      this._lastFocusedEl.focus();
    }
    this._lastFocusedEl = null;
  }
}
