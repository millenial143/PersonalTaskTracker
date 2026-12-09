#!/usr/bin/env python3
"""Explicit, project-local server/ASR dependency preparation (Linux x86_64)."""
from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import urllib.request

ROOT = Path(__file__).resolve().parents[1]
CACHE = ROOT / ".cache/mobile-tools"
UV = CACHE / "uv-bootstrap/bin/uv"
PYTHON = CACHE / "services-venv/bin/python"
MODEL = CACHE / "models/whisper-medium"
REQUIREMENTS = ROOT / "tooling/requirements-services.txt"
LOCK = ROOT / "tooling/requirements-services.lock"
RUST_MANIFEST = ROOT / "tooling/server-smoke/Cargo.toml"
UV_VERSION = "0.9.18"
PYTHON_VERSION = "3.12.12"
MODEL_REVISION = "08e178d48790749d25932bbc082711ddcfdfbc4f"
MODEL_FILES = {
    "config.json": (2257, "3622a2ddc41ec0e0fd4e68c13c6830f03b90c38d89aaad184de02c8c642cf807"),
    "model.bin": (1527906378, "9b45e1009dcc4ab601eff815b61d80e60ce3fd8c74c1a14f4a282258286b51ae"),
    "tokenizer.json": (2203239, "fb7b63191e9bb045082c79fd742a3106a12c99513ab30df4a0d47fa6cb6fd0ab"),
    "vocabulary.txt": (459861, "34ce3fe1c5041027b3f8d42912270993f986dbc4bb34cf27f951e34a1e453913"),
}


def environment() -> dict[str, str]:
    env = os.environ.copy()
    env.update({
        "UV_CACHE_DIR": str(CACHE / "uv-cache"),
        "UV_PYTHON_INSTALL_DIR": str(CACHE / "python"),
        "UV_PYTHON_BIN_DIR": str(CACHE / "bin"),
        "UV_NO_CONFIG": "1",
        "PIP_DISABLE_PIP_VERSION_CHECK": "1",
        "PIP_CACHE_DIR": str(CACHE / "pip-cache"),
        "CARGO_HOME": str(CACHE / "cargo-home"),
        "CARGO_TARGET_DIR": str(CACHE / "server-target"),
        "CARGO_BUILD_JOBS": "2",
        "HF_HOME": str(CACHE / "huggingface"),
        "HF_HUB_DISABLE_TELEMETRY": "1",
        "DO_NOT_TRACK": "1",
    })
    return env


def run(*args: object, timeout: int = 1800, quiet_stdout: bool = False) -> None:
    command = [str(arg) for arg in args]
    print("+ " + " ".join(command), flush=True)
    subprocess.run(command, cwd=ROOT, env=environment(), check=True, timeout=timeout,
                   stdout=subprocess.DEVNULL if quiet_stdout else None)


def verified(path: Path, size: int, digest: str) -> bool:
    if not path.is_file() or path.is_symlink() or path.stat().st_size != size:
        return False
    hasher = hashlib.sha256()
    with path.open("rb") as source:
        for chunk in iter(lambda: source.read(8 * 1024 * 1024), b""):
            hasher.update(chunk)
    return hasher.hexdigest() == digest


def prepare_model(source: Path | None) -> None:
    if source is not None:
        source = source.expanduser().resolve(strict=True)
        # Inspect only the four public model artifacts, never recordings or transcripts.
        for name, (size, digest) in MODEL_FILES.items():
            if not verified(source / name, size, digest):
                raise RuntimeError(f"Source model checksum mismatch: {name}")
    MODEL.mkdir(parents=True, exist_ok=True)
    for name, (size, digest) in MODEL_FILES.items():
        destination = MODEL / name
        if verified(destination, size, digest):
            print(f"Model verified: {name}", flush=True)
            continue
        fd, temporary_name = tempfile.mkstemp(prefix=f".{name}.", dir=MODEL)
        temporary = Path(temporary_name)
        try:
            with os.fdopen(fd, "wb") as target:
                if source is not None:
                    with (source / name).open("rb") as incoming:
                        shutil.copyfileobj(incoming, target, 8 * 1024 * 1024)
                else:
                    url = f"https://huggingface.co/Systran/faster-whisper-medium/resolve/{MODEL_REVISION}/{name}?download=true"
                    print(f"Downloading pinned Whisper medium: {name}", flush=True)
                    with urllib.request.urlopen(url, timeout=120) as incoming:
                        shutil.copyfileobj(incoming, target, 8 * 1024 * 1024)
            if not verified(temporary, size, digest):
                raise RuntimeError(f"Downloaded/copied model checksum mismatch: {name}")
            os.replace(temporary, destination)
        finally:
            temporary.unlink(missing_ok=True)
    (MODEL / "provenance.json").write_text(json.dumps({
        "repository": "Systran/faster-whisper-medium", "revision": MODEL_REVISION,
        "files": {name: {"size": size, "sha256": digest} for name, (size, digest) in MODEL_FILES.items()},
    }, indent=2) + "\n")


def install(source: Path | None) -> None:
    CACHE.mkdir(parents=True, exist_ok=True)
    missing = [command for command in ("cargo", "cc", "ffmpeg") if not shutil.which(command)]
    if missing:
        raise RuntimeError(f"Missing prerequisites: {', '.join(missing)}; no system packages are changed")
    if not UV.is_file():
        run(sys.executable, "-m", "venv", CACHE / "uv-bootstrap")
        run(CACHE / "uv-bootstrap/bin/python", "-m", "pip", "install", "--no-deps", f"uv=={UV_VERSION}")
    version = subprocess.check_output([str(UV), "--version"], text=True).strip()
    if version != f"uv {UV_VERSION}":
        raise RuntimeError(f"Expected uv {UV_VERSION}, found {version}")
    run(UV, "python", "install", PYTHON_VERSION)
    if not PYTHON.is_file():
        run(UV, "venv", "--python", PYTHON_VERSION, CACHE / "services-venv")
    run(PYTHON, "-c", f"import platform; assert platform.python_version() == '{PYTHON_VERSION}', platform.python_version()")
    if not LOCK.is_file():
        run(UV, "pip", "compile", REQUIREMENTS.relative_to(ROOT),
            "--python", PYTHON.relative_to(ROOT), "--generate-hashes",
            "--output-file", LOCK.relative_to(ROOT), "--quiet")
    run(UV, "pip", "sync", "--python", PYTHON, "--require-hashes", LOCK)
    run(UV, "pip", "check", "--python", PYTHON)
    prepare_model(source)
    # First preparation creates the fixture lockfile. Subsequent installs retain it.
    args = ["cargo", "+stable", "fetch", "--manifest-path", str(RUST_MANIFEST)]
    if RUST_MANIFEST.with_name("Cargo.lock").exists():
        args.append("--locked")
    run(*args)
    print("Services installed. Run ./prepare-services.sh smoke to compile and exercise them.")


def check() -> None:
    if not PYTHON.is_file() or not UV.is_file():
        raise RuntimeError("Services are not installed; run ./prepare-services.sh install")
    run(PYTHON, ROOT / "tooling/smoke_services.py", "check")
    run(UV, "pip", "check", "--python", PYTHON)
    for name, (size, digest) in MODEL_FILES.items():
        if not verified(MODEL / name, size, digest):
            raise RuntimeError(f"Model missing or checksum mismatch: {name}")
    run("cargo", "+stable", "metadata", "--manifest-path", RUST_MANIFEST,
        "--locked", "--offline", "--format-version", "1", "--no-deps", quiet_stdout=True)
    print("Rust fixture metadata and lockfile verified offline")
    print(f"Pinned Whisper medium verified: {MODEL_REVISION}")


def smoke() -> None:
    check()
    run(PYTHON, ROOT / "tooling/smoke_services.py", "smoke")
    run("cargo", "+stable", "test", "--manifest-path", RUST_MANIFEST, "--locked", "--offline")
    print("CPU ASR and isolated Rust HTTP toolchain smoke passed. No user data was used.")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    installer = sub.add_parser("install", help="Explicitly download pinned tools/dependencies/model into .cache/mobile-tools")
    installer.add_argument("--model-source", type=Path, help="Copy only four checksum-verified model files from this local directory")
    sub.add_parser("check", help="Verify installed dependencies/model without downloads")
    sub.add_parser("smoke", help="Run synthetic CPU ASR and compile/run isolated Rust HTTP fixture offline")
    args = parser.parse_args()
    try:
        if args.command == "install":
            install(args.model_source)
        elif args.command == "check":
            check()
        else:
            smoke()
    except (OSError, RuntimeError, subprocess.SubprocessError) as error:
        print(f"Service toolchain error: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
