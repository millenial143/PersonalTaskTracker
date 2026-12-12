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
    def answer(prompt):
        answers.append(prompt)
        return "y" if "Введите y" in prompt or "введите y" in prompt else ""
    monkeypatch.setattr("builtins.input", answer)
    monkeypatch.setattr(configure.getpass, "getpass", lambda prompt: "")
    monkeypatch.setattr(sys, "argv", ["configure.py", "--output", str(folder), "--gpu-directory", str(tmp_path/"gpu"), "--models-directory", str(store)])
    assert configure.main() == 0
    assert any("Создать состояние" in p for p in answers)
    assert (tmp_path/"gpu/state.json").exists()
    monkeypatch.setattr(sys, "argv", ["configure.py", "--output", str(folder), "--gpu-directory", str(tmp_path/"gpu")])
    assert configure.main() == 0
    compose = json.loads((folder/"compose.yaml").read_text())
    assert compose["services"]["ollama"]["volumes"][1]["source"] == str(store)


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
