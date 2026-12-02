# MCP server

`packages/mcp` exposes the song open in the Spartito web app to an MCP client
such as opencode. It is a local Node process: the MCP transport runs over stdio
and/or HTTP, while the browser app connects to a WebSocket bridge on
`127.0.0.1:7331`.

The app must be open and connected. Without a bridge connection, tool calls
return an explanatory error.

## Tools

| Tool          | What it does                                                                                               |
| ------------- | ---------------------------------------------------------------------------------------------------------- |
| `get_song`    | Returns id, title, ChordPro source, layout settings and revision. Optionally includes the parsed document. |
| `update_song` | Updates the source and/or layout settings. Accepts `expectedRevision` to avoid overwriting newer edits.    |
| `list_songs`  | Lists the songs in the library with id, title and update time.                                             |
| `open_song`   | Opens a library song in the app and returns its state.                                                     |
| `export_pdf`  | Renders the open song with headless Chrome and writes an A4 PDF (default `out/<song>.pdf`).                |

## Setup

Requirements: Node.js 22.12 or newer.

```bash
npm ci
npm run mcp:build
```

Register the server in your MCP client. For opencode, the repository already
contains this entry in `opencode.json`:

```json
{
  "mcp": {
    "servers": {
      "spartito": {
        "type": "local",
        "command": ["node", "packages/mcp/dist/index.js"]
      }
    }
  }
}
```

After rebuilding the MCP server, run `/reload` in opencode so it starts the new
process. Config changes are picked up without restarting the client.

Then open Spartito and click **MCP** in the toolbar. The dot turns green when
the browser bridge is connected.

`get_song` and `open_song` return a revision hash. Pass it as
`expectedRevision` to `update_song`; a mismatch is rejected with the current
revision, so an agent can read again instead of overwriting a manual edit.

## PDF export

`export_pdf` needs Google Chrome or Chromium. It renders the page at
`SPARTITO_APP_URL` (default: `https://fedetamburlin.github.io/spartito`) with a
headless browser and writes the PDF to `SPARTITO_OUT_DIR` (default `out/`).

To export the code you are developing, point it at a local build:

```bash
npm run build
npm run preview -- --port 4173
```

Then set `SPARTITO_APP_URL=http://localhost:4173` in the environment that
launches the MCP server (for example in the `environment`/`env` section of your
MCP client configuration) and run `/reload` in opencode.

Environment variables:

| Variable               | Default                                    | Purpose                          |
| ---------------------- | ------------------------------------------ | -------------------------------- |
| `SPARTITO_APP_URL`     | `https://fedetamburlin.github.io/spartito` | App URL rendered by `export_pdf` |
| `SPARTITO_CHROME_PATH` | auto-detected                              | Chrome/Chromium binary           |
| `SPARTITO_OUT_DIR`     | `out/`                                     | PDF output folder                |
| `SPARTITO_BRIDGE_PORT` | `7331`                                     | Bridge and HTTP port             |

Only one MCP process can own the bridge port. The same process also exposes a
Streamable HTTP endpoint at `http://127.0.0.1:7331/mcp`.

## Troubleshooting

- **Red dot or connection refused**: the app is not open, the MCP server is not
  running, or another process owns the bridge port.
- **`spawn node ENOENT` / server failed to start**: Node is not on the PATH of
  the client process. Start the client from a shell where `node` is available,
  or point `command` at an absolute Node path.
- **Chrome not found**: install Chrome/Chromium or set `SPARTITO_CHROME_PATH`.
- **Safari**: Safari blocks `ws://localhost` from an HTTPS page. Run the app
  locally when using MCP.
- **Local network prompt**: Chrome/Edge may ask for local network access the
  first time; allow it.
- **Client shows no tools**: rebuild (`npm run mcp:build`) and run `/reload` in
  opencode.

The bridge binds to `127.0.0.1` and accepts connections only from local origins
or the configured `SPARTITO_APP_URL` origin.
