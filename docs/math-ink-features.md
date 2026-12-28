# Math Ink — Feature Registry & Module Architecture

This document is the single source of truth for **every user-facing Math Ink feature**, which module owns it, and the engineering invariants that keep `nanoboard` slim, modular, and regression-free as we iterate.

> **Rule for future changes:** Whenever you add, change, or remove a Math Ink usability feature, update this registry and add/update a unit test in [tests/ink.test.js](../tests/ink.test.js).

---

## 1. Feature Registry

| Feature | How to Use | Default / Persistence | Owner Module(s) |
| :--- | :--- | :--- | :--- |
| **Live streaming recognition** | Select **Math Ink (`M`)** and write anywhere on the board. Live KaTeX streams in the docked top bar; 0 KB model loaded until first use. | Lazy Web Worker + 2.88 MB INT8 NBIN bundle | [recognizer.js](../src/ink/recognizer.js), [worker.js](../src/ink/worker.js), [runtime.js](../src/ink/runtime.js) |
| **Drawn-size & anchor matching** | Committing scales the KaTeX node to match your handwriting height/width (clamped `0.4×–4.0×`) and aligns it over your ink (compensating for `.latex-node` padding). | Always ON | [geometry.js](../src/ink/geometry.js) (`computeCommittedPlacement`), [latexOverlay.js](../src/renderer/latexOverlay.js) (`measureNaturalSize`), [actions.js](../src/core/actions.js) |
| **Auto-commit on new line / jump** | Start a new line below or jump far away → previous equation commits automatically while your new stroke starts line 2. Protects lone flat fraction bars (`-`) and aligned limits/denominators. | **ON** (`Auto` toggle persisted in `localStorage`: `nanoboard:v1:mathInkAutoCommit`) | [geometry.js](../src/ink/geometry.js) (`shouldAutoCommitNewStroke`), [liveStrip.js](../src/ink/liveStrip.js), [storage.js](../src/sync/storage.js) |
| **Continue / extend committed equations** | While idle in Math Ink, start drawing close to an existing equation: **re-hydrates** cached strokes in-place (if unedited & `≤ 420` pts) or **appends** (`existing + ' ' + new`) for long/older/edited equations. Shows soft dashed accent halo. | Always ON | [geometry.js](../src/ink/geometry.js) (`findContinuationTarget`, `transformCachedStrokes`), [sessionCache.js](../src/ink/sessionCache.js), [mathAst.js](../src/ink/mathAst.js) (`joinContinuationLatex`) |
| **Always-visible fix chips & post-commit quick-fix** | Top-3 syntax-ranked alternatives show right beneath the top bar while drawing **and** stay active right after manual commit for 1-tap in-place swaps. | Always ON | [worker.js](../src/ink/worker.js), [mathAst.js](../src/ink/mathAst.js) (`scoreLatexSyntax`), [liveStrip.js](../src/ink/liveStrip.js) |
| **Undo-back-to-ink** | Tap **Undo (`↩`)** or press `Ctrl+Z` right after placing/auto-committing an equation (when at 0 strokes) to pop it straight back into live ghost-ink strokes for stroke-level edits. | Always ON (only when equation was the latest local action) | [mathInkTool.js](../src/tools/mathInkTool.js) (`reopenCommittedAsInk`), [sessionCache.js](../src/ink/sessionCache.js) |
| **Double-tap any equation to edit** | Double-tap (mobile) or double-click (desktop) any committed LaTeX node without leaving Math Ink to open `LatexEditorUI` (raw LaTeX, quick chips, color, Delete). Stray tap dots are suppressed. | Always ON | [toolRegistry.js](../src/tools/toolRegistry.js), [mathInkTool.js](../src/tools/mathInkTool.js) (`cancelTapDot`) |
| **Scribble-through erase** | Zig-zag back-and-forth (`≥ 3` X reversals) over ghost-ink strokes to erase them without leaving Math Ink (zoom-invariant). | Always ON | [geometry.js](../src/ink/geometry.js) (`detectScribbleErase`) |
| **Undoable Clear** | Tapping **Clear (`✕`)** stashes strokes locally so a single tap on **Undo (`↩`)** restores them. | Always ON | [mathInkTool.js](../src/tools/mathInkTool.js) (`clearSession`) |
| **Mid-equation pinch-zoom & Pan pause** | 2-finger pinch-zoom works mid-equation without wiping ink; switching to **Pan (`H`)** pauses without committing; mobile shows bottom-left `− 100% +` zoom pill & bottom-right `Auto` pill. | Always ON | [mathInkTool.js](../src/tools/mathInkTool.js) (`onCancel`, `onDeactivate`), [liveStrip.js](../src/ink/liveStrip.js) |
| **Remote peer live preview** | Ephemeral draft LaTeX + matched scale broadcasts to peers in the room while you write. | Always ON | [syncEngine.js](../src/sync/syncEngine.js) (`sendLatexDraft`), [latexOverlay.js](../src/renderer/latexOverlay.js) (`setRemoteDraft`) |

---

## 2. Module Boundaries & Dependency Flow

All Math Ink logic lives inside `src/ink/` with strict separation between **pure testable logic** (zero DOM/network), **Worker inference**, **UI component**, and **thin tool orchestration**:

```text
src/ink/
├── features.js      (pure) Raw strokes → 8-ch resampled Float32 features (mirrors Python)
├── runtime.js       (pure) NBIN v1 parser + INT8-dequantized SubStrokeBiGRUCTC forward pass
├── decoder.js       (pure) CTC greedy & top-K prefix beam search
├── mathAst.js       (pure) KaTeX slot sanitizer, operator prettifier, syntax beam scorer, continuation join
├── geometry.js      (pure) Bounds, charH, auto-commit lanes, scale/anchor placement, continuation hysteresis, scribble erase
├── sessionCache.js  (pure) Ephemeral local LRU memory (20 nodes) for strokes & alternatives
├── worker.js        (worker) Lazy model loader (SHA-256 verified) + inference + syntax re-ranking
├── recognizer.js    (client) Lazy Web Worker client with latest-wins queue & generation cancel()
└── liveStrip.js     (UI) Docked 44px top bar, fix chips, mobile zoom pill, responsive Auto toggle

src/tools/
└── mathInkTool.js   (orchestrator) Connects pointer events to the modules above & tiny core hooks
```

### Core App Hooks (Kept Minimal by Design)
- [src/core/actions.js](../src/core/actions.js): `commitLatex` accepts optional `scale` and `wx`/`wy` on update, and refuses to update deleted tombstones.
- [src/renderer/latexOverlay.js](../src/renderer/latexOverlay.js): `measureNaturalSize`, `setHiddenId`, `setContinuationId`, `flashCommitted`, `getAllLatexBounds`.
- [src/tools/toolRegistry.js](../src/tools/toolRegistry.js): Unified double-tap / `dblclick` + `cancelTapDot?.()`.
- [src/sync/storage.js](../src/sync/storage.js): `loadMathInkAutoCommit` / `saveMathInkAutoCommit`.

---

## 3. Core Engineering Invariants (Do Not Break)

1. **0 KB startup tax:** Neither `model.bin` nor `worker.js` may be fetched until the user activates Math Ink (`M`).
2. **Never store raw strokes inside synced `LatexItem`:** Raw ink stays in `InkSessionCache` (local RAM only, max 20 entries, cleared on room switch) so E2EE MQTT packets and `localStorage` stay tiny.
3. **Non-oscillating hysteresis:** `findContinuationTarget` margins (`R ≤ 2.2h`, `V ≤ 0.65h`) MUST remain strictly tighter than `shouldAutoCommitNewStroke` (`R > 3.8h`, `V > 1.6h`) so a stroke cannot trigger auto-commit and immediately re-open the same node.
4. **512-point BiGRU ceiling:** Re-hydration is only permitted when `pointCount ≤ 420` (`REHYDRATE_POINT_BUDGET`); longer equations automatically switch to **append mode** (`prefix + ' ' + suffix`).
5. **Hide, never delete, while re-hydrating:** `latexOverlay.setHiddenId(id)` hides the committed node without mutating `BoardState` or `HistoryManager` until commit, so `Esc`/Cancel leaves the board untouched and commits create exactly 1 atomic undo step.
6. **External/remote edit safety:** Any `state:change` modifying or deleting a cached node invalidates its cache entry; if the currently re-hydrated node changes externally, `editingId` detaches and saves as a new node instead of overwriting a peer's edit or resurrecting a tombstone.
