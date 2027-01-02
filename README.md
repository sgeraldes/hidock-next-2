<h1 align="center">Next</h1>

<p align="center">A local-first desktop workspace for recordings, meetings, and the knowledge they contain.</p>

<p align="center">
  <a href="https://github.com/sgeraldes/hidock-next-2/releases/latest"><img alt="Latest release" src="https://img.shields.io/github/v/release/sgeraldes/hidock-next-2?label=release&amp;color=2ea44f"></a>
  <a href="https://github.com/sgeraldes/hidock-next-2/releases"><img alt="Release downloads" src="https://img.shields.io/github/downloads/sgeraldes/hidock-next-2/total?label=downloads&amp;color=007ec6"></a>
  <a href="LICENSE"><img alt="MIT license" src="https://img.shields.io/badge/license-MIT-blue"></a>
  <a href="#install"><img alt="Platform: Windows installer" src="https://img.shields.io/badge/platform-Windows-6f42c1"></a>
  <a href="https://github.com/sgeraldes/hidock-next-2/actions/workflows/ci.yml"><img alt="CI status on main" src="https://github.com/sgeraldes/hidock-next-2/actions/workflows/ci.yml/badge.svg?branch=main"></a>
</p>

<p align="center">
  <a href="https://github.com/sgeraldes/hidock-next-2/releases/latest"><img alt="Download Next for Windows" src="https://img.shields.io/badge/Download_for_Windows-0969DA?style=for-the-badge&amp;logo=github&amp;logoColor=white"></a>
  <a href="https://github.com/sgeraldes/hidock-next-2/discussions"><img alt="Get help in GitHub Discussions" src="https://img.shields.io/badge/Get_help-30363D?style=for-the-badge&amp;logo=github&amp;logoColor=white"></a>
</p>

<p align="center">
  <a href="#what-you-can-do">Features</a> ·
  <a href="#install">Install</a> ·
  <a href="#screenshots">Screenshots</a> ·
  <a href="#documentation">Docs</a> ·
  <a href="docs/devices/firmware-support.md">Firmware Support</a> ·
  <a href="#community">Community</a> ·
  <a href="#license">License</a>
</p>

![Original Next 2.0 cover artwork](docs/assets/hidock-next-hero.png)

Import files or sync recordings from a compatible HiDock, connect them to your calendar, and turn conversations into searchable transcripts, summaries, decisions, and action items.

## Custom firmware for HiDock H1E

The Next project develops experimental **HiDock H1E custom firmware** for more control over recording and better visibility into microphone activity. Firmware capabilities vary by build. Next also works with supported stock firmware and can run standalone without a device. [See what the firmware adds and how support works](docs/devices/firmware-support.md).

## Screenshots

Screenshots from the current Next desktop development build, using sample data. The released installer may look different.

### Knowledge Library

Inspect a recording’s waveform, see when each speaker talks, and follow the timeline alongside the recording.

![Next audio detail with the waveform, speaker tracks, and recording timeline](docs/assets/next-library.png)

### Calendar

See meetings and recordings in a typical workweek, with busy days and open blocks.

![Next Calendar showing a sample workweek with varied meeting times and durations](docs/assets/next-calendar.png)

### Processing

See the models available on a paired computer for transcription, speaker diarization, live transcription, and semantic search.

![Next Processing settings showing the models and capabilities of a sample paired computer](docs/assets/next-processing.png)

### Context Graph

Explore how decisions, work, people, and meetings connect over time.

![Next Context Graph Atlas showing a product launch linked to meetings, people, and decisions](docs/assets/next-graph.png)

## What you can do

- **Build a searchable library.** Import audio, documents, and notes, or download recordings from a compatible HiDock.
- **Connect recordings to meetings.** Use calendar context to organize recordings alongside people and projects.
- **Turn discussions into follow-up.** Find transcript passages and review generated summaries, action items, and decisions.
- **Choose how AI work runs.** Configure transcription and analysis providers, or run supported local models. Settings lets you choose models and fallbacks for individual processing steps.
- **Bring in context as needed.** Microsoft 365 and Slack connections are optional.

## Install

Download the Windows installer from the [latest release](https://github.com/sgeraldes/hidock-next-2/releases/latest). To use the latest source, follow the build instructions below.

## Privacy and device safety

Next stores recordings, transcripts, metadata, and the knowledge graph locally by default. Features using a hosted provider send the inputs needed for that operation. Review the provider configured for each step before processing sensitive material.

Query recording is on by default for chat, Explore, and agents. Next stores this activity in `<data folder>\traces\retrieval-traces.db`. Query text is encrypted and erased after 30 days. Trace records are deleted after 90 days, with a 1 GiB cap. In **Settings > Assistant**, turn off **Record queries** to stop recording or turn off **Keep the text of my queries** to erase stored query text. Nothing leaves the machine through query recording.

For hardware testing, follow the [device safety guide](docs/devices/README.md#safe-development-and-hardware-validation).

## Build from source

You’ll need Node.js 22, npm, Git, and the platform build tools for Electron native modules.

```bash
git clone https://github.com/sgeraldes/hidock-next-2.git
cd hidock-next-2

for package in ai-providers calendar-sync connectors connectors-slack database jensen-protocol knowledge-graph transcription; do
  (cd "packages/$package" && npm ci && npm run build --if-present)
done

cd apps/electron
npm ci
npm run dev
```

On Windows, `build-electron.bat` builds the app and `run-electron.bat` starts development mode. See the [Electron developer guide](apps/electron/README.md) for checks and the [device integration guide](docs/devices/README.md) for hardware details.

## Documentation

- [Firmware Support](docs/devices/firmware-support.md) covers the experimental HiDock H1E firmware.
- [Device integration](docs/devices/README.md) covers compatible hardware and device features.
- [Electron developer guide](apps/electron/README.md) covers the desktop app and development checks.

## Community

- [Discussions](https://github.com/sgeraldes/hidock-next-2/discussions) for setup questions, hardware experiences, and workflow ideas.
- [Issue forms](https://github.com/sgeraldes/hidock-next-2/issues/new/choose) for reproducible bugs and feature requests.
- [Contributing](CONTRIBUTING.md) for development and testing. When reporting a problem, include only relevant, sanitized log excerpts.
- [Community migration notes](docs/community-migration.md) for fixes carried into 2.0 and their attribution.
- [HiDock Light](https://github.com/sgeraldes/hidock-light) for focused device management.

## License

Next is released under the [MIT License](LICENSE).

HiDock is a trademark of its respective owner. Next is an independent community project.
