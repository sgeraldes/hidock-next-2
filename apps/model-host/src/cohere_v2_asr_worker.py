"""File ASR using the official local Cohere Transcribe 2 checkpoint and word alignment."""
from __future__ import annotations

import argparse
import json
import math
import os
from pathlib import Path
import re
import sys
import time

sys.path.insert(0, str(Path(__file__).resolve().parent))
from asr_worker import generation_finished
from parakeet_worker import (
    frame_windows, has_nonzero_samples, normalized_audio, result_segment, silence_aware_windows,
)

MODELS = ("CohereLabs/cohere-transcribe-2.0", "CohereLabs/cohere-transcribe-2.0-nano")
TRANSFORMERS_VERSION = "5.27.0"
CHECKPOINT_FILES = (
    "chat_template.jinja", "config.json", "generation_config.json", "model.safetensors",
    "processor_config.json", "special_tokens_map.json", "tokenizer.json", "tokenizer_config.json",
    "alignment_tokenizer/tokenizer.json", "alignment_tokenizer/tokenizer_config.json",
)
LANGUAGES = frozenset("ar de el en es fr it ja ko nl pl pt vi zh".split())


def validate_files(root: Path) -> None:
    for name in CHECKPOINT_FILES:
        path = root / name
        if not path.is_file() or not path.stat().st_size:
            raise ValueError(f"Incomplete Cohere Transcribe 2 checkpoint: {name}")


def requested_language(language: str) -> str | None:
    code = language.strip().lower().replace("_", "-").split("-")[0]
    if code in ("", "auto"):
        return None
    if code not in LANGUAGES:
        raise ValueError("Cohere Transcribe 2 language must be auto or one of: " + ", ".join(sorted(LANGUAGES)))
    return code


def timestamped_window(text: str, alignment: dict, offset: float, duration: float) -> dict | None:
    row = result_segment(text, offset, offset + duration)
    if row is None:
        return None
    # Keep the full transcript if the model did not align all of its spoken words.
    row["wordTimestampStatus"] = "unavailable-incomplete-model-alignment"
    chunks = alignment.get("chunks")
    if not isinstance(chunks, list) or not chunks or alignment.get("unaligned_words") or alignment.get("alignment_error"):
        return row
    words = []
    previous_end = 0.0
    for chunk in chunks:
        word = chunk.get("text") if isinstance(chunk, dict) else None
        bounds = chunk.get("timestamp") if isinstance(chunk, dict) else None
        if (not isinstance(word, str) or not word.strip() or not isinstance(bounds, (tuple, list)) or len(bounds) != 2
                or not all(type(value) in (int, float) and math.isfinite(value) for value in bounds)):
            return row
        start, end = bounds
        if not previous_end <= start < end <= duration:
            return row
        words.append({"start": offset + start, "end": offset + end, "word": word})
        previous_end = end
    del row["wordTimestampStatus"]
    row.update(start=words[0]["start"], end=words[-1]["end"], words=words, timestampSource="model-word-timestamps")
    return row


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--audio", required=True)
    parser.add_argument("--model", choices=MODELS, required=True)
    parser.add_argument("--language", default="auto")
    parser.add_argument("--worker-dir", required=True)
    parser.add_argument("--model-dir", type=Path, required=True)
    parser.add_argument("--site-dir", type=Path, required=True)
    args = parser.parse_args()
    language = requested_language(args.language)
    root = args.model_dir.resolve(strict=True)
    validate_files(root)
    manifest = json.loads((root / "hidock-manifest.json").read_text(encoding="utf-8"))
    revision = manifest.get("revision", "")
    if (manifest.get("model") != args.model or manifest.get("transformers") != TRANSFORMERS_VERSION
            or not re.fullmatch("[a-f0-9]{40}", revision)):
        raise ValueError("Cohere checkpoint manifest does not match the selected model and runtime")

    output = sys.stdout
    sys.stdout = sys.stderr
    site = args.site_dir.resolve(strict=True)
    if not (site / "transformers" / "__init__.py").is_file():
        raise ValueError("Isolated Cohere Transcribe 2 runtime is missing")
    sys.path[:0] = [str(site), args.worker_dir]
    from resource_policy import apply_resource_policy
    policy = apply_resource_policy()
    os.environ.update(HF_HUB_OFFLINE="1", TRANSFORMERS_OFFLINE="1", HF_HUB_DISABLE_TELEMETRY="1")
    import soundfile as sf
    import torch
    import transformers
    from transformers import AutoModelForSpeechSeq2Seq, AutoProcessor

    if transformers.__version__ != TRANSFORMERS_VERSION:
        raise RuntimeError(f"Cohere Transcribe 2 requires its isolated Transformers {TRANSFORMERS_VERSION} runtime")
    threads = max(1, int(policy.get("threads", 1)))
    torch.set_num_threads(threads)
    torch.set_num_interop_threads(1)
    if not torch.cuda.is_available() or not torch.cuda.is_bf16_supported(including_emulation=False):
        raise RuntimeError("Cohere Transcribe 2 requires a CUDA GPU with native bfloat16 support")

    started = time.monotonic()
    rows = []
    failed_windows = []
    processor = AutoProcessor.from_pretrained(root, local_files_only=True, trust_remote_code=False)
    model = AutoModelForSpeechSeq2Seq.from_pretrained(
        root, local_files_only=True, trust_remote_code=False, use_safetensors=True, dtype=torch.bfloat16,
    ).to("cuda").eval()
    with normalized_audio(args.audio) as normalized, sf.SoundFile(normalized) as audio, torch.inference_mode():
        rate = audio.samplerate
        frame_windows(len(audio), rate, 30.0)
        def transcribe_window(left, right):
            audio.seek(left)
            sample = audio.read(right - left, dtype="float32")
            if len(sample) != right - left:
                raise ValueError("Normalized audio is truncated")
            if not has_nonzero_samples(sample):
                return
            inputs = processor.apply_transcription_request(sample, language=language).to(model.device, dtype=model.dtype)
            result = model.generate(**inputs, return_alignment_logits=True, max_new_tokens=1024, forced_eos_token_id=None)
            if not generation_finished(
                result.sequences.tolist(), inputs["decoder_input_ids"].shape[-1],
                model.generation_config.eos_token_id, model.generation_config.pad_token_id,
            ):
                if right - left > 5 * rate:
                    middle = (left + right) // 2
                    transcribe_window(left, middle)
                    transcribe_window(middle, right)
                else:
                    failed_windows.append({"start": left / rate, "end": right / rate, "reason": "decoder-token-budget"})
                return
            text = processor.decode(result.sequences, skip_special_tokens=True)[0].strip()
            if not text:
                return
            alignment = processor.align_word_timestamps(
                text, result.alignment_logits, inputs["attention_mask"], language=language,
                audio_chunk_index=inputs["audio_chunk_index"],
            )
            row = timestamped_window(text, alignment, left / rate, (right - left) / rate)
            if row is not None:
                rows.append(row)

        for left, right in silence_aware_windows(audio, rate, 30.0):
            transcribe_window(left, right)

    if failed_windows:
        raise ValueError(f"Cohere decoder exhausted its token budget in {len(failed_windows)} short windows")

    sources = {row["timestampSource"] for row in rows}
    timestamp_source = ("mixed" if len(sources) > 1 else next(iter(sources), "audio-window"))
    output.write(json.dumps({
        "model": args.model, "modelVersion": revision, "runtimeVersion": transformers.__version__,
        "device": "cuda", "deviceName": torch.cuda.get_device_name(0), "resourcePolicy": policy,
        "runtimeThreads": threads, "language": language or "auto", "requestedLanguage": args.language,
        "segments": rows, "text": " ".join(row["text"] for row in rows), "timestampSource": timestamp_source,
        "streaming": False, "wallSeconds": time.monotonic() - started,
    }, ensure_ascii=True, allow_nan=False) + "\n")
    output.flush()


if __name__ == "__main__":
    main()
