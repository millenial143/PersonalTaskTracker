import json
from pathlib import Path
import shutil
import subprocess
import sys
ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))


def test_standalone_configuration_and_overwrite(tmp_path):
    folder = tmp_path / "llm"
    folder.mkdir()
    for path in ROOT.glob("*.py"):
        shutil.copy(path, folder)
    for name in ("Dockerfile", "requirements.lock"):
        (folder/name).write_text("test")
    args = [sys.executable, str(folder/"configure.py"), "--non-interactive", "--output", str(folder),
            "--gpu-directory", str(tmp_path/"gpu"), "--address", "192.168.0.47", "--init-gpu-state"]
    result = subprocess.run(args, capture_output=True, text=True)
    assert result.returncode == 0, result.stderr
    compose = json.loads((folder/"compose.yaml").read_text())
    assert set(compose["services"]) == {"api", "ollama", "caddy"}
    assert "ports" not in compose["services"]["ollama"]
    assert "ports" not in compose["services"]["api"]
    assert "default_sni 192.168.0.47" in (folder/"Caddyfile").read_text()
    original = (folder/"runtime.env").read_bytes()
    assert "PTS_LLM_KEY=" not in result.stdout
    subprocess.run(args+["--model", "other"], input="n\n", text=True, capture_output=True, check=True)
    assert (folder/"runtime.env").read_bytes() == original
    subprocess.run(args, input="y\n", text=True, capture_output=True, check=True)
    assert (folder/"runtime.env").read_bytes() == original
    if shutil.which("docker"):
        subprocess.run(["docker", "compose", "-f", str(folder/"compose.yaml"), "config", "--quiet"], capture_output=True, text=True, check=True)


def test_interactive_explicit_initialization_and_saved_models_default(tmp_path, monkeypatch):
    import configure
    folder = tmp_path/"llm"
    folder.mkdir()
    for name in ("Dockerfile", "app.py", "requirements.lock"):
        (folder/name).write_text("test")
    store = tmp_path/"models"
    for sub in ("blobs", "manifests"):
        (store/sub).mkdir(parents=True)
        (store/sub/"original").write_text("preserved")
    answers = []
    invalid = {"Домен/IP": "999.999.999.999", "IP входящего": "oops", "HTTPS порт": "abc",
               "HTTP порт": "18002", "TLS": "wrong", "Имя Compose": "UPPER!",
               "Модель Ollama": "bad model", "GPU shared": "wrong", "GPU device": "invalid!",
               "Общий абсолютный": "relative", "Контекст": "1", "Резерв ответа": "99999",
               "Deadline": "0", "Папка уже": str(tmp_path/"missing")}
    def answer(prompt):
        answers.append(prompt)
        for prefix, value in list(invalid.items()):
            if prompt.startswith(prefix):
                del invalid[prefix]
                return value
        return "y" if "Введите y" in prompt or "введите y" in prompt else ""
    monkeypatch.setattr("builtins.input", answer)
    keys = iter(["bad key", "valid-key", ""])
    monkeypatch.setattr(configure.getpass, "getpass", lambda prompt: next(keys))
    monkeypatch.setattr(sys, "argv", ["configure.py", "--output", str(folder), "--gpu-directory", str(tmp_path/"gpu"), "--models-directory", str(store)])
    assert configure.main() == 0
    assert not invalid
    assert sum(p.startswith("Домен/IP") for p in answers) == 2
    assert any("Создать состояние" in p for p in answers)
    assert (tmp_path/"gpu/state.json").exists()
    monkeypatch.setattr(sys, "argv", ["configure.py", "--output", str(folder), "--gpu-directory", str(tmp_path/"gpu")])
    assert configure.main() == 0
    compose = json.loads((folder/"compose.yaml").read_text())
    assert compose["services"]["ollama"]["volumes"][1]["source"] == str(store)


def test_gpu_decline_and_bad_existing_state_retry_without_reset(tmp_path, monkeypatch, capsys):
    from argparse import Namespace
    import configure
    from gpu_state import initialize
    empty, partial, corrupt, good = (tmp_path/name for name in ("empty", "partial", "corrupt", "good"))
    partial.mkdir()
    (partial/"transition.lock").write_text("preserve")
    initialize(corrupt)
    (corrupt/"state.json").write_text("broken-json")
    linked, unrelated = tmp_path/"linked", tmp_path/"unrelated"
    initialize(linked)
    (linked/"llm.instance.lock").unlink()
    (linked/"llm.instance.lock").symlink_to(partial/"transition.lock")
    unrelated.mkdir()
    (unrelated/"keep.txt").write_text("preserved")
    initialize(good)
    responses = iter(["n", str(partial), str(corrupt), str(linked), str(unrelated), str(good)])
    monkeypatch.setattr("builtins.input", lambda prompt: next(responses))
    args = Namespace(gpu_directory=str(empty), gpu_device="0", init_gpu_state=False, non_interactive=False)
    assert configure.shared_gpu_directory(args) == good
    assert not empty.exists()
    assert (partial/"transition.lock").read_text() == "preserve"
    assert not (partial/"state.json").exists()
    assert (corrupt/"state.json").read_text() == "broken-json"
    assert (linked/"llm.instance.lock").is_symlink()
    assert not (unrelated/"state.json").exists()
    output = capsys.readouterr().out
    assert "инициализация отменена" in output and "неполное" in output and "повреждён" in output


def test_gpu_permissions_retry_and_clean_cancel(tmp_path, monkeypatch, capsys):
    from argparse import Namespace
    import configure
    from gpu_state import initialize
    denied, good = tmp_path/"denied", tmp_path/"good"
    initialize(denied)
    initialize(good)
    original = configure.os.access
    monkeypatch.setattr(configure.os, "access", lambda path, mode: False if Path(path) == denied else original(path, mode))
    monkeypatch.setattr("builtins.input", lambda prompt: str(good))
    args = Namespace(gpu_directory=str(denied), gpu_device="0", init_gpu_state=False, non_interactive=False)
    assert configure.shared_gpu_directory(args) == good
    assert "нет доступа" in capsys.readouterr().out
    for interruption in (EOFError, KeyboardInterrupt):
        monkeypatch.setattr(configure, "generate", lambda args, exc=interruption: (_ for _ in ()).throw(exc()))
        monkeypatch.setattr(sys, "argv", ["configure.py"])
        assert configure.main() == 130


def test_existing_store_is_bound_without_mutation_and_no_implicit_gpu_init(tmp_path):
    folder = tmp_path / "llm"
    folder.mkdir()
    for path in ROOT.glob("*.py"):
        shutil.copy(path, folder)
    for name in ("Dockerfile", "requirements.lock"):
        (folder/name).write_text("test")
    args = [sys.executable, str(folder/"configure.py"), "--non-interactive", "--output", str(folder),
            "--gpu-directory", str(tmp_path/"gpu")]
    result = subprocess.run(args, capture_output=True, text=True)
    assert result.returncode == 2
    assert not (tmp_path/"gpu").exists()
    store = tmp_path/"models"
    for sub in ("blobs", "manifests"):
        (store/sub).mkdir(parents=True)
        (store/sub/"original").write_text("preserved")
    args += ["--gpu-mode", "dedicated", "--models-directory", str(store)]
    result = subprocess.run(args, capture_output=True, text=True)
    assert result.returncode == 0, result.stderr
    compose = json.loads((folder/"compose.yaml").read_text())
    mount = compose["services"]["ollama"]["volumes"][1]
    assert mount["source"] == str(store)
    assert mount["target"] == "/root/.ollama/models" and mount["read_only"] is True
    assert mount["bind"]["create_host_path"] is False
    for sub in ("blobs", "manifests"):
        assert (store/sub/"original").read_text() == "preserved"
    assert "ollama pull" not in result.stdout
    original = (folder/"runtime.env").read_bytes()
    subprocess.run(args, input="y\n", text=True, capture_output=True, check=True)
    assert (folder/"runtime.env").read_bytes() == original
    if shutil.which("docker"):
        subprocess.run(["docker", "compose", "-f", str(folder/"compose.yaml"), "config", "--quiet"], capture_output=True, text=True, check=True)
