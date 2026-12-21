# bambu-status-mcp

A small MCP server (stdio) for several Bambu Lab printers on the LAN: status, camera,
the file list of the SD card, the chamber light, and slicing with Bambu Studio. It
cannot start, pause, stop or change a print, and it sends no file to a printer.

It replaces running one `bambu-printer-mcp` instance per printer when that is all you
need: five tools instead of 74 per printer.

| Tool | What it does |
|---|---|
| `printer_status` | State, job, progress, layer, remaining time, temperatures, nozzle, filaments and errors. Without `printer` it reports all printers. `full: true` returns the raw report. |
| `camera_snapshot` | One JPEG from the printer's camera (A1 and P1 series, port 6000). |
| `list_files` | Files on the SD card with size and date, newest first. Without `folder` it lists the top level, `cache`, `model` and `timelapse`. |
| `set_light` | Switches the chamber light on or off. The only tool that changes anything on a printer. |
| `slice_model` | Slices an STL, 3MF, STEP or OBJ for one printer with Bambu Studio and writes a `.gcode.3mf` next to it. Returns the presets used, print time and filament. |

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
    "note": "0.4 mm nozzle",
    "nozzle_mm": 0.4,
    "plate": "Textured PEI Plate"
  }
}
```

`model` and `note` are shown to the assistant. Slicing needs `model` as Bambu Studio
names it ("A1", "A1 mini", "P1S"). `nozzle_mm` is only used when the printer does not
answer, and `plate` sets the build plate to slice for (default: Textured PEI Plate). The file is read on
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
its SD card, slices a 20 mm cube for it and saves one camera picture per printer. It
does not switch the light.

Register it with your MCP client, for example in a project's `.mcp.json`:

```json
"bambu": { "type": "stdio", "command": "node", "args": ["/absolute/path/to/bambu-status-mcp/server.js"] }
```

## Slicing

`slice_model` runs the command line of Bambu Studio (macOS, `/Applications/BambuStudio.app`;
set `BAMBU_STUDIO_APP` for another place) with Bambu Studio's own presets and your saved
process and filament presets.

- The nozzle comes from the printer's live report, so a slice always fits the nozzle that is installed.
- Without `filament` it uses the spool loaded in the printer, without `process` the standard preset of that nozzle.
- `settings` changes single process or filament settings by their Bambu Studio key. After slicing, each one is checked against the settings in the result; an unknown key is an error.
- Bambu Studio's window opens a `.gcode.3mf` as a project and resets every setting the file does not list as changed. The command line leaves that list empty, so the tool fills it in (`different_settings_to_system`) and writes the plate type to the plate. Changed settings show in orange in the window. It still has to slice again there; the result should have the same filament weight.
- One filament and one plate per slice. For multi-colour prints use Bambu Studio's window.
- The command line caps acceleration below the preset's value (6000 mm/s² on the A1 and A1 mini).

## Limits

- After `set_light` the status report can show the old state for a few seconds.
- The printer uses a self-signed certificate, so TLS verification is off. Use it on a network you trust.
- X1, H2 and P2 printers stream their camera over RTSP instead; `camera_snapshot` does not support them.
