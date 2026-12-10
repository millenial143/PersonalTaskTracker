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
        self.temporary = tempfile.TemporaryDirectory(prefix="ltt-sync-config-")
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        (self.root / "Dockerfile").touch()
        (self.root / "Cargo.toml").touch()

    def args(self, **overrides):
        values = dict(output=self.root, non_interactive=True, address="192.168.1.50", bind="0.0.0.0", https_port=18000,
                      http_port=18080, project="ltt-sync-test", tls="internal", asr_url="", llm_url="",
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

    def test_sync_only_is_standalone_and_uses_normal_file_permissions(self):
        ordinary = self.root / "ordinary.txt"
        ordinary.write_bytes(b"ordinary")
        self.generate(self.args())
        compose = json.loads((self.root / "compose.yaml").read_text())
        self.assertEqual(set(compose["services"]), {"sync", "caddy"})
        self.assertEqual(compose["services"]["sync"]["build"]["context"], ".")
        self.assertNotIn("ports", compose["services"]["sync"])
        self.assertNotIn("whisper", (self.root / "compose.yaml").read_text())
        self.assertIn("LTT_ASR_URL=\n", (self.root / "runtime.env").read_text())
        self.assertEqual(stat.S_IMODE((self.root / "runtime.env").stat().st_mode), stat.S_IMODE(ordinary.stat().st_mode))
        self.assertIn("tls internal", (self.root / "Caddyfile").read_text())
        self.assertEqual((self.root / ".env").read_text(), "COMPOSE_PROJECT_NAME=ltt-sync-test\n")
        original = (self.root / "runtime.env").read_bytes()
        with self.assertRaisesRegex(ValueError, "уже существует"):
            self.generate(self.args())
        self.assertEqual((self.root / "runtime.env").read_bytes(), original)

    def test_generation_does_not_require_chmod_or_inspect_file_permissions(self):
        with patch.object(CONFIGURE.os, "fchmod", side_effect=AssertionError("fchmod must not be used")), \
             patch.object(CONFIGURE.os, "fstat", side_effect=AssertionError("file modes must not be checked")):
            self.generate(self.args())
        self.assertEqual((self.root / "runtime.env").read_text().splitlines()[0], "LTT_ASR_URL=")

    def test_remote_keys_remain_literal_and_are_not_printed(self):
        key = "a$variable#quote'\"\\literal"
        with patch.dict(os.environ, {"LTT_ASR_KEY": key, "LTT_LLM_KEY": "second-token"}):
            output = self.generate(self.args(asr_url="https://asr.example.com/prefix", llm_url="https://llm.example.com"))
        self.assertNotIn(key, output)
        self.assertIn("LTT_ASR_KEY=" + key + "\n", (self.root / "runtime.env").read_text())
        compose = json.loads((self.root / "compose.yaml").read_text())
        self.assertEqual(compose["services"]["sync"]["env_file"], [{"path": "runtime.env", "format": "raw"}])
        self.assertNotIn(key, (self.root / ".env").read_text())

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
        with patch.dict(os.environ, {"LTT_ASR_KEY": "asr-token", "LTT_LLM_KEY": "llm-token"}):
            self.generate(self.args(address="sync.example.com", tls="public", https_port=443, http_port=80,
                                   asr_url="https://asr.example.com", llm_url="https://llm.example.com", processing_ca=ca))
        compose = json.loads((self.root / "compose.yaml").read_text())
        self.assertEqual(compose["services"]["caddy"]["ports"], ["0.0.0.0:443:443", "0.0.0.0:80:80"])
        self.assertIn("./processing-ca.pem:/config/processing-ca.pem:ro", compose["services"]["sync"]["volumes"])
        self.assertNotIn("tls internal", (self.root / "Caddyfile").read_text())
        self.assertEqual((self.root / "processing-ca.pem").read_bytes(), ca.read_bytes())


if __name__ == "__main__":
    unittest.main()
