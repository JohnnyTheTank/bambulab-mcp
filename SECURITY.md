# Security policy

## Reporting a vulnerability

Please report security issues **privately** through GitHub:
[Report a vulnerability](https://github.com/JohnnyTheTank/bambulab-mcp-v2/security/advisories/new)
(Security tab → *Report a vulnerability*). Do not open a public issue for them.

Include what you found, how to reproduce it and what an attacker could do with it. You will get an
answer within a few days. Fixes are released as soon as they are ready, then disclosed in a
security advisory; you are credited unless you prefer not to be.

## Supported versions

Only the latest version on `main` receives security fixes.

## Scope

In scope:

- Access codes: any way an access code from the printer list reaches a tool result, an error, a
  resource, the dashboard or the server's log.
- The switches: a tool that pauses, stops, changes speed or fans, deletes, uploads or starts a
  print while `BAMBU_ALLOW_CONTROL` or `BAMBU_ALLOW_PRINT` is off, or an irreversible action
  (stop, delete, start) without `confirm: true` or an accepted dialog; with `BAMBU_REQUIRE_DIALOG`,
  any of them without the dialog.
- `start_print` starting a file that was sliced for another printer model or nozzle.
- Found printers: the access code sent to an address that was found on the network before the device
  there has proved with a Bambu Lab certificate that it is the printer with that serial number.
- Learnings: text in `learnings.json` that makes the server do more than show it.
- Starting programs: command injection into Bambu Studio, ffmpeg or the `open` command through
  tool arguments, file names or printer list values.
- Files: writes outside the folder of the model being sliced or the output path the tool was
  given; SD card paths that escape the printer's storage.
- The dashboard: script injection through job names, file names or other text a printer reports.

Out of scope:

- Vulnerabilities in the printers' firmware, Bambu Studio or ffmpeg — report them to their makers.
- The printers' LAN protocols themselves: TLS verification is off for the address in the
  printer list, and one access code opens everything. Anyone on your network with it controls the
  printer, with or without this server. Use it on a network you trust.
- What a user allows: with the switches on and tool approval off in the client, the model can act
  on the printer within the limits above.
