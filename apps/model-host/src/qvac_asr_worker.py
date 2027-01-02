"""Run QVAC's offline Parakeet CLI on bounded 16 kHz mono windows."""
import argparse
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import wave

from nemotron_asr_worker import PcmReader
from parakeet_worker import normalized_audio, silence_aware_windows, has_nonzero_samples
from prepare_qvac_asr import BACKEND, CHECKPOINTS, ENGINE, GGML


def decode(executable, checkpoint, audio, threads):
    completed = subprocess.run(
        [str(executable), '--model', str(checkpoint), '--wav', str(audio), '--backend', 'cpu',
         '--threads', str(threads)],
        cwd=executable.parent, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        timeout=300, creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0),
    )
    if completed.returncode:
        raise RuntimeError(f'QVAC CLI failed with exit code {completed.returncode}')
    result = completed.stdout.decode('utf-8')
    if not result.endswith('\n'):
        raise ValueError('QVAC CLI returned an incomplete transcript')
    return result.strip()


def transcribe(audio_path, executable, checkpoint, threads):
    rows = []
    with normalized_audio(audio_path) as normalized, wave.open(str(normalized), 'rb') as audio:
        rate = audio.getframerate()
        with tempfile.TemporaryDirectory(prefix='hidock-qvac-') as temporary:
            chunk = Path(temporary) / 'chunk.wav'
            for left, right in silence_aware_windows(PcmReader(audio), rate, 60):
                audio.setpos(left)
                pcm = audio.readframes(right - left)
                if len(pcm) != (right - left) * 2:
                    raise ValueError('Normalized audio is truncated')
                if not has_nonzero_samples(pcm):
                    continue
                with wave.open(str(chunk), 'wb') as destination:
                    destination.setparams((1, 2, rate, 0, 'NONE', 'not compressed'))
                    destination.writeframes(pcm)
                text = decode(executable, checkpoint, chunk, threads)
                if text:
                    rows.append({'text': text, 'start': left / rate, 'end': right / rate,
                                 'speaker': 'Speaker unresolved', 'speakerAttribution': 'unresolved',
                                 'speakerConfidence': 0, 'speakerAssignment': 'unresolved-no-diarization',
                                 'timestampSource': 'audio-window'})
    return rows


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--audio', required=True)
    parser.add_argument('--model', required=True, choices=CHECKPOINTS)
    parser.add_argument('--root', required=True, type=Path)
    parser.add_argument('--worker-dir', required=True)
    parser.add_argument('--language', default='auto')
    args = parser.parse_args()
    sys.path.insert(0, args.worker_dir)
    from resource_policy import apply_resource_policy

    policy = apply_resource_policy()
    threads = policy['threads']
    runtime = args.root / 'runtime' / 'asr-qvac'
    executable = runtime / 'parakeet.exe'
    manifest = json.loads((runtime / 'hidock-manifest.json').read_text(encoding='utf-8'))
    if (manifest.get('engine'), manifest.get('ggml'), manifest.get('backend')) != (ENGINE, GGML, BACKEND):
        raise ValueError('Run QVAC preparation for the pinned engine')
    _, file, checksum, size = CHECKPOINTS[args.model]
    checkpoint = args.root / 'models' / 'qvac' / file
    if checkpoint.stat().st_size != size:
        raise ValueError('Run QVAC preparation for the pinned checkpoint')
    started = time.monotonic()
    rows = transcribe(args.audio, executable, checkpoint, threads)
    print(json.dumps({'model': args.model, 'modelVersion': f'{args.model}@sha256:{checksum}',
                      'runtimeVersion': f'qvac-fabric-speech.cpp/{ENGINE}', 'device': 'cpu',
                      'streaming': False, 'recognizerMode': 'offline-file', 'resourcePolicy': policy,
                      'threadBudget': threads, 'language': 'auto', 'segments': rows,
                      'wallSeconds': time.monotonic() - started,
                      'text': ' '.join(row['text'] for row in rows)}, ensure_ascii=True))


if __name__ == '__main__':
    main()
