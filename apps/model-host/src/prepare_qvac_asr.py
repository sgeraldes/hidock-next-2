"""Prepare QVAC's pinned Windows CPU CLI and official Q8_0 model."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
from urllib.request import urlopen

ENGINE = '931b63be72e825671e3adc996139dd3a755d39a6'
GGML = '3cefcca8107194a372f015b13f27cd1aac301b67'
BACKEND = 'cpu-avx2'
CHECKPOINTS = {
    'qvac/TranscribePsy2-0.6B-ggufs': (
        '73eabe20227ab95d3bc4610331e62758df8614a0', 'transcribepsy2-0.6b-q8_0.gguf',
        'e214ad8a0ffbb3001d9e8148b925cf39590f5ae680b37a2a1a0e85aae50c65f4', 749639392,
    ),
    'qvac/TranscribePsy2-250M-EU-sub-ggufs': (
        'f1e93df6b578d31f9f48a74b588f3de6c7206cab', 'transcribepsy2-250m-eu-sub-q8_0.gguf',
        '83192e316b0049561715e7793ae457454b271c4aa768ac374200a357bfcea15f', 304893824,
    ),
}


def sha256(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def fetch(url, destination, checksum):
    if destination.is_file() and sha256(destination) == checksum:
        return
    with tempfile.TemporaryDirectory(dir=destination.parent) as temporary:
        file = Path(temporary) / destination.name
        with urlopen(url, timeout=60) as source, file.open('wb') as output:
            shutil.copyfileobj(source, output, 1024 * 1024)
        if sha256(file) != checksum:
            raise ValueError(f'QVAC artifact checksum mismatch for {destination.name}')
        os.replace(file, destination)


def run(command, timeout=900):
    subprocess.run(command, check=True, stdin=subprocess.DEVNULL, timeout=timeout)


def prepare_engine(runtime):
    executable = runtime / 'parakeet.exe'
    manifest = runtime / 'hidock-manifest.json'
    if executable.is_file() and manifest.is_file():
        installed = json.loads(manifest.read_text(encoding='utf-8'))
        if installed == {'engine': ENGINE, 'ggml': GGML, 'backend': BACKEND, 'exeSha256': sha256(executable)}:
            return
    cmake = shutil.which('cmake')
    tar = shutil.which('tar')
    if not cmake or not tar:
        raise RuntimeError('QVAC preparation requires CMake on PATH, Windows tar, and Visual Studio C++ tools')
    with tempfile.TemporaryDirectory(prefix='qvac-build-', dir=runtime) as temporary:
        work = Path(temporary)
        for repository, revision, checksum in (
            ('qvac-fabric-speech.cpp', ENGINE, 'e7587fc306bfb56727f46a0091f215be6fffe0e9206b24437a4a1985a111e278'),
            ('qvac-fabric-llm.cpp', GGML, '639ed92f7358ac33a5a059413abd6594ec536a795740c947b139dc9dc75f7b3c'),
        ):
            archive = work / (repository + '.tar.gz')
            fetch(f'https://codeload.github.com/tetherto/{repository}/tar.gz/{revision}', archive, checksum)
            run([tar, '-xzf', str(archive), '-C', str(work)], 180)
        source = work / f'qvac-fabric-speech.cpp-{ENGINE}' / 'engines' / 'parakeet'
        shutil.copytree(work / f'qvac-fabric-{GGML}' / 'ggml', source / 'ggml')
        build = work / 'compile'
        run([cmake, '-S', str(source), '-B', str(build), '-A', 'x64',
             '-DBUILD_SHARED_LIBS=OFF', '-DPARAKEET_BUILD_TESTS=OFF',
             '-DPARAKEET_BUILD_EXAMPLES=OFF', '-DGGML_OPENMP=OFF',
             '-DGGML_NATIVE=OFF', '-DGGML_AVX2=ON', '-DGGML_AVX512=OFF'])
        run([cmake, '--build', str(build), '--config', 'Release', '--target', 'parakeet-cli', '--parallel', '4'])
        built = build / 'Release' / 'parakeet.exe'
        proof = work / manifest.name
        proof.write_text(json.dumps({'engine': ENGINE, 'ggml': GGML, 'backend': BACKEND,
                                     'exeSha256': sha256(built)}), encoding='utf-8')
        os.replace(built, executable)
        os.replace(proof, manifest)


def prepare(root, model):
    runtime = root / 'runtime' / 'asr-qvac'
    models = root / 'models' / 'qvac'
    runtime.mkdir(parents=True, exist_ok=True)
    models.mkdir(parents=True, exist_ok=True)
    prepare_engine(runtime)
    revision, name, checksum, _ = CHECKPOINTS[model]
    fetch(f'https://huggingface.co/{model}/resolve/{revision}/{name}', models / name, checksum)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root', required=True, type=Path)
    parser.add_argument('--model', required=True, choices=CHECKPOINTS)
    args = parser.parse_args()
    prepare(args.root.resolve(), args.model)
