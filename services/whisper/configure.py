#!/usr/bin/env python3
"""Generate standalone GPU Whisper HTTPS deployment; never start Docker or install drivers."""
from __future__ import annotations

import argparse
import getpass
import ipaddress
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import sys
import tempfile

ROOT = Path(__file__).resolve().parent
ENGINES = ("openai", "faster")
MODELS = ("tiny", "base", "small", "medium", "large-v3")


def ask(label: str, default: str) -> str:
    return input(f"{label} [{default}]: ").strip() or default


def server_address(value: str) -> str:
    value = value.strip()
    if value.startswith("[") and value.endswith("]"):
        value = value[1:-1]
    try:
        ipaddress.ip_address(value)
        return value
    except ValueError:
        if len(value) > 253 or not all(re.fullmatch(r"[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?", label) for label in value.split(".")):
            raise ValueError("Укажите домен или IP без протокола, пути и порта")
        return value.lower()


def token(value: str) -> str:
    if not value or len(value.encode("utf-8")) > 4096 or any(char.isspace() or ord(char) < 32 or ord(char) == 127 for char in value):
        raise ValueError("Ключ обработки должен содержать 1–4096 символов без пробелов")
    return value


def write_new(path: Path, data: bytes) -> None:
    descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o666)
    try:
        with os.fdopen(descriptor, "wb") as stream:
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
    except BaseException:
        path.unlink(missing_ok=True)
        raise


def publish_configuration(directory: Path, files: dict[str, bytes], overwrite: set[str]) -> None:
    staging = Path(tempfile.mkdtemp(prefix=".configure-", dir=directory))
    backup = staging / "previous"
    backup.mkdir()
    installed: list[Path] = []
    saved: list[Path] = []
    cleanup = True
    try:
        # Prepare every new file before moving any existing configuration.
        for name, data in files.items():
            write_new(staging / name, data)
        for name, data in files.items():
            target = directory / name
            if target.is_symlink() or (target.exists() and not target.is_file()):
                raise ValueError(f"{name} должен быть обычным файлом")
            if target.exists():
                if name not in overwrite:
                    raise FileExistsError(f"{name} появился во время настройки; повторите генерацию")
                os.replace(target, backup / name)
                saved.append(target)
                os.replace(staging / name, target)
            else:
                # O_EXCL also protects new destinations from concurrent writers.
                write_new(target, data)
            installed.append(target)
        descriptor = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(descriptor)
        finally:
            os.close(descriptor)
    except BaseException:
        failures = []
        for target in reversed(installed):
            try:
                target.unlink(missing_ok=True)
            except OSError:
                failures.append(target.name)
        for target in reversed(saved):
            try:
                os.replace(backup / target.name, target)
            except OSError:
                failures.append(target.name)
        if failures:
            cleanup = False
            raise OSError(f"Не удалось полностью восстановить конфигурацию. Прежние файлы сохранены в {backup}") from None
        raise
    finally:
        if cleanup:
            shutil.rmtree(staging, ignore_errors=True)


def existing_project(directory: Path) -> str | None:
    """Keep the deployed volume namespace when regenerating old configurations."""
    names = set()
    compose = directory / "compose.yaml"
    if compose.is_file() and not compose.is_symlink():
        try:
            value = json.loads(compose.read_text()).get("name")
        except (json.JSONDecodeError, AttributeError):
            value = None  # Handwritten YAML may still identify its project in .env.
        if isinstance(value, str) and value:
            names.add(value)
    dotenv = directory / ".env"
    if dotenv.is_file() and not dotenv.is_symlink():
        for line in dotenv.read_text().splitlines():
            if line.startswith("COMPOSE_PROJECT_NAME="):
                value = line.split("=", 1)[1].strip().strip("\"'")
                if value:
                    names.add(value)
    if len(names) > 1:
        raise ValueError("Имя проекта в compose.yaml и .env различается; явно укажите --project")
    if compose.is_file() and not compose.is_symlink() and not names:
        raise ValueError("Не удалось определить имя существующего Compose-проекта; явно укажите --project, чтобы сохранить тома")
    return next(iter(names), None)


def configured_key(directory: Path) -> str | None:
    path = directory / "runtime.env"
    if path.is_file() and not path.is_symlink():
        for line in path.read_text().splitlines():
            if line.startswith("PTS_ASR_KEY="):
                return token(line.split("=", 1)[1])
    return None


def configured_choice(directory: Path, name: str, choices: tuple[str, ...], default: str) -> str:
    path = directory / "runtime.env"
    value = default
    if path.is_file() and not path.is_symlink():
        for line in path.read_text().splitlines():
            if line.startswith(name + "="):
                value = line.split("=", 1)[1]
    if value not in choices:
        raise ValueError(f"Сохранённое {name} не поддерживается; задайте новое значение явно")
    return value


def generate(args: argparse.Namespace) -> None:
    directory = args.output.resolve()
    if not directory.is_dir() or not all((directory / name).is_file() for name in ("Dockerfile", "app.py", "requirements.txt")):
        raise ValueError("--output должен указывать на самостоятельную папку whisper с Dockerfile, app.py и requirements.txt")
    if args.project is None:
        args.project = existing_project(directory) or "pts-whisper"
    names = ("compose.yaml", ".env", "runtime.env", "Caddyfile")
    existing = set()
    for name in names:
        path = directory / name
        if path.is_symlink() or (path.exists() and not path.is_file()):
            raise ValueError(f"{name} должен быть обычным файлом")
        if path.exists():
            existing.add(name)
    if existing:
        print("Внимание: будут перезаписаны файлы конфигурации: " + ", ".join(name for name in names if name in existing))
        print("Настройки HTTPS и GPU будут заменены; имя Compose-проекта, ключ, движок и модель сохраняются, если не заданы новые.")
        try:
            confirmed = input("Для перезаписи введите y: ").strip().lower() == "y"
        except EOFError:
            confirmed = False
        if not confirmed:
            print("Настройка отменена. Существующие файлы сохранены.")
            return
    args.engine = getattr(args, "engine", None) or configured_choice(directory, "PTS_ASR_ENGINE", ENGINES, "openai")
    args.model = getattr(args, "model", None) or configured_choice(directory, "PTS_ASR_MODEL", MODELS, "medium")
    args.gpu_mode = getattr(args, "gpu_mode", None) or configured_choice(directory, "PTS_GPU_MODE", ("dedicated", "shared"), "dedicated")
    args.gpu_state_dir = getattr(args, "gpu_state_dir", None)
    if args.gpu_state_dir is None:
        previous = directory / "runtime.env"
        if previous.is_file():
            args.gpu_state_dir = next((line.split("=", 1)[1] for line in previous.read_text().splitlines() if line.startswith("PTS_GPU_HOST_STATE_DIR=")), None)
    if not args.non_interactive:
        args.address = ask("Домен или IP машины Whisper", args.address)
        args.bind = ask("IP интерфейса (0.0.0.0 для доступа с другой машины)", args.bind)
        args.https_port = int(ask("HTTPS-порт", str(args.https_port)))
        args.tls = ask("Сертификат: internal (IP/локальная сеть) или public (публичный домен)", args.tls)
        args.engine = ask("Движок: openai (официальный Whisper) или faster (faster-whisper)", args.engine)
        args.model = ask("Модель: tiny, base, small, medium или large-v3", args.model)
        args.gpu_device = ask("ID NVIDIA GPU, пусто — первая доступная GPU", args.gpu_device)
        args.gpu_mode = ask("Режим GPU: dedicated или shared с LLM на той же машине", args.gpu_mode)
        if args.gpu_mode == "shared":
            args.gpu_state_dir = ask("Общий абсолютный локальный каталог GPU (тот же у LLM)", args.gpu_state_dir or "/srv/pts/gpu0")
    if args.engine not in ENGINES or args.model not in MODELS:
        raise ValueError("Выберите движок openai/faster и модель tiny/base/small/medium/large-v3")
    address = server_address(args.address)
    try:
        ipaddress.ip_address(args.bind)
    except ValueError as error:
        raise ValueError("--bind должен быть IP-адресом интерфейса") from error
    if args.tls not in {"internal", "public"}:
        raise ValueError("Режим TLS: internal или public")
    if not all(1 <= port <= 65535 for port in (args.https_port, args.http_port)) or args.https_port == args.http_port:
        raise ValueError("HTTP/HTTPS-порты должны различаться и быть от 1 до 65535")
    if not re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,50}", args.project):
        raise ValueError("Имя Compose-проекта: строчные латинские буквы, цифры, дефис или подчёркивание")
    if args.tls == "public":
        try:
            ipaddress.ip_address(address)
        except ValueError:
            if address == "localhost" or "." not in address:
                raise ValueError("Для public-режима нужен публичный домен")
        else:
            raise ValueError("Для IP используйте internal; public-режиму нужен домен")
    device = args.gpu_device.strip()
    if device and not re.fullmatch(r"(?:[0-9]+|(?:GPU|MIG)-[A-Za-z0-9/-]{1,120})", device):
        raise ValueError("--gpu-device: индекс NVIDIA GPU либо GPU-/MIG-UUID")
    if args.gpu_mode not in ("dedicated", "shared"):
        raise ValueError("Режим GPU: dedicated или shared")
    state_directory = None
    if args.gpu_mode == "shared":
        if not args.gpu_state_dir or not Path(args.gpu_state_dir).is_absolute() or any(char in str(args.gpu_state_dir) for char in "\n\r$"):
            raise ValueError("Для shared нужен абсолютный локальный --gpu-state-dir без переносов строк и $; одинаковый у Whisper и LLM")
        state_directory = Path(args.gpu_state_dir).resolve()
        from gpu_state import initialize, GpuState
        if getattr(args, "init_gpu_state", False):
            initialize(state_directory, device or "0")
        else:
            # Missing/corrupt state never silently becomes free on regeneration.
            GpuState(state_directory, "whisper", device or "0").snapshot()
    supplied_key = os.environ.get("PTS_ASR_KEY", os.environ.get("LTT_ASR_KEY"))
    if supplied_key is None and not args.non_interactive:
        supplied_key = getpass.getpass("Ключ Whisper (пусто — сохранить существующий или сгенерировать): ") or None
    key = token(supplied_key) if supplied_key is not None else (configured_key(directory) or secrets.token_urlsafe(32))
    reservation = {"driver": "nvidia", "capabilities": ["gpu"]}
    if device:
        reservation["device_ids"] = [device]
    else:
        reservation["count"] = 1
    whisper = {
        "init": True, "image": "pts-whisper:local", "build": {"context": ".", "dockerfile": "Dockerfile", "target": "runtime"},
        "env_file": [{"path": "runtime.env", "format": "raw"}],
        "environment": {"HOME": "/tmp", "XDG_CACHE_HOME": "/tmp/cache", "CUDA_CACHE_PATH": "/tmp/cuda-cache"},
        "volumes": ["model-cache:/models"], "read_only": True,
        "tmpfs": ["/tmp:size=768m,mode=1777"], "cap_drop": ["ALL"],
        "security_opt": ["no-new-privileges:true"], "restart": "unless-stopped", "stop_grace_period": "45s",
        "deploy": {"resources": {"reservations": {"devices": [reservation]}}},
    }
    runtime_gpu = f"PTS_GPU_MODE={args.gpu_mode}\nPTS_GPU_IDLE_SECONDS=10\nPTS_GPU_WAIT_SECONDS=30\nPTS_GPU_STOP_SECONDS=30\n"
    if state_directory:
        whisper["user"] = f"{os.getuid()}:{os.getgid()}"
        whisper["volumes"].append({"type": "bind", "source": str(state_directory), "target": "/gpu-state", "bind": {"create_host_path": False}})
        runtime_gpu += f"PTS_GPU_STATE_DIR=/gpu-state\nPTS_GPU_HOST_STATE_DIR={state_directory}\nPTS_GPU_ID={device or '0'}\n"
    binding = f"[{args.bind}]" if ":" in args.bind else args.bind
    caddy = {
        "image": "caddy:2.10.2-alpine", "ports": [f"{binding}:{args.https_port}:443"],
        "volumes": ["./Caddyfile:/etc/caddy/Caddyfile:ro", "caddy-data:/data", "caddy-config:/config"],
        "depends_on": ["whisper"], "restart": "unless-stopped",
    }
    if args.tls == "public":
        caddy["ports"].append(f"{binding}:{args.http_port}:80")
    host = f"[{address}]" if ":" in address else address
    if args.tls == "internal":
        try:
            default_sni = f"    default_sni {ipaddress.ip_address(address)}\n"
        except ValueError:
            default_sni = ""
        caddyfile = f"{{\n    admin off\n    auto_https disable_redirects\n{default_sni}}}\n{host}:443 {{\n    tls internal\n    reverse_proxy whisper:8000\n}}\n"
    else:
        caddyfile = f"{{\n    admin off\n}}\n{host} {{\n    reverse_proxy whisper:8000\n}}\n"
    compose = {"name": args.project, "services": {"whisper": whisper, "caddy": caddy},
               "volumes": {"model-cache": {}, "caddy-data": {}, "caddy-config": {}}}
    files = {
        "runtime.env": f"PTS_ASR_KEY={key}\nPTS_MODEL_DIR=/models\nPTS_ASR_ENGINE={args.engine}\nPTS_ASR_MODEL={args.model}\n{runtime_gpu}".encode(),
        ".env": f"COMPOSE_PROJECT_NAME={args.project}\n".encode(),
        "compose.yaml": (json.dumps(compose, indent=2) + "\n").encode(),
        "Caddyfile": caddyfile.encode(),
    }
    publish_configuration(directory, files, existing)
    print(f"Созданы compose.yaml, .env, runtime.env и Caddyfile в {directory}")
    print(f"Compose-проект: {args.project}; тома модели и Caddy сохраняются при docker compose down")
    print("Запуск: docker compose up -d --build")
    print(f"Движок: {args.engine}; модель: {args.model}; CUDA GPU")
    print("После повторной генерации: docker compose up -d --force-recreate")
    print(f"Whisper URL для sync-server: https://{host}:{args.https_port}")
    print("Ключ сохранён в runtime.env; перенесите его в PTS_ASR_KEY конфигурации sync-server (он не выводится)")
    if args.tls == "internal":
        print("Экспортируйте публичный CA Caddy и передайте его sync-server; см. README.md")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, default=ROOT, help="Скопированная самостоятельная папка whisper")
    parser.add_argument("--non-interactive", action="store_true", help="Использовать аргументы; ключ из PTS_ASR_KEY либо сохраняется/генерируется")
    parser.add_argument("--address", default="localhost", help="Домен или IP без протокола/порта")
    parser.add_argument("--bind", default="127.0.0.1", help="0.0.0.0 для внешнего доступа")
    parser.add_argument("--https-port", type=int, default=18001)
    parser.add_argument("--http-port", type=int, default=18081, help="Для public: внешний 80 должен вести сюда")
    parser.add_argument("--project", default=None, help="Стабильное имя Compose-проекта/томов")
    parser.add_argument("--tls", choices=("internal", "public"), default="internal")
    parser.add_argument("--engine", choices=ENGINES, default=None, help="Сохранённый движок либо openai при первой настройке")
    parser.add_argument("--model", choices=MODELS, default=None, help="Сохранённая модель либо medium при первой настройке")
    parser.add_argument("--gpu-device", default="", help="Индекс/UUID NVIDIA GPU; по умолчанию одна доступная GPU")
    parser.add_argument("--gpu-mode", choices=("dedicated", "shared"), default=None)
    parser.add_argument("--gpu-state-dir", help="Shared local absolute host directory, identical in both services")
    parser.add_argument("--init-gpu-state", action="store_true", help="Explicit first initialization before either service runs; never resets existing state")
    generate(parser.parse_args())


if __name__ == "__main__":
    try:
        main()
    except (ValueError, RuntimeError, OSError, EOFError, KeyboardInterrupt) as error:
        print(f"Ошибка настройки: {error}", file=sys.stderr)
        raise SystemExit(1)
