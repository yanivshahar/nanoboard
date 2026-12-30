# nanoboard

Open it here: https://yanivshahar.github.io/nanoboard/

A quick shared whiteboard and math notebook right in the browser. No accounts, no backend, and it works comfortably on both phone and laptop.

Open a room link on two devices (or send it to a friend) and write or draw together in real time.

- **Write math by hand (`M` — Math Ink):** Scribble equations and watch them turn into crisp KaTeX locally in your browser via a lightweight Web Worker (zero bytes loaded until you switch to Math Ink). Tap a suggestion chip to lock it in and keep writing right next to it to append, hold any equation box to move it, or double-tap to edit the raw LaTeX.
- **Type LaTeX anywhere (`L` or `$`):** Live KaTeX preview, plus a `Text + $` mode for normal notes mixed with inline math.
- **Surfaces, paper patterns & Notebook Mode:** Flip between Whiteboard, Yellow Pad, and Blackboard with `B` (defaults to your system theme and remembers your preference). Open **Paper** to pick Blank, Dotted, or Lined paper (`G`) or switch into multi-page **A4 / A5 Notebook Mode** (Portrait or Landscape) with wheel scrolling and page navigation.
- **Export anywhere:** Print clean multi-page **PDF**s, download or copy self-contained **LaTeX + TikZ (`.tex`)**, or save/load `.nanoboard.json` snapshots.
- **Private by link, no server:** Rooms sync over public WebSocket relays with end-to-end encryption derived from the room link, and boards auto-save locally in the browser. Treat a room link like a private invite link — anyone who has it can join.

## Running and hacking on it

It's plain HTML, CSS, and vanilla ES modules (KaTeX is the only external runtime library), so any static server works:

```bash
python -m http.server 8000
```

Visit `http://localhost:8000` for the board, or `http://localhost:8000/tests/test.html` for the browser test suite. From Node:

```bash
node --test tests/ink.test.js
node -e "import('./tests/core.test.js').then(m => m.runTests()).then(r => console.log(r.filter(x => x.pass).length + '/' + r.length))"
```

```text
src/
├── core/      # eventBus, viewport, state, history, actions, id
├── model/     # JSDoc types, color palette, stroke geometry, notebook specs, LaTeX renderer
├── ink/       # client-side Math Ink model, Web Worker runtime, decoder, AST & geometry helpers
├── export/    # self-contained .tex + TikZ exporter and multi-page print-to-PDF exporter
├── renderer/  # 2D canvas, KaTeX DOM overlay, remote cursors
├── tools/     # toolRegistry + pen, mathInk, eraser, latex, select, pan, shared nodeDrag
├── sync/      # transport interface, encrypted MQTT relay, BroadcastChannel, storage
└── ui/        # toolbar, room bar, page bar, floating LaTeX editor, toasts
```

Adding a new tool is one file in `src/tools/` registered in `src/main.js`. If you ever want to swap out the public relays for your own backend, subclass `BaseTransport` in `src/sync/transport.js` and wire it into `src/main.js`. For Math Ink internals and invariants, see [docs/math-ink-features.md](docs/math-ink-features.md).
