# Contributing

Thanks for helping! Bug reports, reports from printers I could not test, and pull requests are all welcome.

## Report something

- **Bugs**: open an issue with the output of `npx -y bambulab-mcp-v2 --check`, your printer model and firmware, your client and your OS (the form asks for them). The report never contains access codes; still look over what you paste.
- **A printer model that behaves differently** (X1, H2, P2 series, RTSP cameras, the newest models): what you asked, what the tool returned, and `printer_status` with `full: true` if the status looks wrong. Remove the serial number if you prefer.
- **Security issues**: privately, see [SECURITY.md](SECURITY.md).

## Set up a checkout

You need Node.js 22 or newer. Bambu Studio and a printer are only needed to try things for real; the tests use fakes.

```bash
git clone https://github.com/JohnnyTheTank/bambulab-mcp-v2.git
cd bambulab-mcp-v2
npm install
npm run build
```

Point your MCP client at `node /absolute/path/to/bambulab-mcp-v2/dist/index.js`, or call one tool directly:

```bash
npx tsx scripts/call.ts --list
npx tsx scripts/call.ts printer_status '{}'
npx tsx scripts/dashboard-preview.ts
```

## Before a pull request

```bash
npm run lint
npm run typecheck
npm test             # with Bambu Studio installed also a smoke test with the real one
```

The rules the code follows are in [CLAUDE.md](CLAUDE.md): it is written for coding agents but is the best map of the project for people too. The most important ones:

- Access codes never reach a result, an error or a log. The integration tests check every result for them.
- Tools that act on a printer stay behind `BAMBU_ALLOW_CONTROL` or `BAMBU_ALLOW_PRINT`, and irreversible ones need `confirm: true`.
- Tool descriptions state facts and start with "Bambu Lab:" or "Bambu Studio:"; workflow advice belongs in `instructions()` in `src/server.ts`.
- Check Bambu Studio's command line against the installed version, not from memory.
- New tools and environment variables go into the README (and `.env.example`, `server.json`, `manifest.json` where they apply).

## Good first contributions

- **Your printer**: a report of `check_setup`, `camera_snapshot` and `printer_status` on a model not yet tested (see the README's Limits).
- **Windows and Linux**: `open_in_bambu_studio` and the Bambu Studio search are implemented there but not verified.
- **H2D and other printers with several nozzles**: a `printer_status` with `full: true`, and what `start_print` has to send there.
