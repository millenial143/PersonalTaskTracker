"""Small deployment-generation tests; no Docker daemon or model installation."""
import argparse
import contextlib
import importlib.util
import io
import json
import os
from pathlib import Path
import shutil
import stat
import ssl
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

SPEC = importlib.util.spec_from_file_location("configure_sync", Path(__file__).with_name("configure.py"))
CONFIGURE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(CONFIGURE)


class ConfigureTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="pts-sync-config-")
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        (self.root / "Dockerfile").touch()
        (self.root / "Cargo.toml").touch()

    def args(self, **overrides):
        values = dict(output=self.root, non_interactive=True, address="192.168.1.50", bind="0.0.0.0", https_port=18000,
                      http_port=18080, project="pts-sync-test", tls="internal", asr_url="", llm_url="",
                      allow_processing_http=False, processing_ca=None)
        values.update(overrides)
        return argparse.Namespace(**values)

    def generate(self, args):
        with contextlib.redirect_stdout(io.StringIO()) as output:
            CONFIGURE.generate(args)
        return output.getvalue()

    def test_cli_defaults_to_https_port_18000(self):
        script = self.root / "configure.py"
        shutil.copyfile(Path(__file__).with_name("configure.py"), script)
        result = subprocess.run([sys.executable, str(script), "--non-interactive", "--output", str(self.root)],
                                check=True, capture_output=True, text=True)
        compose = json.loads((self.root / "compose.yaml").read_text())
        self.assertEqual(compose["services"]["caddy"]["ports"], ["127.0.0.1:18000:443"])
        self.assertIn("https://localhost:18000", result.stdout)
        self.assertEqual(compose["name"], "pts-sync")
        self.assertEqual(compose["services"]["sync"]["image"], "pts-sync-server:local")
        self.assertNotIn("default_sni", (self.root / "Caddyfile").read_text())

    def test_internal_ip_selects_certificate_for_clients_without_sni(self):
        for address, site in (("127.0.0.1", "127.0.0.1:443"), ("::1", "[::1]:443")):
            with self.subTest(address=address), tempfile.TemporaryDirectory(prefix="pts-sync-ip-") as temporary:
                root = Path(temporary)
                (root / "Dockerfile").touch()
                (root / "Cargo.toml").touch()
                self.generate(self.args(output=root, address=address))
                caddyfile = (root / "Caddyfile").read_text()
                self.assertIn(f"    default_sni {address}\n", caddyfile)
                self.assertIn(site + " {", caddyfile)
                self.assertIn("tls internal", caddyfile)

    def test_sync_only_is_standalone_and_uses_normal_file_permissions(self):
        ordinary = self.root / "ordinary.txt"
        ordinary.write_bytes(b"ordinary")
        self.generate(self.args())
        compose = json.loads((self.root / "compose.yaml").read_text())
        self.assertEqual(set(compose["services"]), {"sync", "caddy"})
        self.assertEqual(compose["services"]["sync"]["build"]["context"], ".")
        self.assertNotIn("ports", compose["services"]["sync"])
        self.assertNotIn("whisper", (self.root / "compose.yaml").read_text())
        self.assertIn("PTS_ASR_URL=\n", (self.root / "runtime.env").read_text())
        self.assertEqual(stat.S_IMODE((self.root / "runtime.env").stat().st_mode), stat.S_IMODE(ordinary.stat().st_mode))
        self.assertIn("tls internal", (self.root / "Caddyfile").read_text())
        self.assertEqual((self.root / ".env").read_text(), "COMPOSE_PROJECT_NAME=pts-sync-test\n")
        original = (self.root / "runtime.env").read_bytes()
        with patch("builtins.input", return_value="n"):
            self.generate(self.args())
        self.assertEqual((self.root / "runtime.env").read_bytes(), original)

    def test_generation_does_not_require_chmod(self):
        with patch.object(CONFIGURE.os, "fchmod", side_effect=AssertionError("fchmod must not be used")):
            self.generate(self.args())
        self.assertEqual((self.root / "runtime.env").read_text().splitlines()[0], "PTS_ASR_URL=")

    def test_overwrite_requires_explicit_y_even_with_non_interactive(self):
        self.generate(self.args())
        original = {path.name: path.read_bytes() for path in self.root.iterdir()}
        for answer in ("", "n", "yes", EOFError()):
            with self.subTest(answer=answer):
                kwargs = {"side_effect": answer} if isinstance(answer, Exception) else {"return_value": answer}
                with patch("builtins.input", **kwargs) as prompt:
                    output = self.generate(self.args(https_port=18001))
                prompt.assert_called_once()
                self.assertIn("Настройка отменена", output)
                self.assertEqual({path.name: path.read_bytes() for path in self.root.iterdir()}, original)

    def test_confirmed_overwrite_replaces_configuration(self):
        self.generate(self.args())
        with patch("builtins.input", return_value=" y ") as prompt:
            output = self.generate(self.args(https_port=18001))
        prompt.assert_called_once()
        self.assertIn("будут перезаписаны", output)
        for name in ("compose.yaml", ".env", "runtime.env", "Caddyfile"):
            self.assertIn(name, output)
        compose = json.loads((self.root / "compose.yaml").read_text())
        self.assertEqual(compose["services"]["caddy"]["ports"], ["0.0.0.0:18001:443"])
        self.assertFalse(any(path.name.startswith(".configure-") for path in self.root.iterdir()))

    def test_replacement_failure_restores_all_original_files(self):
        self.generate(self.args())
        original = {path.name: path.read_bytes() for path in self.root.iterdir()}
        replace = CONFIGURE.os.replace

        def fail_caddy(source, destination):
            if Path(destination) == self.root / "Caddyfile" and Path(source).parent.name.startswith(".configure-"):
                raise OSError("simulated replacement failure")
            return replace(source, destination)

        with patch("builtins.input", return_value="y"), patch.object(CONFIGURE.os, "replace", side_effect=fail_caddy):
            with self.assertRaisesRegex(OSError, "simulated replacement failure"):
                self.generate(self.args(https_port=18001))
        self.assertEqual({path.name: path.read_bytes() for path in self.root.iterdir()}, original)

    def test_staging_failure_leaves_original_configuration_untouched(self):
        self.generate(self.args())
        original = {path.name: path.read_bytes() for path in self.root.iterdir()}
        write_new = CONFIGURE.write_new

        def fail_compose(path, data):
            if path.name == "compose.yaml":
                raise OSError("simulated write failure")
            return write_new(path, data)

        with patch("builtins.input", return_value="y"), patch.object(CONFIGURE, "write_new", side_effect=fail_compose):
            with self.assertRaisesRegex(OSError, "simulated write failure"):
                self.generate(self.args(https_port=18001))
        self.assertEqual({path.name: path.read_bytes() for path in self.root.iterdir()}, original)

    def test_existing_symlink_is_rejected_without_writing(self):
        other = self.root / "foreign.txt"
        other.write_text("unchanged")
        (self.root / "compose.yaml").symlink_to(other)
        with patch("builtins.input") as prompt:
            with self.assertRaisesRegex(ValueError, "обычным файлом"):
                self.generate(self.args())
        prompt.assert_not_called()
        self.assertEqual(other.read_text(), "unchanged")
        self.assertFalse((self.root / "runtime.env").exists())

    def test_remote_keys_remain_literal_and_are_not_printed(self):
        key = "a$variable#quote'\"\\literal"
        with patch.dict(os.environ, {"PTS_ASR_KEY": key, "PTS_LLM_KEY": "second-token"}):
            output = self.generate(self.args(asr_url="https://asr.example.com/prefix", llm_url="https://llm.example.com"))
        self.assertNotIn(key, output)
        self.assertIn("PTS_ASR_KEY=" + key + "\n", (self.root / "runtime.env").read_text())
        compose = json.loads((self.root / "compose.yaml").read_text())
        self.assertEqual(compose["services"]["sync"]["env_file"], [{"path": "runtime.env", "format": "raw"}])
        self.assertNotIn(key, (self.root / ".env").read_text())

    def test_existing_legacy_project_keeps_its_volume_namespace(self):
        self.generate(self.args(project="ltt-sync"))
        with patch("builtins.input", return_value="y"):
            output = self.generate(self.args(project=None))
        compose = json.loads((self.root / "compose.yaml").read_text())
        self.assertEqual(compose["name"], "ltt-sync")
        self.assertIn("ltt-sync", output)
        self.assertEqual((self.root / ".env").read_text(), "COMPOSE_PROJECT_NAME=ltt-sync\n")

    def test_unidentified_existing_project_is_not_replaced_by_a_new_namespace(self):
        (self.root / "compose.yaml").write_text("services: {}\n")
        with self.assertRaisesRegex(ValueError, "имя существующего"):
            self.generate(self.args(project=None))
        self.assertEqual((self.root / "compose.yaml").read_text(), "services: {}\n")

    def test_legacy_processing_environment_and_primary_priority(self):
        with patch.dict(os.environ, {"LTT_ASR_KEY": "old-asr", "LTT_LLM_KEY": "old-llm"}, clear=True):
            self.generate(self.args(asr_url="https://asr.example.com", llm_url="https://llm.example.com"))
        self.assertIn("PTS_ASR_KEY=old-asr\n", (self.root / "runtime.env").read_text())
        with patch.dict(os.environ, {"LTT_ASR_KEY": "old", "PTS_ASR_KEY": "new"}, clear=True):
            self.assertEqual(CONFIGURE.processing_key("PTS_ASR_KEY"), "new")
        with patch.dict(os.environ, {"LTT_ASR_KEY": "old", "PTS_ASR_KEY": ""}, clear=True):
            self.assertEqual(CONFIGURE.processing_key("PTS_ASR_KEY"), "")

    def test_partial_or_untrusted_processing_config_is_rejected(self):
        with self.assertRaises(ValueError):
            self.generate(self.args(asr_url="https://asr.example.com"))
        with self.assertRaises(ValueError):
            self.generate(self.args(asr_url="http://asr.example.com", llm_url="https://llm.example.com"))
        self.assertFalse((self.root / "runtime.env").exists())
        with self.assertRaises(ValueError):
            CONFIGURE.origin("https://user:password@asr.example.com", False)
        with self.assertRaises(ValueError):
            CONFIGURE.server_address("example.com\nadmin off")

    def test_public_tls_and_custom_ca(self):
        ca = self.root / "public.crt"
        ca.write_text(ssl.DER_cert_to_PEM_cert(ssl.create_default_context().get_ca_certs(binary_form=True)[0]))
        with patch.dict(os.environ, {"PTS_ASR_KEY": "asr-token", "PTS_LLM_KEY": "llm-token"}):
            self.generate(self.args(address="sync.example.com", tls="public", https_port=443, http_port=80,
                                   asr_url="https://asr.example.com", llm_url="https://llm.example.com", processing_ca=ca))
        compose = json.loads((self.root / "compose.yaml").read_text())
        self.assertEqual(compose["services"]["caddy"]["ports"], ["0.0.0.0:443:443", "0.0.0.0:80:80"])
        self.assertIn("./processing-ca.pem:/config/processing-ca.pem:ro", compose["services"]["sync"]["volumes"])
        self.assertNotIn("tls internal", (self.root / "Caddyfile").read_text())
        self.assertNotIn("default_sni", (self.root / "Caddyfile").read_text())
        self.assertEqual((self.root / "processing-ca.pem").read_bytes(), ca.read_bytes())


if __name__ == "__main__":
    unittest.main()
