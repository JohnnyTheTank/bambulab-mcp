# bambu-status-mcp

A small MCP server (stdio) for several Bambu Lab printers on the LAN: status, camera,
the file list of the SD card and the chamber light. It cannot start, pause, stop or
change a print.

It replaces running one `bambu-printer-mcp` instance per printer when that is all you
need: four tools instead of 74 per printer.

| Tool | What it does |
|---|---|
| `printer_status` | State, job, progress, layer, remaining time, temperatures, nozzle, filaments and errors. Without `printer` it reports all printers. `full: true` returns the raw report. |
| `camera_snapshot` | One JPEG from the printer's camera (A1 and P1 series, port 6000). |
| `list_files` | Files on the SD card with size and date, newest first. Without `folder` it lists the top level, `cache`, `model` and `timelapse`. |
| `set_light` | Switches the chamber light on or off. The only tool that changes anything. |

## Printers

The printers are listed in `~/.config/bambu-status-mcp/printers.json` (set
`BAMBU_PRINTERS_FILE` to use another file). Keep it private (`chmod 600`): it holds the
access codes.

```json
{
  "a1": {
    "host": "192.168.1.50",
    "serial": "SERIAL-NUMBER",
    "access_code": "ACCESS-CODE",
    "model": "A1",
    "note": "0.4 mm nozzle"
  }
}
```

`model` and `note` are optional and only shown to the assistant. The file is read on
every call, so a changed access code or IP address works at once. Adding or renaming a
printer needs a restart of the server.

## Run

```bash
npm install
```

```bash
npm test
```

`npm test` starts the server, prints the status of every printer, counts the files on
its SD card and saves one camera picture per printer. It does not switch the light.

Register it with your MCP client, for example in a project's `.mcp.json`:

```json
"bambu": { "type": "stdio", "command": "node", "args": ["/absolute/path/to/bambu-status-mcp/server.js"] }
```

## Limits

- After `set_light` the status report can show the old state for a few seconds.
- The printer uses a self-signed certificate, so TLS verification is off. Use it on a network you trust.
- X1, H2 and P2 printers stream their camera over RTSP instead; `camera_snapshot` does not support them.
