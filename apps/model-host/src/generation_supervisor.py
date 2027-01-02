"""Own the native text generation process inside a fail-closed Windows resource Job."""
import argparse
import importlib.util
import json
import re
from pathlib import Path
import subprocess
import sys
import threading


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument('--policy', required=True)
    parser.add_argument('--exe', required=True)
    parser.add_argument('--model', required=True)
    parser.add_argument('--port', required=True, type=int)
    parser.add_argument('--benchmark-alias')
    parser.add_argument('--low-reasoning', action='store_true')
    parser.add_argument('--gpu-layers-expected', type=int)
    args = parser.parse_args()
    if sys.platform != 'win32' or not 1024 <= args.port <= 65535:
        raise ValueError('Native Windows and a loopback port are required')
    if not Path(args.exe).is_file() or not Path(args.model).is_file():
        raise ValueError('Prepared executable and model are required')
    spec = importlib.util.spec_from_file_location('resource_policy', args.policy)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    policy = module.apply_resource_policy()
    print(json.dumps({'resourcePolicy': policy}), flush=True)
    benchmark_flags = []
    if args.benchmark_alias:
        benchmark_flags = ['--alias', args.benchmark_alias, '--fit', 'off', '--flash-attn', 'on',
                           '--log-verbosity', '5']
    template_flags = ['--chat-template-kwargs', '{"enable_thinking":false}']
    if args.low_reasoning:
        template_flags = ['--reasoning', 'on', '--reasoning-effort', 'low', '--no-reasoning-preserve']
    child = subprocess.Popen([args.exe, '--model', args.model, '--host', '127.0.0.1',
                              '--port', str(args.port), '--device', 'CUDA0', '--gpu-layers', 'all',
                              '--threads', str(policy['threads']), '--parallel', '1', '--ctx-size', '8192',
                              '--n-predict', '2048', '--no-context-shift', '--jinja',
                              *template_flags, *benchmark_flags],
                             stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                             stderr=subprocess.PIPE, creationflags=subprocess.CREATE_NO_WINDOW)
    print(json.dumps({'nativePid': child.pid}), flush=True)
    stopped = threading.Event()
    stderr_tail = bytearray()
    def drain_stderr() -> None:
        while True:
            chunk = child.stderr.readline()
            if not chunk:
                break
            if args.gpu_layers_expected:
                layers = re.search(rb'offloaded (\d+)/(\d+) layers', chunk)
                if layers and all(int(value) == args.gpu_layers_expected for value in layers.groups()):
                    print(json.dumps({'cudaLayers': args.gpu_layers_expected}), flush=True)
            stderr_tail.extend(chunk)
            del stderr_tail[:-4000]
    reader = threading.Thread(target=drain_stderr, daemon=True)
    reader.start()
    # Node closes the pipe on disconnect, cancellation or shutdown. Native descendants
    # also die when this supervisor exits and its kill-on-close Job handle closes.
    def wait_for_close() -> None:
        sys.stdin.buffer.read(1)
        stopped.set()
        if child.poll() is None:
            child.kill()
    threading.Thread(target=wait_for_close, daemon=True).start()
    try:
        code = child.wait(timeout=125)
        reader.join(timeout=1)
        print(json.dumps({'nativeExitCode': code, 'nativeTerminatedOnStop': stopped.is_set(),
                          'nativeStderrTail': stderr_tail.decode('utf-8', errors='replace')}, ensure_ascii=True), flush=True)
        raise SystemExit(0 if stopped.is_set() else code)
    except subprocess.TimeoutExpired:
        child.kill()
        child.wait(timeout=5)
        print(json.dumps({'nativeExitCode': child.returncode, 'forcedTermination': True}), flush=True)
        raise SystemExit(124)


if __name__ == '__main__':
    main()
