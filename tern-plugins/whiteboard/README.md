# Whiteboard bridge (Tern plugin)

Lets a Pi agent running in a Tern pane open, read and edit Tern whiteboards (canvas blocks) through
`cx.whiteboard`, the same API Carly's `canvas_read` / `canvas_edit` tools use. A TSP program cannot call
window Lua, and `tern ctl canvas …` only drives the focused block's UI with simulated drags, so this
window-only plugin is the bridge.

```sh
tern plugin link tern-plugins/whiteboard     # undo: tern plugin unlink trebol-whiteboard
```

The agent's `whiteboard` tool links it for you with `op: "setup"`, and refuses every other op until
`tern plugin list --json` reports the plugin `ready`. Without it, `tern open` would simply show the
request file in a file block.

## Protocol

1. The program writes `<dir>/<id>.trebol-wb.json`: `{op: "list" | "open" | "read" | "edit", pane?, query?, edits?, how?, focus?}`.
   `<dir>` is `$XDG_RUNTIME_DIR/trebol-whiteboard-<user>` (else the OS temp dir), mode 0700.
2. It runs `tern open <that path>`. From a pane this reaches the window showing the pane with origin
   `cli`, routes first; `tern.route.open` claims only the `.trebol-wb.json` suffix and only for `cli`
   opens (a click or drop is never treated as a request), and returns `{handled = true}`.
3. The plugin removes the request, runs the op on the UI thread and writes `<id>.answer.json`
   (`{ok, value}` or `{ok: false, error}`), then `<id>.done`. The program polls for `.done`, so it never
   reads a half-written answer, and removes both.

`read` and `edit` are synchronous native calls, so their time does not count against the 50 ms window
Lua budget (only against its wall limit). `open` answers from the awaitable's callback. `edit` is one undo
step: when any edit fails, Tern applies none of them.

Not in `cx.whiteboard` (0.9.40) and therefore done by the tool itself: `look` uses the `/drawing` capture
(`ctl shot` cropped to the canvas pane, else the persisted document), and `undo`/`redo` focus the block and
send `ctl canvas key undo|redo`, then give focus back to the agent's pane.

Images: `cx.whiteboard` decodes PNG, JPEG, GIF and WebP only ("not an image the canvas reads" for SVG), although
Tern's own Insert image and paste rasterize SVG with resvg. The tool closes that gap on the program side: SVG
files and inline `svg` markup are rendered with `@resvg/resvg-js` to a private PNG at 2x, inserted at the SVG's
own size, and removed once Tern has copied the picture into the canvas assets.

Everything above the raw edit list — sticky notes, tables, charts, diagrams, free-space placement and the
verification after each edit — lives in the tool (`.pi/lib/tern/whiteboard.ts`, `whiteboard-compose.ts`), so the
plugin stays a thin, auditable bridge.
