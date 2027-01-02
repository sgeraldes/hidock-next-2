# HiDock Next 2.0

![HiDock Next 2.0](docs/assets/hidock-next-hero.png)

HiDock Next turns HiDock recordings into a private, searchable knowledge workspace. Download recordings directly from your device, transcribe them with your preferred provider, connect meetings and people, and turn conversations into summaries, decisions, projects, and action items.

> HiDock Next 2.0 is the full Electron application. If you only need lightweight device management, use [HiDock Light](https://github.com/sgeraldes/hidock-light).

## What you can do

- Manage H1, H1E, P1, P1 Mini, H1 Lite, and known hardware variants; individual features depend on firmware support.
- Keep recordings, transcripts, metadata, and the knowledge graph local by default.
- Use Gemini, OpenAI-compatible providers, Ollama, or other configured AI providers.
- Choose the harness, model and effort that run each AI step in Settings > Pipeline, with a fallback, where the text goes, and the measured time and cost of each step.
- Match recordings to calendar events and identify recurring people and projects.
- Search across transcripts, summaries, decisions, action items, and linked context.
- Connect optional Microsoft 365 and Slack sources without making them mandatory.

![Capture, organize, and connect](docs/assets/product-overview.png)

![Knowledge library](docs/assets/library.png)

## Install

Download the Windows installer from the [latest release](https://github.com/sgeraldes/hidock-next-2/releases/latest). macOS and Linux packages are planned; source builds are supported today.

## Build from source

Requirements: Node.js 22, npm, Git, and platform build tools for Electron native modules.

```bash
git clone https://github.com/sgeraldes/hidock-next-2.git
cd hidock-next-2

# Install and build the shared packages first.
for package in ai-providers calendar-sync connectors connectors-slack database jensen-protocol knowledge-graph transcription; do
  (cd "packages/$package" && npm ci && npm run build --if-present)
done

cd apps/electron
npm ci
npm run dev
```

On Windows, `build-electron.bat` installs dependencies and builds the app. `run-electron.bat` starts development mode.

## Screens

| Library | Calendar |
| --- | --- |
| ![Library](docs/assets/library.png) | ![Calendar](docs/assets/calendar.png) |

## Privacy and device safety

HiDock Next is local-first. API keys and account tokens must never be committed. Device operations are serialized, and the app uses a continuous polled read path to avoid locking the HiDock USB interface. Do not run exploratory USB scripts against a connected device.

Query recording is on by default: queries from the chat, Explore and agents are recorded locally in
`<data folder>\traces\retrieval-traces.db`. Query text is encrypted and erased after 30 days; traces
are deleted after 90 days, with a 1 GiB cap. Settings > Assistant has two switches: "Record queries"
and "Keep the text of my queries". Turning off the second erases stored query text. Nothing leaves
the machine through query recording.

## Transcripts for local agents

[Configure Claude Code, Codex, or OpenCode](docs/agent-transcripts.md) to search recordings, read stored transcripts with speaker labels and timestamps, and submit audio to HiDock's transcription queue.

## Device documentation

The [device guide](docs/devices/README.md) covers model/version gates, stored recordings, realtime channels, software markers and safe development. Exact official H1E6.3.0 is acquired and decoded. The deployed app captures paired PCM without a provider, exports individual lanes and adds native software markers with observed MP3 persistence. The [full experimental firmware build](research/rea/REPORT-H1E-6.3.0-RECORDING-BUILD.md) includes stereo MP3 profiles, gain, native WAV and default-off automatic rules;10 exact-image recording cases and11 independent decodes pass. It is uninstalled. Physical source identities, persistence and recovery remain unverified.

For downloaded recordings, the [offline marker utility](research/rea/native_markers.py) adds timestamp markers to a new MP3 copy without changing its audio bytes. It does not update the device file or the app timeline; compatibility details are in the device guide.

## Community work carried into 2.0

The 2.0 extraction includes community fixes for local-calendar day handling and the H1 `0xB00C` product ID, plus field-tested P1 duration behavior. See [Community migration notes](docs/community-migration.md) for attribution and remaining roadmap items.

## Development

```bash
cd apps/electron
npm run typecheck
npm run lint
npm run test:run
npm run build
```

Warnings and errors from the app and its window go to a file per day, kept 14 days, in the `logs` folder of the app profile: `logs\hidock-YYYY-MM-DD.log`. On Windows the profile is `%APPDATA%\hidock-universal-knowledge-hub` when it was created before 2.0, otherwise Electron's `userData` folder for HiDock Next. Attach the day's file when you report a problem.

Contributions are welcome. Please read [the app contribution guide](apps/electron/CONTRIBUTING.md) and open an issue before starting a broad architectural change.

## Related project

- [HiDock Light](https://github.com/sgeraldes/hidock-light) — the focused Python desktop app for device management.
- [Legacy repository](https://github.com/sgeraldes/hidock-next) — archived history and migration notice.

HiDock is a trademark of its respective owner. This community project is not affiliated with or endorsed by HiDock.
