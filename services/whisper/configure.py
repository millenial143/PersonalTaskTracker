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


def ask_valid(label, default, validate):
    """Retry only this field. EOF/Ctrl+C intentionally escape to main."""
    while True:
        try:
            return validate(ask(label, str(default)))
        except (ValueError, OSError, RuntimeError) as error:
            print(f"Ошибка: {error}. Повторите ввод этого параметра.")


def choice(value, options, label):
    if value not in options:
        raise ValueError(f"{label}: выберите {' / '.join(options)}")
    return value


def port(value, other=None):
    try:
        number = int(value)
    except (ValueError, TypeError):
        raise ValueError("Порт должен быть целым числом от 1 до 65535") from None
    if not 1 <= number <= 65535 or number == other:
        raise ValueError("HTTP/HTTPS-порты должны различаться и быть от 1 до 65535")
    return number


def bind_address(value):
    try:
        return str(ipaddress.ip_address(value))
    except ValueError:
        raise ValueError("IP интерфейса должен быть IPv4 или IPv6, например 0.0.0.0") from None


def public_address(value):
    value = server_address(value)
    try:
        ipaddress.ip_address(value)
    except ValueError:
        if value != "localhost" and "." in value:
            return value
    raise ValueError("Для public нужен публичный домен; для IP используйте internal")


def gpu_device(value):
    value = value.strip()
    if value and not re.fullmatch(r"(?:[0-9]+|(?:GPU|MIG)-[A-Za-z0-9/-]{1,120})", value):
        raise ValueError("GPU: индекс NVIDIA GPU либо GPU-/MIG-UUID")
    return value


def project_name(value):
    if not re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,50}", value):
        raise ValueError("Имя Compose-проекта: строчные латинские буквы, цифры, дефис или подчёркивание")
    return value


def shared_directory(value, gpu_id, initialize_allowed=False, interactive=False):
    from gpu_state import initialize, GpuState, GpuStateError
    if not value or not Path(value).is_absolute() or any(char in str(value) for char in "\n\r$"):
        raise ValueError("Для shared нужен абсолютный локальный --gpu-state-dir без переносов строк и $; одинаковый у Whisper и LLM")
    directory = Path(value).resolve()
    required = {"state.json", "transition.lock", "whisper.instance.lock", "llm.instance.lock", "whisper.worker.lock"}
    try:
        try:
            entries = {item.name for item in directory.iterdir()}
        except FileNotFoundError:
            entries = set()
        if not entries:
            if not initialize_allowed and interactive:
                print("Это новый каталог GPU. Инициализировать его можно только до первого запуска обоих сервисов.")
                initialize_allowed = input("Для создания начального состояния GPU введите y: ").strip().lower() == "y"
            if not initialize_allowed:
                raise ValueError("Каталог GPU ещё не инициализирован. Выберите существующий общий каталог; для первой настройки используйте --init-gpu-state или подтвердите создание вводом y")
            initialize(directory, gpu_id)
        else:
            missing = required - entries
            if missing:
                raise ValueError("В существующем каталоге GPU отсутствуют файлы: " + ", ".join(sorted(missing)) + ". Это не новая установка; автоматический сброс запрещён. Проверьте путь и восстановите исходный каталог после остановки сервисов")
        for name in required:
            path = directory / name
            if path.is_symlink() or not path.is_file():
                raise ValueError(f"GPU: {name} должен быть обычным файлом")
            if not os.access(path, os.R_OK | os.W_OK):
                raise PermissionError("GPU protocol file is not writable")
        if not os.access(directory, os.R_OK | os.W_OK | os.X_OK):
            raise PermissionError("GPU directory is not writable")
        GpuState(directory, "whisper", gpu_id).snapshot()
    except PermissionError:
        raise ValueError("Нет прав чтения/записи каталога GPU или его файлов. Оба API должны работать с одним UID:GID пользователя конфигуратора; проверьте владельца и права, затем повторите этот путь. Права автоматически не меняются") from None
    except GpuStateError as error:
        cause = error
        while cause.__cause__ is not None:
            cause = cause.__cause__
        if isinstance(cause, PermissionError):
            raise ValueError("Нет доступа к файлам GPU. Проверьте владельца и права для одного UID:GID обоих API; затем повторите путь") from None
        raise ValueError("Состояние GPU повреждено, несовместимо с выбранным GPU ID или изменилось во время проверки. Проверьте правильный общий каталог и GPU ID; состояние не сброшено. Инициализация не является восстановлением") from None
    except OSError as error:
        raise ValueError(f"Каталог GPU недоступен: {error.strerror or type(error).__name__}. Проверьте путь и права; состояние не сброшено") from None
    return directory


def server_address(value: str) -> str:
    value = value.strip()
    if value.startswith("[") and value.endswith("]"):
        value = value[1:-1]
    try:
        ipaddress.ip_address(value)
        return value
    except ValueError:
        if re.fullmatch(r"[0-9.]+", value):
            raise ValueError("Некорректный IPv4-адрес") from None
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


def configured_choice(directory: Path, name: str, choices: tuple[str, ...], default: str, strict=True) -> str:
    path = directory / "runtime.env"
    value = default
    if path.is_file() and not path.is_symlink():
        for line in path.read_text().splitlines():
            if line.startswith(name + "="):
                value = line.split("=", 1)[1]
    if strict and value not in choices:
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
    args.engine = getattr(args, "engine", None) or configured_choice(directory, "PTS_ASR_ENGINE", ENGINES, "openai", strict=args.non_interactive)
    args.model = getattr(args, "model", None) or configured_choice(directory, "PTS_ASR_MODEL", MODELS, "medium", strict=args.non_interactive)
    args.gpu_mode = getattr(args, "gpu_mode", None) or configured_choice(directory, "PTS_GPU_MODE", ("dedicated", "shared"), "dedicated", strict=args.non_interactive)
    args.gpu_state_dir = getattr(args, "gpu_state_dir", None)
    if args.gpu_state_dir is None:
        previous = directory / "runtime.env"
        if previous.is_file():
            args.gpu_state_dir = next((line.split("=", 1)[1] for line in previous.read_text().splitlines() if line.startswith("PTS_GPU_HOST_STATE_DIR=")), None)
    if not args.non_interactive:
        args.address = ask_valid("Домен или IP машины Whisper", args.address, server_address)
        args.bind = ask_valid("IP интерфейса (0.0.0.0 для доступа с другой машины)", args.bind, bind_address)
        args.https_port = ask_valid("HTTPS-порт", args.https_port, port)
        args.tls = ask_valid("Сертификат: internal (IP/локальная сеть) или public (публичный домен)", args.tls,
                             lambda value: choice(value, ("internal", "public"), "TLS"))
        if args.tls == "public":
            try:
                args.address = public_address(args.address)
            except ValueError as error:
                print(f"Ошибка: {error}")
                args.address = ask_valid("Публичный домен машины Whisper", args.address, public_address)
            args.http_port = ask_valid("HTTP-порт для public/ACME", args.http_port, lambda value: port(value, args.https_port))
        else:
            try:
                args.http_port = port(args.http_port, args.https_port)
            except ValueError as error:
                print(f"Ошибка: {error}")
                args.http_port = ask_valid("HTTP-порт", args.http_port, lambda value: port(value, args.https_port))
        args.engine = ask_valid("Движок: openai (официальный Whisper) или faster (faster-whisper)", args.engine,
                                lambda value: choice(value, ENGINES, "Движок"))
        args.model = ask_valid("Модель: tiny, base, small, medium или large-v3", args.model,
                               lambda value: choice(value, MODELS, "Модель"))
        args.gpu_device = ask_valid("ID NVIDIA GPU, пусто — первая доступная GPU", args.gpu_device, gpu_device)
        args.gpu_mode = ask_valid("Режим GPU: dedicated или shared с LLM на той же машине", args.gpu_mode,
                                  lambda value: choice(value, ("dedicated", "shared"), "Режим GPU"))
        try:
            project_name(args.project)
        except ValueError as error:
            print(f"Ошибка: {error}")
            args.project = ask_valid("Имя Compose-проекта", args.project, project_name)
    choice(args.engine, ENGINES, "Движок")
    choice(args.model, MODELS, "Модель")
    address = server_address(args.address)
    args.bind = bind_address(args.bind)
    choice(args.tls, ("internal", "public"), "TLS")
    args.https_port = port(args.https_port)
    args.http_port = port(args.http_port, args.https_port)
    project_name(args.project)
    if args.tls == "public":
        address = public_address(address)
    device = gpu_device(args.gpu_device)
    choice(args.gpu_mode, ("dedicated", "shared"), "Режим GPU")
    state_directory = None
    if args.gpu_mode == "shared":
        validate_state = lambda value: shared_directory(value, device or "0", getattr(args, "init_gpu_state", False), not args.non_interactive)
        if args.non_interactive:
            state_directory = validate_state(args.gpu_state_dir)
        else:
            state_directory = ask_valid("Общий абсолютный локальный каталог GPU (тот же у LLM)", args.gpu_state_dir or "/srv/pts/gpu0", validate_state)
    supplied_key = os.environ.get("PTS_ASR_KEY", os.environ.get("LTT_ASR_KEY"))
    while True:
        try:
            if supplied_key is None and not args.non_interactive:
                supplied_key = getpass.getpass("Ключ Whisper (пусто — сохранить существующий или сгенерировать): ") or None
            key = token(supplied_key) if supplied_key is not None else (configured_key(directory) or secrets.token_urlsafe(32))
            break
        except ValueError as error:
            if args.non_interactive:
                raise
            print(f"Ошибка: {error}. Повторите ввод ключа.")
            supplied_key = None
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
    except (EOFError, KeyboardInterrupt):
        print("\nНастройка отменена. Файлы конфигурации не изменены.", file=sys.stderr)
        raise SystemExit(1)
    except (ValueError, RuntimeError, OSError) as error:
        print(f"Ошибка настройки: {error}", file=sys.stderr)
        raise SystemExit(1)
