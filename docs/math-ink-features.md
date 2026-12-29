# Math Ink — Feature Registry & Module Architecture

Concise source of truth for **every Math Ink feature**, where it lives, and how to modify or remove it cleanly.
> **Rule:** Update this table and [tests/ink.test.js](../tests/ink.test.js) whenever a Math Ink feature is added, changed, or removed.

---

## 1. Feature Registry

| Feature | How It Works | Default / Storage | Owner Module(s) |
| :--- | :--- | :--- | :--- |
| **Live streaming recognition** | Select **Math Ink (`M`)** and write anywhere. Lazy Web Worker loads the 2.88 MB INT8 model only on first use (0 KB at startup). | Lazy Worker | [recognizer.js](../src/ink/recognizer.js), [worker.js](../src/ink/worker.js), [runtime.js](../src/ink/runtime.js) |
| **Guarded spatial stroke ordering** | Groups X-overlapping strokes into clusters, keeps draw order inside each cluster (`\frac`, `\sqrt`, `\sum_i^n`, `t`/`+`/`=`), sorts disjoint clusters L→R so retroactive `(`, late `\dot`, and middle rewrites align for CTC. Bails out on multi-row matrices. | Always ON (1-line hook in `worker.js`) | [geometry.js](../src/ink/geometry.js) (`orderStrokesSpatially`), [worker.js](../src/ink/worker.js) |
| **Honest tool-scoped cursors** | `Select (V)` shows move cursor; `Math Ink (M)` / `LaTeX (L)` show pointer on equations; `Pen` / `Pan` inherit canvas cursor (double-tap edit still works); `Eraser` shows cell + danger hover. | Always ON | [toolRegistry.js](../src/tools/toolRegistry.js) (`dataset.tool`), [components.css](../styles/components.css) |
| **Drawn-size & anchor matching** | Committing measures unscaled `.katex-html` offscreen and scales (`0.4×–4.0×`) + centers over drawn ink (handles flat `-`/`=`). | Always ON | [geometry.js](../src/ink/geometry.js) (`computeCommittedPlacement`), [latexOverlay.js](../src/renderer/latexOverlay.js) (`measureNaturalSize`), [actions.js](../src/core/actions.js) |
| **`Auto` commit on new line / jump** | Start a new line below or jump far away → commits current equation (or append) automatically. Protects lone flat `-` fraction bars & aligned limits. | **ON** (`localStorage`: `nanoboard:v1:mathInkAutoCommit`); desktop inline, mobile bottom-right | [geometry.js](../src/ink/geometry.js) (`shouldAutoCommitNewStroke`), [liveStrip.js](../src/ink/liveStrip.js), [storage.js](../src/sync/storage.js) |
| **Append-only line continuation** | Draw off a committed equation's **right edge** → committed math stays solid (dashed halo), recognizer runs **only on new strokes**, preview shows only the neighboring muted chunk + bright live slot, **fix chips show only the new chunk**. | Always ON | [geometry.js](../src/ink/geometry.js) (`findContinuationTarget`), [mathAst.js](../src/ink/mathAst.js) (`joinSpliceLatex`, `extractNeighborContext`), [liveStrip.js](../src/ink/liveStrip.js) |
| **Chunk Inspect (Tap → Draw)** | **Single-tap** any committed equation → top bar shows semantic math chunks (`+`/`-`/`=` terms, not 25 letters) with 3 minimal pills: **`+←`** (arm insert before), **`→+`** (arm insert after), **`⌫`** (delete). **Just start drawing** nearby to replace (or insert); drag far away to start a new equation; tap empty canvas or `✕` to close. | Always ON | [mathAst.js](../src/ink/mathAst.js) (`chunkLatexTerms`), [geometry.js](../src/ink/geometry.js) (`pickChunkIndexForTap`, `isFarOutsideInspectedNode`), [liveStrip.js](../src/ink/liveStrip.js) |
| **Post-commit quick-fix & Undo-last-chunk** | Right after placing/appending, chunk-only fix chips stay active for 1-tap swaps, and **`↩` / `Ctrl+Z`** pops **only that last chunk** back into live ghost ink. | Always ON (local RAM LRU) | [sessionCache.js](../src/ink/sessionCache.js), [mathInkTool.js](../src/tools/mathInkTool.js) (`reopenLastChunkAsInk`) |
| **Double-tap raw LaTeX edit** | **Double-tap / double-click** any committed equation (or tap **`✎`**) to open `LatexEditorUI` directly. | Always ON | [toolRegistry.js](../src/tools/toolRegistry.js), [mathInkTool.js](../src/tools/mathInkTool.js) (`cancelTapDot`) |
| **Scribble-through erase & Undoable Clear** | Zig-zag (`≥ 3` X reversals) over active ghost ink to erase strokes; **Clear (`✕`)** / **`Esc`** stashes strokes so 1-tap Undo restores them. | Always ON | [geometry.js](../src/ink/geometry.js) (`detectScribbleErase`), [mathInkTool.js](../src/tools/mathInkTool.js) |
| **Mid-equation pinch-zoom & Pan pause** | 2-finger pinch-zoom works mid-stroke; switching to **Pan (`H`)** pauses without committing; mobile shows bottom-left `− 100% +` zoom pill. | Always ON | [mathInkTool.js](../src/tools/mathInkTool.js), [liveStrip.js](../src/ink/liveStrip.js) |

---

## 2. State Machine & Module Map

`mathInkTool.js` runs an explicit 5-state machine (`mode.kind`):
- `idle` → ready to draw, append right-edge, or tap an equation
- `drawing` → standalone ghost-ink equation
- `inspecting` → `{ targetId, chunks, selectedIdx, armedAction }` semantic chunk bar (direct-draw transitions to `splicing`)
- `splicing` → unified `{ targetId, origin, prefix, suffix, anchor }` engine powering **append**, **replace**, **insert-before/after**, and **Undo-last-chunk**
- `quickfix` → `{ targetId }` post-commit chunk-only fix chips & Undo-last-chunk

```text
src/ink/
├── features.js      (pure) Strokes → 8-ch resampled Float32 features (bit-for-bit Python mirror)
├── runtime.js       (pure) NBIN v1 parser + INT8 BiGRU CTC forward pass
├── decoder.js       (pure) CTC greedy & top-K prefix beam search
├── mathAst.js       (pure) Sanitizer, syntax scorer, AST tokenizer, semantic chunker, neighbor context, splice joiner
├── geometry.js      (pure) Bounds, auto-commit lanes, scale matching, append hysteresis, tap→chunk, spatial ordering, scribble erase
├── sessionCache.js  (pure) Local RAM LRU (20 entries) for last chunk strokes & alternatives
├── worker.js        (worker) Lazy SHA-256 model loader + spatial ordering + inference + syntax re-ranking
├── recognizer.js    (client) Lazy Worker client (latest-wins + generation cancel)
└── liveStrip.js     (UI) Docked 44px bar (live, neighbor splice context, chunk inspect), chunk chips, Auto & zoom pills
```

---

## 3. Invariants (Do Not Break)

1. **0 KB startup tax:** Never load `worker.js` or `model.bin` until Math Ink (`M`) activates.
2. **Committed math stays solid:** Drawing near or over a committed equation must **never** silently explode it into raw strokes; only explicit Undo (`↩`) re-opens the last chunk.
3. **Never store raw strokes in synced `LatexItem`:** Keep strokes out of `BoardState` / MQTT / `localStorage`.
4. **Chunk-only fix chips & neighbor context:** In `splicing` / `quickfix` modes, fix chips render `alt.chipDisplay` (new chunk only) and the preview renders only neighboring chunks (`extractNeighborContext`).
5. **Non-oscillating hysteresis:** Right-edge append (`R ≤ 2.2h`, `V ≤ 0.55h`) stays strictly tighter than auto-commit (`R > 3.8h`, `V > 1.6h`).
6. **Bit-for-bit `features.js` parity:** Any inference-time stroke reordering happens in `worker.js` before `strokesToFeatures()`, never inside `features.js`.
7. **External/remote edit safety:** `state:change` invalidates stale cache entries, live-refreshes `inspecting` chunks, detaches `splicing` cleanly on external edits, and `actions.commitLatex` refuses to update deleted tombstones.
