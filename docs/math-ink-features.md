# Math Ink — Feature Registry & Module Architecture

Concise source of truth for **every Math Ink feature**, its owner module(s), and invariants.
> **Rule:** Update this table and [tests/ink.test.js](../tests/ink.test.js) whenever a Math Ink feature is added, changed, or removed.

---

## 1. Feature Registry

| Feature | User Flow | Default / Storage | Owner Module(s) |
| :--- | :--- | :--- | :--- |
| **Live streaming recognition** | Select **Math Ink (`M`)** and write anywhere. Lazy Web Worker loads the 2.88 MB INT8 model only on first use (0 KB at startup). | Lazy Worker | [recognizer.js](../src/ink/recognizer.js), [worker.js](../src/ink/worker.js), [runtime.js](../src/ink/runtime.js) |
| **Honest tool-scoped cursors** | `Select (V)` shows move cursor; `Math Ink (M)` / `LaTeX (L)` show pointer on equations; `Pen` / `Pan` ignore equation pointer events; `Eraser` shows cell + danger hover. | Always ON | [toolRegistry.js](../src/tools/toolRegistry.js) (`dataset.tool`), [components.css](../styles/components.css) |
| **Drawn-size & anchor matching** | Committing measures unscaled `.katex-html` offscreen and scales (`0.4×–4.0×`) + centers over drawn ink (handles flat `-`/`=`). | Always ON | [geometry.js](../src/ink/geometry.js) (`computeCommittedPlacement`), [latexOverlay.js](../src/renderer/latexOverlay.js) (`measureNaturalSize`), [actions.js](../src/core/actions.js) |
| **`Auto` commit on new line / jump** | Start a new line below or jump far away → commits current equation (or append) automatically. Protects lone flat `-` fraction bars & aligned limits. | **ON** (`localStorage`: `nanoboard:v1:mathInkAutoCommit`); desktop inline, mobile bottom-right | [geometry.js](../src/ink/geometry.js) (`shouldAutoCommitNewStroke`), [liveStrip.js](../src/ink/liveStrip.js), [storage.js](../src/sync/storage.js) |
| **Append-only line continuation** | Draw off a committed equation's **right edge** → committed math stays solid (soft dashed halo), recognizer runs **only on new strokes**, preview shows muted prefix + bright new chunk, **fix chips show only the new chunk**. | Always ON | [geometry.js](../src/ink/geometry.js) (`findContinuationTarget`), [mathAst.js](../src/ink/mathAst.js) (`joinSpliceLatex`), [liveStrip.js](../src/ink/liveStrip.js) |
| **Modular Token Inspect & Splice** | **Single-tap** any committed equation in Math Ink → top bar shows tappable KaTeX token pills (pre-selected at tap X) + localized actions: **`+← Ink`**, **`Rewrite`**, **`Ink →+`** (chunk-scoped handwriting splice), **`⌫`** delete, and 1-tap symbols **`(` `)` `ẋ` `·` `−` `+`**. | Always ON | [mathAst.js](../src/ink/mathAst.js) (`tokenizeLatexTopLevel`, `applyTokenQuickAction`), [geometry.js](../src/ink/geometry.js) (`pickTokenIndexForTap`), [liveStrip.js](../src/ink/liveStrip.js) |
| **Post-commit quick-fix & Undo-last-chunk** | Right after placing/appending, chunk-only fix chips stay active for 1-tap swaps, and **`↩` / `Ctrl+Z`** pops **only that last chunk** back into live ghost ink (never explodes an old equation). | Always ON (local RAM LRU) | [sessionCache.js](../src/ink/sessionCache.js), [mathInkTool.js](../src/tools/mathInkTool.js) (`reopenLastChunkAsInk`) |
| **Double-tap raw LaTeX edit** | **Double-tap / double-click** any committed equation (or tap **`✎`**) to open `LatexEditorUI` directly without leaving Math Ink. | Always ON | [toolRegistry.js](../src/tools/toolRegistry.js), [mathInkTool.js](../src/tools/mathInkTool.js) (`cancelTapDot`) |
| **Scribble-through erase & Undoable Clear** | Zig-zag (`≥ 3` X reversals) over active ghost ink to erase strokes; **Clear (`✕`)** / **`Esc`** stashes strokes so 1-tap Undo restores them. | Always ON | [geometry.js](../src/ink/geometry.js) (`detectScribbleErase`), [mathInkTool.js](../src/tools/mathInkTool.js) |
| **Mid-equation pinch-zoom & Pan pause** | 2-finger pinch-zoom works mid-stroke; switching to **Pan (`H`)** pauses without committing; mobile shows bottom-left `− 100% +` zoom pill. | Always ON | [mathInkTool.js](../src/tools/mathInkTool.js), [liveStrip.js](../src/ink/liveStrip.js) |

---

## 2. State Machine & Module Map

`mathInkTool.js` runs an explicit 5-state machine (`mode.kind`):
- `idle` → ready to draw, append right-edge, or tap an equation
- `drawing` → standalone ghost-ink equation
- `inspecting` → `{ targetId, tokens, selectedIdx }` modular token bar
- `splicing` → unified `{ targetId, origin, prefix, suffix, anchor }` engine powering **append** (`suffix=''`), **replace**, **insert-before/after**, and **Undo-last-chunk**
- `quickfix` → `{ targetId }` post-commit chunk-only fix chips & Undo-last-chunk

```text
src/ink/
├── features.js      (pure) Strokes → 8-ch resampled Float32 features
├── runtime.js       (pure) NBIN v1 parser + INT8 BiGRU CTC forward pass
├── decoder.js       (pure) CTC greedy & top-K prefix beam search
├── mathAst.js       (pure) Sanitizer, syntax scorer, AST tokenizer, splice joiner, quick token actions
├── geometry.js      (pure) Bounds, auto-commit lanes, scale matching, append hysteresis, tap→token, scribble erase
├── sessionCache.js  (pure) Local RAM LRU (20 entries) for last chunk strokes & alternatives
├── worker.js        (worker) Lazy SHA-256 model loader + inference + syntax re-ranking
├── recognizer.js    (client) Lazy Worker client (latest-wins + generation cancel)
└── liveStrip.js     (UI) Docked 44px bar (live, splice context, token inspect), chunk chips, Auto & zoom pills
```

---

## 3. Invariants (Do Not Break)

1. **0 KB startup tax:** Never load `worker.js` or `model.bin` until Math Ink (`M`) activates.
2. **Committed math stays solid:** Drawing near or over a committed equation must **never** silently explode it into raw strokes; only explicit Undo (`↩`) re-opens the last chunk.
3. **Never store raw strokes in synced `LatexItem`:** Keep strokes out of `BoardState` / MQTT / `localStorage` (raw strokes bloat sync packets and hit the 5 MB quota).
4. **Chunk-only fix chips:** In `splicing` / `quickfix` modes, fix chips render `alt.chipDisplay` (only the new chunk), never the whole old equation.
5. **Non-oscillating hysteresis:** Right-edge append (`R ≤ 2.2h`, `V ≤ 0.55h`) stays strictly tighter than auto-commit (`R > 3.8h`, `V > 1.6h`).
6. **External/remote edit safety:** `state:change` invalidates stale cache entries, live-refreshes `inspecting` tokens, detaches `splicing` cleanly on external edits, and `actions.commitLatex` refuses to update deleted tombstones.
