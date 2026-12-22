# Bambu Lab MCP

**Ask your AI assistant what your Bambu Lab printers are doing, look through their cameras, and slice a model for the nozzle and filament that are really loaded. No cloud, no API key.**

Works with Claude Desktop, Claude Code, ChatGPT (desktop app), OpenAI Codex, Cursor, VS Code (Copilot), Windsurf, Cline, Gemini CLI, Zed and other MCP clients.

[![npm](https://img.shields.io/npm/v/bambulab-mcp-v2)](https://www.npmjs.com/package/bambulab-mcp-v2)
[![npm downloads](https://img.shields.io/npm/dm/bambulab-mcp-v2)](https://www.npmjs.com/package/bambulab-mcp-v2)
[![GitHub stars](https://img.shields.io/github/stars/JohnnyTheTank/bambulab-mcp-v2?style=flat)](https://github.com/JohnnyTheTank/bambulab-mcp-v2/stargazers)
[![MCP Registry](https://img.shields.io/badge/MCP_Registry-bambulab--mcp--v2-blue)](https://registry.modelcontextprotocol.io/v0/servers?search=io.github.JohnnyTheTank/bambulab-mcp-v2)
[![Node](https://img.shields.io/node/v/bambulab-mcp-v2)](https://nodejs.org)
[![License: MIT](https://img.shields.io/npm/l/bambulab-mcp-v2)](LICENSE)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/JohnnyTheTank/bambulab-mcp-v2/main/docs/images/dashboard-dark.png">
  <img alt="The printer dashboard in the chat: one card per printer with progress, temperatures, spools, AMS humidity and an error in plain words" src="https://raw.githubusercontent.com/JohnnyTheTank/bambulab-mcp-v2/main/docs/images/dashboard-light.png">
</picture>

<sub>The dashboard that opens in the chat (example data).</sub>

A local [MCP](https://modelcontextprotocol.io) server for Bambu Lab 3D printers on your network and [Bambu Studio](https://bambulab.com/en/download/studio) on your computer. One server for all your printers: it reads their live status over the LAN (job, progress, finish time, temperatures, AMS spools and humidity, HMS errors in plain words), takes camera pictures, lists the SD card and copies files such as timelapses from it, switches the chamber light, slices models with Bambu Studio's command line and its own presets, reads sliced `.gcode.3mf` files and opens them in Bambu Studio's window. In clients with MCP Apps a live printer dashboard opens in the chat.

**Safe by default.** Out of the box it can look but not act: pausing, stopping, uploading and starting prints exist only after you switch them on, and stopping a print, deleting a file or starting a print still needs your go-ahead. A print starts only when the file was sliced for that printer and nozzle and the right filament is loaded. Access codes never appear in a tool result.

## Is this for you?

- You have **one or more Bambu Lab printers** (A1, A1 mini, P1P, P1S, P2S, X1, X1C, X1E, H2D, H2S, H2C and newer) on your home network.
- You want to ask *"Is the print on the A1 done? How much PLA is left in the AMS?"* or *"Slice this STL for the A1 mini with 20 % infill"* in your AI assistant, instead of opening the app.
- You design parts with an AI (for example with [openscad-mcp-v2](https://github.com/JohnnyTheTank/openscad-mcp-v2)) and want the step from model to sliced file in the same chat.

Not a fit: printers outside your LAN (the server does not use the Bambu cloud), and painting colours onto a model (paint it in Bambu Studio, save the 3MF, and slice that here).

## What a session looks like

```
you: "What are my printers doing?"
 └─ printer_status ─► a1: RUNNING "bracket", 63 %, layer 88/140, done at 16:40 · a1mini: IDLE
you: "Show me the A1."
 └─ set_light (on, picture) ─► a picture of the print bed, and the light is off again
you: "Tell me when the first layer is done, with a picture."
 └─ wait_for_print (until_layer 2, snapshot) ─► layer 2 reached ─► a picture of the first layer
you: "Slice ~/models/hook.3mf for the A1 mini, PETG, 4 walls."
 └─ list_presets ─► slice_model ─► hook.gcode.3mf, 42 min, 11.8 g PETG HF, 0.6 mm nozzle
 └─ open_in_bambu_studio ─► the sliced plate in your Bambu Studio window
you: "Print it." (with BAMBU_ALLOW_PRINT)
 └─ upload_file ─► start_print ─► "Plate 1, 42 min, 11.8 g; PETG #000000 from AMS 1 slot 2. Is the plate clear?"
you: "Yes, go."
 └─ start_print (confirm) ─► a1mini starts hook.gcode.3mf
```

More to ask for:

- *"What does the error on the P2S mean, and what do I have to do?"*
- *"Slice sign.stl in white and letters.stl in black as one object."*
- *"Slice the table with PETG and use Support for PLA/PETG for the support interface."*
- *"Six of these hooks, 20 % bigger, lying on their back."*
- *"Slice only plate 2 of box.3mf, as I arranged it."*
- *"Copy the last timelapse to my Downloads folder."*
- *"The hook came off the plate. Slice it again with a brim, and remember that for tall PETG parts."*

## Quickstart

You need the **LAN access code** from the printer's screen (Settings → WLAN / LAN only). The IP address and serial number are found on the network; they are on the screen too, should that fail. Slicing needs **Bambu Studio** on this computer. **Claude Desktop** installs the server in one click from a bundle; other clients need **Node.js 22** or newer.

### 1. Add your printers

```bash
npx -y bambulab-mcp-v2 --init
```

It lists the Bambu printers it hears on your network, so you pick one and enter a name (`a1`, `garage-x1c`, …) and the access code. A printer that is not found is entered by hand with address, serial number and model. Then it asks for an optional note for the assistant ("0.4 mm nozzle, AMS lite") and the build plate, tests the connection and saves the printer to `~/.config/bambulab-mcp-v2/printers.json` with permissions `600`. Run it again for every printer. The file is read on every call, so a new printer or a changed access code works at once.

<details>
<summary>The printer list by hand</summary>

```json
{
  "a1": {
    "host": "192.168.1.50",
    "serial": "SERIAL-NUMBER",
    "access_code": "ACCESS-CODE",
    "model": "A1",
    "note": "0.4 mm nozzle, AMS lite",
    "nozzle_mm": 0.4,
    "plate": "Textured PEI Plate"
  },
  "x1c": {
    "host": "192.168.1.51",
    "serial": "SERIAL-NUMBER",
    "access_code": "ACCESS-CODE",
    "model": "X1C"
  }
}
```

| Field | Required | Meaning |
|---|---|---|
| `host` | yes | IP address or host name on your network. When the router gives the printer another address, the server finds it again |
| `serial` | yes | Serial number (Settings → Device) |
| `access_code` | yes | LAN access code (Settings → WLAN / LAN only); never shown to the assistant |
| `model` | for slicing, uploading and starting prints | As Bambu Studio names it: `A1`, `A1 mini`, `P1S`, `X1 Carbon`, `H2D`, … (`x1c`, `a1mini` and similar are understood) |
| `note` | no | Shown to the assistant: nozzle, AMS, what the printer is for |
| `nozzle_mm` | no | Used for slicing only when the printer does not answer; otherwise the printer reports its nozzle |
| `plate` | no | `Textured PEI Plate` (default), `High Temp Plate`, `Cool Plate`, `Engineering Plate` or `Supertack Plate` |
| `camera` | no | `auto` (default: by model), `port6000` (A1, P1), `rtsp` (X1, H2, P2), `none` |

Names use `a-z`, `0-9`, `_` and `-`. Keep the file private (`chmod 600`): it holds the access codes. A file at `~/.config/bambu-status-mcp/printers.json` (the old name of this project) is used when the new one does not exist.

</details>

<details>
<summary>The printer does not answer</summary>

- The printer and this computer must be on the same network, and the printer awake.
- A new IP address is not a problem: when a printer does not answer, the server listens up to 6.5 seconds for its announcement and goes on at the new address. `printer_status` and `check_setup` then name the address to enter in the list. This needs incoming UDP on ports 2021 and 1990, which a firewall, a guest network or Docker can block.
- **It answers, but refuses to print, pause or stop:** newer firmware takes commands from other software only with **LAN only mode** and **Developer mode** switched on (Settings → WLAN / Network on the printer). That cuts the printer off from the Bambu cloud and Handy. Without them status, camera and the SD card still work (tested on an A1); start the print from Bambu Studio with `open_in_bambu_studio`. The server reports the refusal.
- The access code changes when you switch LAN only mode on or off: read it again on the screen.
- `npx -y bambulab-mcp-v2 --check` tests every printer and says which one fails and why.

</details>

### 2. Claude Desktop: one-click install

1. Download `bambulab-mcp-v2-<version>.mcpb` from the [latest release](https://github.com/JohnnyTheTank/bambulab-mcp-v2/releases/latest).
2. Open the file: double-click it, drag it onto the Claude Desktop window, or install it under Settings → Extensions. The settings are optional: another printer list, the Bambu Studio and ffmpeg paths, and the two switches for [print control](#security-model).
3. Ask in a new chat: *"Run check_setup, then show me my printers."*

Claude Desktop runs the bundle with its own Node.js. To update, install the `.mcpb` of the newer release.

### 2. Other clients

The server is on npm as [`bambulab-mcp-v2`](https://www.npmjs.com/package/bambulab-mcp-v2); `npx` fetches and starts it. Every client starts it the same way: command `npx`, arguments `-y bambulab-mcp-v2`, plus optional [environment variables](#configuration). Only the place where this goes differs. Your client must start local (stdio) MCP servers; for camera pictures it should pass images to a model that can see them.

<details>
<summary><b>Claude Desktop</b> (by hand)</summary>

Settings → Developer → Edit Config opens `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "bambu": {
      "command": "npx",
      "args": ["-y", "bambulab-mcp-v2"]
    }
  }
}
```

Restart Claude Desktop.

</details>

<details>
<summary><b>Claude Code</b></summary>

```bash
claude mcp add bambu --scope user -- npx -y bambulab-mcp-v2
```

With print control: `claude mcp add bambu --scope user -e BAMBU_ALLOW_CONTROL=true -- npx -y bambulab-mcp-v2`.

</details>

<details>
<summary><b>ChatGPT (desktop app) and OpenAI Codex</b></summary>

```bash
codex mcp add bambu -- npx -y bambulab-mcp-v2
```

Or by hand in `~/.codex/config.toml`; the ChatGPT desktop app shares these servers:

```toml
[mcp_servers.bambu]
command = "npx"
args = ["-y", "bambulab-mcp-v2"]
startup_timeout_sec = 30

[mcp_servers.bambu.env]
BAMBU_ALLOW_CONTROL = "false"
```

</details>

<details>
<summary><b>Cursor, Windsurf, Cline, Gemini CLI</b></summary>

Cursor: `~/.cursor/mcp.json`. Windsurf: `~/.codeium/windsurf/mcp_config.json`. Cline: MCP Servers → Configure MCP Servers. Gemini CLI: `~/.gemini/settings.json`.

```json
{
  "mcpServers": {
    "bambu": {
      "command": "npx",
      "args": ["-y", "bambulab-mcp-v2"]
    }
  }
}
```

</details>

<details>
<summary><b>VS Code (GitHub Copilot agent mode)</b></summary>

`.vscode/mcp.json` in a project, or **MCP: Open User Configuration**. The key is `servers`:

```json
{
  "servers": {
    "bambu": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "bambulab-mcp-v2"]
    }
  }
}
```

</details>

<details>
<summary><b>Zed</b></summary>

Zed's `settings.json`; the key is `context_servers`:

```json
{
  "context_servers": {
    "bambu": {
      "command": "npx",
      "args": ["-y", "bambulab-mcp-v2"]
    }
  }
}
```

</details>

### Or let your coding agent set it up

Paste this into Claude Code, Codex, Cursor or another agent that can run commands on your computer:

```text
Set up the Bambu Lab MCP server bambulab-mcp-v2 for me on this computer.
Instructions and client configurations: https://github.com/JohnnyTheTank/bambulab-mcp-v2#readme

1. Node.js: run `node --version`. It must be 22 or newer. If not, tell me how to install it and stop.
2. Printers: the access code is a secret. Do not ask me for it and do not read
   ~/.config/bambulab-mcp-v2/printers.json. Ask me to run
   `npx -y bambulab-mcp-v2 --init` in my own terminal, once per printer, and wait until I am done.
3. Check: run `npx -y bambulab-mcp-v2 --check`. Exit code 1 means a problem: explain it and help me
   fix it. Bambu Studio is only needed for slicing, ffmpeg only for X1, H2 and P2 cameras.
4. Add the server to the client I use, as the README shows for it. Leave BAMBU_ALLOW_CONTROL and
   BAMBU_ALLOW_PRINT off; tell me what they do so I can decide.
5. Tell me to restart the client and to ask: "Run check_setup, then show me my printers."
```

### 3. Check the setup

`npx -y bambulab-mcp-v2 --check` in a terminal, or `check_setup` in a chat, lists the printers (never their access codes), tests that each one answers, finds Bambu Studio and its presets, checks ffmpeg for RTSP cameras and shows which control switches are on. Exit code 1 means something is missing; the report says what.

## Security model

The server talks to your printers on the LAN only, with the same protocols Bambu Studio uses in LAN mode (MQTT on port 8883, the camera on port 6000 or RTSP on 322, FTPS on 990). When a printer does not answer, and in `--init` and `check_setup`, it also listens for the printers' announcements on UDP ports 2021 and 1990. It calls no cloud service and no language model.

| Level | Switch | Tools |
|---|---|---|
| Look | always on | `printer_status`, `wait_for_print`, `camera_snapshot`, `list_files`, `download_file` (writes only on this computer), `show_dashboard`, `check_setup`, the Bambu Studio tools |
| Light | always on | `set_light` (the chamber light, nothing else) |
| Control | `BAMBU_ALLOW_CONTROL=true` | `control_print` (pause, resume, stop), `set_speed`, `set_fan`, `delete_file` |
| Print | `BAMBU_ALLOW_PRINT=true` | `upload_file`, `start_print` |

- Tools behind a switch that is off are not registered: the assistant does not see them at all.
- `control_print` with `stop`, `delete_file` and `start_print` need your approval. Clients that can show dialogs (MCP elicitation) ask you directly; otherwise the model passes `confirm: true`, which the server's instructions allow only after you agreed in the conversation. The model sets that flag, so keep your client's tool approval on for these tools as a second guard, or set `BAMBU_REQUIRE_DIALOG=true`: then only the dialog counts.
- `start_print` reads the file on the SD card first. It is refused when the file was sliced for another printer model or nozzle, when the materials are not loaded (you can accept a different material, never a different printer), while the printer is busy, and when one of these cannot be checked, for example because the printer list has no `model`. The approval names the plate, time, filament and slots, and holds only for that: when another job runs or a spool was swapped meanwhile, you are asked again.
- `upload_file` refuses files for another printer or nozzle. It, `slice_model` and `download_file` replace an existing file only when told to.
- Learnings (`record_learning`) are notes about slicing. They cannot switch anything on or replace an approval.
- Access codes stay in the printer list. Results, errors and logs never contain them; RTSP addresses are shown as `bblp:***@`.
- For the address in your printer list TLS verification is off. Use the server on a network you trust.
- An address the server found on the network is not trusted: anybody there can claim to be your printer. Before the access code is sent, the device has to show a certificate signed by Bambu Lab with your printer's serial number.

Without the switches, the server hands a sliced file over with `open_in_bambu_studio`, and you send it to the printer from Bambu Studio.

## Configuration

All optional. Set them in the `env` block of your client's configuration ([`.env.example`](.env.example) lists them).

| Variable | Default | Meaning |
|---|---|---|
| `BAMBU_PRINTERS_FILE` | `~/.config/bambulab-mcp-v2/printers.json` | The printer list |
| `BAMBU_STUDIO_PATH` | auto-detect | Bambu Studio executable, its folder, or `BambuStudio.app` on macOS (`BAMBU_STUDIO_APP` is read too) |
| `BAMBU_STUDIO_USER_DIR` | Bambu Studio's own | Folder with your saved presets (macOS `~/Library/Application Support/BambuStudio/user`) |
| `BAMBU_FFMPEG_PATH` | `ffmpeg` on PATH | ffmpeg for the RTSP cameras of X1, H2 and P2 printers |
| `BAMBU_ALLOW_CONTROL` | `false` | `true`: pause, resume, stop, speed, fans, deleting files |
| `BAMBU_ALLOW_PRINT` | `false` | `true`: uploading files and starting prints |
| `BAMBU_REQUIRE_DIALOG` | `false` | `true`: stopping, deleting and starting only after a confirmation dialog of the client; `confirm: true` is not enough. Clients without dialogs cannot do these then |
| `BAMBU_LEARNINGS_FILE` | `~/.config/bambulab-mcp-v2/learnings.json` | Where learnings are kept |
| `BAMBU_MQTT_TIMEOUT_MS` | `10000` | Limit for one exchange with a printer |
| `BAMBU_SLICE_TIMEOUT_MS` | `900000` | Limit for one slicing run |

## Tools

| Tool | What it does |
|---|---|
| `check_setup` | Printers (names, models, addresses, camera type), Bambu Studio and its presets, ffmpeg, the control switches; `probe_printers` tests every printer and names printers on the network that are not in the list |
| `printer_status` | Live status of one printer or all: state, job, stage, progress, layer, remaining and finish time, temperatures, nozzle, fans, AMS spools with colour and remaining amount, humidity and temperature of an AMS with sensors, HMS errors with their meaning (from Bambu Studio's files). `full: true` adds the raw report. Opens the dashboard in clients with MCP Apps |
| `wait_for_print` | Waits until the running print is finished, fails, is paused (also when the filament runs out) or reports a new error; `until_percent` and `until_layer` add a point to wait for, `snapshot` a camera picture. In clients that support MCP tasks it runs in the background, for a whole print (up to 24 hours). In others it returns after `max_minutes` (default 3, up to 60) with the status when nothing happened |
| `show_dashboard` | The live printer dashboard in the chat: state, progress, temperatures, spools, errors, a camera picture and the light switch per printer, refreshed every 15 s. Clients without MCP Apps get the status as text |
| `camera_snapshot` | One JPEG from a printer's camera: A1 and P1 series over port 6000, X1, H2 and P2 series over RTSP with ffmpeg. Says when the light is off |
| `list_files` | Files on the SD card, newest first, with size and date; without `folder` the top level, `/cache`, `/model` and `/timelapse` |
| `download_file` | Copies a file from the SD card to this computer, e.g. a timelapse, by default into the Downloads folder. An existing file is kept unless `overwrite: true` |
| `set_light` | Chamber light on or off; with `picture: true` it is on only for one camera picture, which is returned |
| `slice_model` | Slices an STL, 3MF, STEP or OBJ with Bambu Studio's command line into a `.gcode.3mf`, for the nozzle the printer reports and (unless told otherwise) its loaded filament, its plate and the standard process; `settings` changes single values, each checked against the result. `filaments`, `more_files` and `assemble` for several materials; `copies`, `scale`, `rotate`, `plate_number` and `arrange` for what is on the plate. An existing file is kept: the default name gets a number, a given `output` needs `overwrite: true`. Returns presets, print time and filament |
| `list_presets` | Process and filament presets that fit a printer and its nozzle, Bambu Studio's and your own (`[user]`), and the learnings for the printer |
| `inspect_3mf` | Reads a `.gcode.3mf` or `.3mf`: per plate time, filament (type, colour, grams), objects, warnings; presets and changed settings; `include_preview` adds the thumbnail of the first plate or of `plate_number` |
| `open_in_bambu_studio` | Opens a file in Bambu Studio's window, starting it when needed |
| `record_learning`, `list_learnings`, `forget_learning` | Short lessons from earlier prints ("tall PETG parts need a brim"), per printer and filament. Forgotten ones stay in the file, marked |
| `control_print` | Pause, resume or stop the running print (`stop` needs `confirm: true`). Needs `BAMBU_ALLOW_CONTROL` |
| `set_speed` | Speed level: silent, standard, sport, ludicrous. Needs `BAMBU_ALLOW_CONTROL` |
| `set_fan` | Part, auxiliary or chamber fan to 0–100 %. Needs `BAMBU_ALLOW_CONTROL` |
| `delete_file` | Deletes one file on the SD card (`confirm: true`). Needs `BAMBU_ALLOW_CONTROL` |
| `upload_file` | Copies a `.gcode.3mf` that fits the printer to the SD card and checks its size there; `overwrite: true` replaces a file. Needs `BAMBU_ALLOW_PRINT` |
| `start_print` | Starts a `.gcode.3mf` from the SD card after checking it against the printer (`confirm: true`). Every filament gets the AMS slot with the same material and the closest colour, or the ones in `ams_mapping`. Not for printers with several nozzles. Needs `BAMBU_ALLOW_PRINT` |

Resources: `bambu://printers`, `bambu://printer/{name}` (with live status), `bambu://presets/{name}`, and the dashboard page `ui://bambulab-mcp-v2/dashboard.html` (MCP Apps). Prompts: `check_printers`, `prepare_print`, `watch_print`.

## Slicing

`slice_model` runs Bambu Studio's command line with Bambu Studio's own system presets and the process and filament presets you saved in Bambu Studio.

- The nozzle comes from the printer's live report, so a slice always fits the nozzle that is installed. `nozzle_mm` in the printer list is the fallback when the printer is off.
- Without `filament` it uses the spool that is loaded (the active AMS slot), without `process` the standard preset of that nozzle. `list_presets` shows the names `process` and `filament` accept.
- `settings` changes single process or filament settings by their Bambu Studio key (`sparse_infill_density`, `wall_loops`, `enable_support`, `brim_type`, …). After slicing each one is checked against the result; an unknown key is an error.
- Bambu Studio's window opens a `.gcode.3mf` as a project and resets every setting the file does not list as changed. The command line leaves that list empty, so the server fills it in and writes the plate type to the plate: the file opens in the window with your changes (shown in orange).
- Several filaments: `filaments` lists them as filament 1, 2, … A 3MF from Bambu Studio keeps its own assignment, painted colours included. STL, STEP and OBJ models get theirs from `file_filament` and `more_files`; `assemble: true` joins them into one object. Supports in another material: `support_filament` or `support_interface_filament` in `settings`. A filament setting takes one value per filament then (`"nozzle_temperature": [220, 245]`). On the H2D Bambu Studio decides which nozzle prints which filament.
- A project saved in Bambu Studio keeps its plates and the layout you gave them; `plate_number` slices one of them. When it was made for a printer with another bed size, or with `arrange: true`, the objects are arranged anew. Every other model is arranged on the plate.
- `copies` multiplies the model (up to 200), `scale` resizes it (1.5 is 150 %, 25.4 turns inches into millimetres), `rotate` turns it around x, y and z in degrees. Copies of an STL that do not fit go on further plates; copies of a project have to fit on its plate, otherwise it is an error.
- The bed is heated for the build plate you name (`plate`) or the one in the printer list, also when the project was saved for another one.
- When the spool with a Bambu tag holds less than the print needs, or about as much, the result says so. The printer measures in steps of 1 %, up to 10 g on a full spool.
- Print time, weight and metres are those of the first plate; for a 3MF with several plates the result lists each one.
- The command line caps acceleration below the preset's value on some printers (6000 mm/s² on the A1 and A1 mini); a slice in the window can be a little faster.

Bambu Studio is found in its default place (macOS `/Applications/BambuStudio.app`, Windows `C:\Program Files\Bambu Studio`, Linux `bambu-studio` on `PATH`, in `/opt` or the Flatpak `com.bambulab.BambuStudio`); an AppImage or another place needs `BAMBU_STUDIO_PATH`. Tested with Bambu Studio 2.9 on macOS.

## Working with openscad-mcp-v2

[openscad-mcp-v2](https://github.com/JohnnyTheTank/openscad-mcp-v2) designs parts as parametric OpenSCAD code and exports a 3MF. With both servers in one client, a chat goes from description to sliced file:

> Design a wall hook for a 28 mm broom handle, export it, slice it for the A1 mini in PETG and open it in Bambu Studio.

`export_design` returns the path, `slice_model` slices it, `inspect_3mf` checks time and filament, `open_in_bambu_studio` shows it. Printing stays your decision.

## Learnings

What went wrong once should not go wrong again: when you correct the assistant or a print fails and a setting fixes it, it can save one sentence with the reason (`record_learning`). `list_presets` shows the learnings for a printer before the next slice. They are kept in `~/.config/bambulab-mcp-v2/learnings.json` on your computer; `list_learnings` shows them, `forget_learning` retires one.

## Limits

- LAN only. The Bambu cloud, Bambu Handy and printers on other networks are not supported.
- After `set_light` or a control command the status can show the old state for a few seconds.
- `wait_for_print` works while the client is open; it does not send notifications later. In clients that support MCP tasks (an extension of the protocol that is still marked experimental) one call covers the whole print. Other clients often cut off long calls, so for a long print the assistant calls it again and again, which uses tokens: ask for the finish time instead when hours are left.
- A printer with a new address is found only on the same network segment. The new address is kept until the server ends, not written to your printer list.
- Fan values may be set again by the print's G-code at the next layer.
- The RTSP camera (X1, H2, P2) needs ffmpeg and takes a few seconds per picture. RTSP, the H2 series with its two nozzles, AMS humidity, AMS HT and the newest models (H2C, X2D, H3C, P3C) are implemented from the protocol but not tested on hardware; reports are welcome.
- Printing and control need Developer mode on newer firmware (see [The printer does not answer](#1-add-your-printers)). An A1 without it refused `start_print`; a successful start through this server has not been tested on hardware yet.
- `start_print` does not start prints on printers with several nozzles (H2D, H2D Pro, H2C, X2D, H3C, P3C): the server does not send which nozzle prints which filament. Slicing for them works; start the print from Bambu Studio.
- The printers send files slowly (about 200 KB/s on an A1 mini), so `download_file` needs minutes for a long timelapse, and the check in `start_print` takes a while for a large file that this server did not upload.
- Slicing is tested on macOS and, with the AppImage, on Linux. On Windows the command line is the same, but not verified; neither are `open_in_bambu_studio` and the default paths on Windows and Linux.

## Development

```bash
git clone https://github.com/JohnnyTheTank/bambulab-mcp-v2.git
cd bambulab-mcp-v2
npm install
npm run build        # dist/index.js and dist/dashboard.html
npm run bundle       # optional: build/bambulab-mcp-v2-<version>.mcpb for Claude Desktop
```

```bash
npm test             # tests with fake printers (the protocols over real sockets) and a fake Bambu Studio, plus a smoke test with the real one when it is installed
npm run typecheck
npm run lint
npx tsx src/index.ts --check                                  # the setup report with your real printers
npx tsx scripts/call.ts printer_status '{}'                   # call one tool in-process
npx tsx scripts/call.ts camera_snapshot '{"printer":"a1"}' --images /tmp/out
npx tsx scripts/dashboard-preview.ts [--real]                 # the dashboard in a browser: http://localhost:5179
```

Point a client at `node /absolute/path/to/bambulab-mcp-v2/dist/index.js` to use a checkout. Notes for coding agents are in [CLAUDE.md](CLAUDE.md), how to contribute in [CONTRIBUTING.md](CONTRIBUTING.md).

## Security

Report vulnerabilities privately, see [SECURITY.md](SECURITY.md).

## License

MIT. Not affiliated with Bambu Lab. "Bambu Lab" and "Bambu Studio" are trademarks of their owners.
