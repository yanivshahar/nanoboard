# nanoboard

Open it here: https://yanivshahar.github.io/nanoboard/

A quick shared whiteboard for scribbling math and typing LaTeX with someone else, right in the browser. No accounts, no setup, and it works on both phone and laptop.

Open a room link on two devices (or send it to a friend) and draw or type together. Flip between a whiteboard and a blackboard with `B`, tap anywhere with `L` (or `$`) to type LaTeX with live KaTeX preview, and switch a box to `Text + $` when you want normal notes mixed with inline math. Double-tap any equation to edit it, or use two fingers on mobile / scroll on desktop to pan and zoom around.

There's no backend server behind this. Rooms sync through public WebSocket relays with end-to-end encryption derived from the room link, and your board auto-saves locally in the browser (you can also export/import `.nanoboard.json` from the menu). Treat a room link like a private invite link — anyone who has it can join.

## Running and hacking on it

It's plain HTML, CSS, and ES modules (KaTeX is the only external library), so any static server works:

```bash
python -m http.server 8000
```

Visit `http://localhost:8000` for the board, or `http://localhost:8000/tests/test.html` for the unit tests.

```text
src/
├── core/      # eventBus, viewport, state, history, actions, id
├── model/     # JSDoc types, color palette, stroke geometry, LaTeX renderer
├── renderer/  # 2D canvas, KaTeX DOM overlay, remote cursors
├── tools/     # toolRegistry + pen, eraser, latex, select, pan
├── sync/      # transport interface, encrypted MQTT relay, BroadcastChannel, storage
└── ui/        # toolbar, room bar, floating LaTeX editor, toasts
```

Adding a new tool is one file in `src/tools/` registered in `src/main.js`. If you ever want to replace the public relays with your own backend, subclass `BaseTransport` in `src/sync/transport.js` and swap it into `src/main.js`.
