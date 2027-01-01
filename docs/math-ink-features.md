# Math Ink — Feature Registry & Module Architecture

Concise source of truth for **every Math Ink feature**, where it lives, and its non-negotiable invariants.
> **Rule:** Update this table and [tests/ink.test.js](../tests/ink.test.js) whenever a Math Ink feature is added, changed, or removed.

---

## 1. Feature Registry

| Feature | How It Works | Default / Storage | Owner Module(s) |
| :--- | :--- | :--- | :--- |
| **Live streaming recognition** | Select **Math Ink (`M`)** and write anywhere. Lazy Web Worker loads only the selected local offline model (`Stroke BiGRU · Small`, `2.9 MB` default) and its runtime on first use (0 KB at startup), verified by SHA-256 and cached offline in Cache API. | Lazy Worker + Cache API | [models.js](../src/ink/models.js), [recognizer.js](../src/ink/recognizer.js), [worker.js](../src/ink/worker.js), [runtimes/index.js](../src/ink/runtimes/index.js), [runtimes/bigruCtc.js](../src/ink/runtimes/bigruCtc.js) |
| **Lazy model selector (Settings)** | Overflow menu **`Math Ink model…`** modal lets users pick between registered local models/sizes, inspect offline cache status, and clear cached weights. Changing models while Math Ink is inactive saves to `localStorage` with **0 bytes downloaded**; switching while Math Ink is active hot-reloads in the Worker and re-recognizes live ink. | `localStorage`: `nanoboard:v1:mathInkModel` | [models.js](../src/ink/models.js), [storage.js](../src/sync/storage.js), [roomBar.js](../src/ui/roomBar.js), [recognizer.js](../src/ink/recognizer.js), [mathInkTool.js](../src/tools/mathInkTool.js) |
| **Matrix delimiters** | In previews and placed equations, scale matching parentheses, brackets, escaped braces and determinant bars around a matrix with `\left` and `\right`. Leave other grouping untouched. | Always ON | [mathAst.js](../src/ink/mathAst.js) |
| **Top preview** | The idle hint reads “Draw math…” on all devices. Starting a stroke shows no popup. Short equations keep the usual height. The preview grows up to 128px and scrolls only along overflowing axes, including on touchscreens. | Always ON | [components.css](../styles/components.css) |
| **Tool switching** | Leaving Math Ink for a drawing tool finishes recognition of the latest strokes once in the background. If placement fails, return to Math Ink and use Undo to recover the draft. Room changes cancel pending placement. | Always ON | [mathInkTool.js](../src/tools/mathInkTool.js) |
| **Guarded spatial stroke ordering** | Groups X-overlapping strokes into clusters, preserves draw order inside each cluster (`\frac`, `\sqrt`, `\sum_i^n`, `t`/`+`/`=`), sorts disjoint clusters L→R so retroactive `(`, late `\dot`, and middle rewrites align for CTC. Bails out on multi-row matrices. | Always ON (1-line hook in `worker.js`) | [geometry.js](../src/ink/geometry.js) (`orderStrokesSpatially`), [worker.js](../src/ink/worker.js) |
| **Honest tool-scoped cursors** | `Select (V)` shows move cursor; `Math Ink (M)` / `LaTeX (L)` show pointer on equations; `Pen` / `Pan` inherit canvas cursor (double-tap edit still works); `Eraser` shows cell + danger hover. | Always ON | [toolRegistry.js](../src/tools/toolRegistry.js) (`dataset.tool`), [components.css](../styles/components.css) |
| **Drawn-size & anchor matching** | Committing (and `✎` pre-commit edit) measures unscaled `.katex-html` offscreen and scales (`0.2×–8.0×`) + centers over drawn ink (matches height on wide 1-line equations, width on truly flat `-`/`=`). | Always ON | [geometry.js](../src/ink/geometry.js) (`computeCommittedPlacement`), [latexOverlay.js](../src/renderer/latexOverlay.js) (`measureNaturalSize`), [actions.js](../src/core/actions.js) |
| **`Auto` commit on new line / jump** | Start a new line below or jump far away → commits current equation (or append) automatically. Protects lone flat `-` fraction bars & aligned limits. | **ON** (`localStorage`: `nanoboard:v1:mathInkAutoCommit`); desktop inline, mobile bottom-right | [geometry.js](../src/ink/geometry.js) (`shouldAutoCommitNewStroke`), [liveStrip.js](../src/ink/liveStrip.js), [storage.js](../src/sync/storage.js) |
| **Append-only right-edge continuation** | Draw off a committed equation's **right edge** (accounts for `.latex-node` right padding, tall symbols, zoom, and auto-commit jumps) → committed math stays solid (dashed halo), recognizer runs **only on new strokes**, preview shows muted previous chunk + bright live slot, **fix chips show only the new chunk**. Append only to math, never mixed text notes. Read position, scale and color from the latest item when saving. | Always ON | [geometry.js](../src/ink/geometry.js) (`findContinuationTarget`), [mathAst.js](../src/ink/mathAst.js) (`joinContinuationLatex`, `extractNeighborContext`), [liveStrip.js](../src/ink/liveStrip.js) |
| **Top-3 fix chips (tap-to-lock) & KaTeX gate** | Keep the first three valid choices in ranked order, checking each distinct string once per result. Blank space beside the buttons passes touches to the board. Beam search (width 8) + syntax scoring + **real KaTeX validation** (`isValidKatex`) filters out unparseable beams, hides broken red suggestions, and disables `✓` / `Auto`-commit when invalid. **Tapping a chip while drawing locks/commits that choice in place** (while keeping the other chips tappable for instant swap & Undo-back-to-ink) so subsequent strokes append cleanly instead of re-recognizing and overwriting it. | Always ON | [worker.js](../src/ink/worker.js), [mathAst.js](../src/ink/mathAst.js) (`scoreLatexSyntax`, `filterValidAlternatives`), [latex.js](../src/model/latex.js) (`isValidKatex`), [mathInkTool.js](../src/tools/mathInkTool.js), [liveStrip.js](../src/ink/liveStrip.js) |
| **Honest Undo (`Ctrl+Z` / `↩`)** | Undo and Redo also work with Hebrew and other non-Latin keyboard layouts. While drawing: pops last ghost stroke (or restores cleared draft). Right after committing: runs **real `HistoryManager.undo()`** (so the commit actually disappears / append reverts cleanly — zero double-vision) **and** restores your strokes as live ghost ink. Further Undo pops strokes, then falls through to board Undo. Immediate Redo restores the placed equation and clears its unchanged ghost ink. After an editor save, Undo uses board history and cannot restore an earlier equation’s handwriting. | Always ON | [mathInkTool.js](../src/tools/mathInkTool.js) (`undoLastInkStroke`), [history.js](../src/core/history.js) |
| **Double-tap LaTeX edit** | **Double-tap / double-click** any committed equation (unified across mouse, trackpad, touch, stylus, and KaTeX `<svg>` glyphs — immune to `setPointerCapture` retargeting) or tap **`✎`** to open `LatexEditorUI` directly. The pencil waits for current recognition just like placement. Cancel, blank input and failed recognition preserve the draft and original equation. Escape closes only the editor. Saving an existing equation keeps its current position and scale. Double-tap cleanup removes only a dot from the first tap. | Always ON | [toolRegistry.js](../src/tools/toolRegistry.js), [mathInkTool.js](../src/tools/mathInkTool.js) (`cancelTapDot`) |
| **Tap-and-hold box move** | While idle in Math Ink, **press and hold (`170ms` mouse / `210ms` touch)** any committed equation box to drag it at 60fps with a calm translucent tint + `move` cursor (single Undo entry, gentle haptic, zero stray ink). Undo and Redo of a move change only position, preserving peer edits. Shared equation hit testing runs on pointer down and double-click. Erasing keeps its own continuous checks. Shared drag controller with `Select (V)`. | Always ON | [nodeDrag.js](../src/tools/nodeDrag.js), [mathInkTool.js](../src/tools/mathInkTool.js), [selectTool.js](../src/tools/selectTool.js), [latexOverlay.js](../src/renderer/latexOverlay.js) (`setDraggingId`) |
| **Scribble-through erase & Undoable Clear** | Zig-zag (`≥ 3` X reversals) over active ghost ink to erase strokes; **Clear (`✕`)** / **`Esc`** stashes strokes so 1-tap Undo restores them. | Always ON | [geometry.js](../src/ink/geometry.js) (`detectScribbleErase`), [mathInkTool.js](../src/tools/mathInkTool.js) |
| **Mid-equation pinch-zoom & Pan pause** | 2-finger pinch-zoom works mid-stroke; switching to **Pan (`H`)** pauses without committing; mobile shows bottom-left `− 100% +` zoom pill. Tapping the percentage fits the current notebook page or resets the infinite board view. | Always ON | [mathInkTool.js](../src/tools/mathInkTool.js), [liveStrip.js](../src/ink/liveStrip.js) |

---

## 2. 2-State Core & Module Map

`mathInkTool.js` uses a minimal **2-state machine** (`mode.kind`):
- `idle` — zero ghost ink on canvas (optional `lastCommit` ref drives post-commit 3 fix chips + honest Undo-back-to-ink)
- `drawing` — active ghost-ink strokes (`append: null` for a standalone equation, or `append: { targetId, prefix }` for right-edge continuation)

```text
src/ink/
├── models.js        (pure) Zero-weight catalog of selectable local models and sizes
├── runtimes/
│   ├── index.js     (lazy) Dynamic-import runtime dispatcher keyed by `manifest.arch.type`
│   └── bigruCtc.js  (pure) Default NBIN v1 runtime adapter & inference kernel
├── runtime.js       (compat) Thin re-export of `parseNbinBundle` / `runInference` from `runtimes/bigruCtc.js`
├── features.js      (pure) Strokes → 8-ch resampled Float32 features
├── decoder.js       (pure) CTC greedy & top-K prefix beam search
├── mathAst.js       (pure) Sanitizer, syntax scorer, KaTeX candidate adapter, chunk context helper, joiner
├── geometry.js      (pure) Bounds, auto-commit lanes, scale matching (0.2×–8×), append hysteresis, spatial ordering, scribble erase
├── worker.js        (worker) Architecture-agnostic lazy loader (Cache API + SHA-256) + runtime dispatch + sanitization
├── recognizer.js    (client) Lazy Worker client (latest-wins + generation cancel + lazy `setModel`)
└── liveStrip.js     (UI) Docked 44px bar (live + append context), top-3 fix chips, Auto & zoom pills

src/tools/
└── nodeDrag.js      (shared) 60fps LaTeX node drag controller (used by Select immediate move & Math Ink hold-to-move)
```

---

## 3. Invariants (Do Not Break)

1. **0 KB startup tax:** Never load `worker.js`, `runtimes/*`, or `model.bin` until Math Ink (`M`) activates. Selecting a model in Settings while Math Ink is idle must only persist `localStorage` and download 0 bytes.
2. **Committed math stays solid:** Drawing never overwrites or explodes an existing equation; right-edge drawing only ever appends.
3. **Never store raw strokes in synced `LatexItem`:** Keep strokes out of `BoardState` / MQTT / `localStorage`.
4. **Honest Undo (zero ghost-over-solid):** Restoring strokes on Undo right after commit MUST first run real `HistoryManager.undo()` so `BoardState` and canvas always agree.
5. **Chunk-only fix chips & neighbor context:** While appending, fix chips render `alt.chipDisplay` (new chunk only) and the preview shows only the immediately preceding muted chunk.
6. **Non-oscillating hysteresis:** Right-edge append (`R ≤ 2.4h`, `V ≤ 0.55h`) stays strictly tighter than auto-commit (`R > 3.8h`, `V > 1.6h`).
7. **Bit-for-bit `features.js` parity:** Any inference-time stroke reordering runs in the runtime adapter before `strokesToFeatures()`, never inside `features.js`.
8. **Never show or commit unparseable LaTeX:** Every Math Ink suggestion and commit is validated against KaTeX (`throwOnError: true`); malformed beams are dropped and `✓`/`Auto` refuse to commit invalid math.
