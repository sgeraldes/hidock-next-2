"""Stream 16 kHz PCM from the decoder with isolated recurrent state per source."""
import hashlib
import json
from pathlib import Path
import sys

import numpy as np
import onnxruntime as ort


def load(path: str) -> ort.InferenceSession:
    data = Path(path).read_bytes()
    if hashlib.sha256(data).hexdigest() != "1a153a22f4509e292a94e67d6f9b85e8deb25b4988682b7e174c65279d8788e3":
        raise ValueError("Unexpected Silero VAD 6.2 artifact")
    opts = ort.SessionOptions()
    opts.intra_op_num_threads = opts.inter_op_num_threads = 1
    return ort.InferenceSession(data, sess_options=opts, providers=["CPUExecutionProvider"])


def detect(session: ort.InferenceSession, channels: int, sensitivity: str, live: bool = False) -> dict:
    state = np.zeros((2, channels, 128), np.float32)
    context = np.zeros((channels, 64), np.float32)
    spans = [[] for _ in range(channels)]
    threshold = {"high": 0.35, "standard": 0.5, "low": 0.65, "adaptive": 0.5}[sensitivity]
    previous = [None] * channels
    frames = 0
    while block := sys.stdin.buffer.read(1024 * channels):
        samples = np.frombuffer(block, dtype="<i2").reshape(-1, channels).T
        count = samples.shape[1]
        audio = np.pad(samples.astype(np.float32) / 32768, ((0, 0), (0, 512 - count)))
        probability, state = session.run(None, {
            "input": np.concatenate((context, audio), axis=1), "state": state, "sr": np.array(16000, dtype=np.int64)
        })
        context = audio[:, -64:]
        for lane, prob in enumerate(probability.flatten()):
            if not np.isfinite(prob):
                raise ValueError("Invalid speech probability")
            intervals = spans[lane]
            continuing = intervals and frames - intervals[-1][1] <= 4000
            active = bool(prob >= (0.35 if sensitivity == "adaptive" and continuing else threshold))
            if live and previous[lane] != active:
                print(json.dumps([lane, frames, active]), flush=True)
                previous[lane] = active
            if not active:
                continue
            if intervals and frames - intervals[-1][1] <= 4000:
                intervals[-1][1] = frames + count
            else:
                if live:
                    intervals.clear()
                intervals.append([frames, frames + count])
        frames += count
    if not frames:
        raise ValueError("Empty audio")
    return {"frames": frames, "spans": spans}


if __name__ == "__main__":
    model = load(sys.argv[1])
    if sys.argv[3:] == ["probe"]:
        model.run(None, {"input": np.zeros((2, 576), np.float32), "state": np.zeros((2, 2, 128), np.float32),
                         "sr": np.array(16000, dtype=np.int64)})
    elif sys.argv[4:] == ["live"]:
        detect(model, 2, sys.argv[3], live=True)
    else:
        print(json.dumps(detect(model, int(sys.argv[2]), sys.argv[3] if len(sys.argv) > 3 else "standard")))
