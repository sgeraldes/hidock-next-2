"""Apply model controls inside the selected Python environment."""
import os
import runpy
import sys

if __name__ == "__main__":
    if len(sys.argv) < 2:
        raise SystemExit("A target module is required")
    import torch
    threads = max(1, int(os.environ.get("HIDOCK_DIARIZATION_THREADS", "1")))
    torch.set_num_threads(threads)
    torch.set_num_interop_threads(1)
    requested = os.environ.get("ASR_DEVICE", "auto")
    if requested == "auto" or requested.startswith("cuda"):
        os.environ["ASR_DEVICE"] = "cuda:0" if torch.cuda.is_available() else "cpu"
    print(f"[ResourcePolicy] ASR device: {os.environ.get('ASR_DEVICE', 'cpu')}; threads: {threads}", file=sys.stderr, flush=True)
    module = sys.argv[1]
    sys.argv = sys.argv[1:]
    runpy.run_module(module, run_name="__main__", alter_sys=True)
