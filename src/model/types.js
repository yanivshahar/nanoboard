/**
 * Shared JSDoc type definitions for nanoboard.
 * Using JSDoc types keeps the app zero-build while providing full editor IntelliSense.
 */

/** @typedef {'ink' | 'blue' | 'red' | 'green' | 'amber' | 'purple'} PaletteKey */
/** @typedef {'sm' | 'md' | 'lg'} StrokeSize */
/** @typedef {'whiteboard' | 'yellow' | 'blackboard'} ThemeMode */
/** @typedef {'blank' | 'dotted' | 'lines'} PaperPattern */
/** @typedef {'infinite' | 'a4' | 'a5'} BoardLayout */
/** @typedef {'portrait' | 'landscape'} PageOrientation */
/** @typedef {'math' | 'mixed'} LatexMode */

/**
 * Room-level document configuration (synced via LWW, separate from drawable BoardItems).
 * `updatedAt === 0` denotes an unconfigured room default (always yields to any configured peer).
 * @typedef {Object} BoardConfig
 * @property {BoardLayout} layout
 * @property {PageOrientation} orientation
 * @property {number} pageCount
 * @property {PaperPattern} pattern
 * @property {number} updatedAt
 * @property {string} updatedBy
 */

/**
 * Physical & world-space dimensions for a notebook paper format.
 * @typedef {Object} PageSpec
 * @property {'a4' | 'a5'} id
 * @property {string} label
 * @property {number} widthMm
 * @property {number} heightMm
 * @property {number} widthPx
 * @property {number} heightPx
 * @property {number} gapPx
 * @property {number} dotSpacingPx
 * @property {number} dotInsetPx
 * @property {number} lineSpacingPx
 * @property {number} topMarginPx
 * @property {number} bottomMarginPx
 * @property {number} marginRulePx
 * @property {number} pxPerMm
 */

/**
 * World-space bounding rectangle of a single notebook page.
 * @typedef {Object} PageRect
 * @property {number} index
 * @property {number} x
 * @property {number} y
 * @property {number} width
 * @property {number} height
 * @property {number} right
 * @property {number} bottom
 */

/**
 * @typedef {Object} BaseBoardItem
 * @property {string} id
 * @property {string} type
 * @property {number} updatedAt
 * @property {string} updatedBy
 * @property {boolean} deleted
 */

/**
 * @typedef {BaseBoardItem & {
 *   type: 'stroke',
 *   color: PaletteKey,
 *   size: StrokeSize,
 *   points: Array<[number, number, number]>
 * }} StrokeItem
 */

/**
 * @typedef {BaseBoardItem & {
 *   type: 'latex',
 *   x: number,
 *   y: number,
 *   content: string,
 *   mode: LatexMode,
 *   color: PaletteKey,
 *   scale: number,
 *   width?: number
 * }} LatexItem
 */

/** @typedef {StrokeItem | LatexItem} BoardItem */

/**
 * @typedef {Object} PeerPresence
 * @property {string} clientId
 * @property {string} name
 * @property {string} color
 * @property {number} lastSeen
 */

/**
 * @typedef {Object} ToolPointerEvent
 * @property {PointerEvent} originalEvent
 * @property {number} sx Screen X relative to stage
 * @property {number} sy Screen Y relative to stage
 * @property {number} wx World X
 * @property {number} wy World Y
 * @property {number} pressure Stylus/touch pressure (0..1)
 * @property {HTMLElement | null} latexEl Closest `.latex-node` element if any
 * @property {string | null} latexId Item ID of `.latex-node` if any
 * @property {boolean} isResizeHandle Whether target is `.latex-resize-handle`
 * @property {boolean} isWidthHandle Whether target is `.latex-width-handle`
 */

/**
 * @typedef {Object} Tool
 * @property {string} id
 * @property {string} label
 * @property {string} cursor
 * @property {string} [shortcut]
 * @property {(ev: ToolPointerEvent) => void} [onPointerDown]
 * @property {(ev: ToolPointerEvent) => void} [onPointerMove]
 * @property {(ev: ToolPointerEvent) => void} [onPointerUp]
 * @property {() => void} [onCancel]
 * @property {() => void} [onDeactivate]
 */

export {};
