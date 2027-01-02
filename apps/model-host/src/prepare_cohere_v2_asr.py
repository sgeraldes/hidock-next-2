"""Download only inference artifacts from one resolved official checkpoint revision."""
import argparse
import json
from pathlib import Path
import re
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from cohere_v2_asr_worker import CHECKPOINT_FILES, MODELS, TRANSFORMERS_VERSION, validate_files


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--root", type=Path, required=True)
    parser.add_argument("--model", choices=MODELS, required=True)
    parser.add_argument("--site-dir", type=Path, required=True)
    args = parser.parse_args()
    sys.path.insert(0, str(args.site_dir.resolve(strict=True)))
    import torch
    from torchaudio.functional import forced_align
    from huggingface_hub import HfApi, snapshot_download

    if not torch.cuda.is_available() or not torch.cuda.is_bf16_supported(including_emulation=False):
        raise RuntimeError("Cohere Transcribe 2 requires a CUDA GPU with native bfloat16 support")
    # Import alone does not prove the Windows wheel contains the CPU alignment operator.
    forced_align(torch.zeros(1, 2, 2), torch.ones(1, 1, dtype=torch.int64))
    revision = HfApi().model_info(args.model).sha
    if not revision or not re.fullmatch("[a-f0-9]{40}", revision):
        raise RuntimeError("Could not resolve an official Cohere checkpoint revision")
    destination = args.root / "models" / args.model.split("/")[-1]
    manifest = destination / "hidock-manifest.json"
    # If a replacement fails midway, its previous readiness proof must fail closed.
    manifest.unlink(missing_ok=True)
    snapshot_download(
        args.model, revision=revision, local_dir=destination, max_workers=2, allow_patterns=list(CHECKPOINT_FILES),
    )
    validate_files(destination)
    temporary = manifest.with_suffix(".tmp")
    temporary.write_text(json.dumps({
        "model": args.model, "revision": revision, "transformers": TRANSFORMERS_VERSION,
    }), encoding="utf-8")
    temporary.replace(manifest)


if __name__ == "__main__":
    main()
