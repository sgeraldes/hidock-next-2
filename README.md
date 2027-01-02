# Next

Next is a local-first desktop workspace for recordings, meetings, and the knowledge they contain. Import files or sync recordings from a compatible HiDock, connect them to your calendar, and turn conversations into searchable transcripts, summaries, decisions, and action items.

[Download Next for Windows](https://github.com/sgeraldes/hidock-next-2/releases/latest) · [Firmware Support](docs/devices/firmware-support.md) · [Get help](https://github.com/sgeraldes/hidock-next-2/discussions)

![Original Next 2.0 cover artwork](docs/assets/hidock-next-hero.png)

## Custom firmware for HiDock H1E

The Next project develops experimental **HiDock H1E custom firmware** for more control over recording and better visibility into microphone activity. Firmware capabilities vary by build. Next also works with supported stock firmware and can run standalone without a device. [See what the firmware adds and how support works](docs/devices/firmware-support.md).

## A closer look at Next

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

![Next Context Graph with connected sample nodes organized by category and date](docs/assets/next-graph.png)

## What you can do

- **Build a searchable library.** Import audio, documents, and notes, or download recordings from a compatible HiDock.
- **Connect recordings to meetings.** Use calendar context to organize recordings alongside people and projects.
- **Turn discussions into follow-up.** Find transcript passages and review generated summaries, action items, and decisions.
- **Choose how AI work runs.** Configure transcription and analysis providers, or run supported local models. Settings lets you choose models and fallbacks for individual processing steps.
- **Bring in context as needed.** Microsoft 365 and Slack connections are optional.

## Install

Download the Windows installer from the [latest release](https://github.com/sgeraldes/hidock-next-2/releases/latest). To use the latest source, follow the build instructions below.

## Privacy

Next stores recordings, transcripts, metadata, and the knowledge graph locally by default. Features using a hosted provider send the inputs needed for that operation. Review the provider configured for each step before processing sensitive material.

Next records retrieval activity locally by default. Query text is encrypted and erased after 30 days. Trace records are deleted after 90 days, with a 1 GiB cap. In **Settings → Assistant**, turn off **Record queries** to stop recording or turn off **Keep the text of my queries** to erase stored query text.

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

## Community

- [Discussions](https://github.com/sgeraldes/hidock-next-2/discussions) for setup questions, hardware experiences, and workflow ideas.
- [Issue forms](https://github.com/sgeraldes/hidock-next-2/issues/new/choose) for reproducible bugs and feature requests.
- [Contributing](CONTRIBUTING.md) for development and testing. When reporting a problem, include only relevant, sanitized log excerpts.
- [Community migration notes](docs/community-migration.md) for fixes carried into 2.0 and their attribution.
- [HiDock Light](https://github.com/sgeraldes/hidock-light) for focused device management.

HiDock is a trademark of its respective owner. Next is an independent community project.
