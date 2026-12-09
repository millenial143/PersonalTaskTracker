import unittest

from fastapi.testclient import TestClient

from app import MAX_BODY_BYTES, create_app


class MockTests(unittest.TestCase):
    def setUp(self):
        self.client = TestClient(create_app("test-only"))
        self.client.headers["Authorization"] = "Bearer test-only"

    def tearDown(self):
        self.client.close()

    def process(self, **kwargs):
        return self.client.post("/v1/process", **kwargs)

    def test_diary_is_deterministic_and_preserves_paragraphs(self):
        payload = {"mode": "diary", "text": "  Сегодня   работал.\n\nЗавтра\nотдых. "}
        first = self.process(json=payload)
        self.assertEqual(first.status_code, 200)
        self.assertEqual(first.json(), {"mode": "diary", "text": "# Дневник (мок)\n\nСегодня работал.\n\nЗавтра отдых.", "model": "mock", "mock": True})
        self.assertEqual(first.json(), self.process(json=payload).json())

    def test_title_is_short(self):
        result = self.process(json={"mode": "task_title", "text": "один два три четыре пять шесть семь восемь девять"})
        self.assertEqual(result.json()["text"], "[МОК] один два три четыре пять шесть семь восемь")
        result = self.process(json={"mode": "task_title", "text": "я" * 100})
        self.assertLessEqual(len(result.json()["text"]), 86)
        self.assertTrue(result.json()["text"].endswith("…"))

    def test_auth_and_health(self):
        for token in ("", "Bearer wrong"):
            self.assertEqual(self.process(json={"mode": "diary", "text": "sample"}, headers={"Authorization": token}).status_code, 401)
        self.assertEqual(self.client.get("/health").json()["status"], "ok")
        with self.assertRaises(ValueError):
            create_app("")

    def test_validation_does_not_echo_content(self):
        for payload in ({"mode": "unknown", "text": "private-sample"},
                        {"mode": "diary", "text": "   "},
                        {"mode": "diary", "text": "private-sample", "extra": True},
                        {"mode": "diary", "text": 42}):
            with self.subTest(payload=payload):
                result = self.process(json=payload)
                self.assertEqual(result.status_code, 422)
                self.assertNotIn("private-sample", result.text)
        self.assertEqual(self.process(content=b"not-json").status_code, 422)

    def test_text_limit_counts_utf8_bytes(self):
        self.assertEqual(self.process(json={"mode": "diary", "text": "я" * 32768}).status_code, 200)
        self.assertEqual(self.process(json={"mode": "diary", "text": "я" * 32769}).status_code, 422)

    def test_request_body_limit(self):
        result = self.process(content=b" " * (MAX_BODY_BYTES + 1))
        self.assertEqual(result.status_code, 413)
        result = self.process(content=iter([b" " * 65536, b" " * 65537]))
        self.assertEqual(result.status_code, 413)

    def test_failure_is_explicit_and_retry_can_succeed(self):
        payload = {"mode": "diary", "text": "sample"}
        result = self.process(json=payload, headers={"X-Mock-Status": "503"})
        self.assertEqual(result.status_code, 503)
        self.assertTrue(result.json()["error"]["retryable"])
        self.assertEqual(self.process(json=payload).status_code, 200)

    def test_controls_are_bounded(self):
        payload = {"mode": "diary", "text": "sample"}
        for delay in ("-1", "2001", "1.5", "999999999999999999", ""):
            with self.subTest(delay=delay):
                self.assertEqual(self.process(json=payload, headers={"X-Mock-Delay-Ms": delay}).status_code, 400)
        self.assertEqual(self.process(json=payload, headers={"X-Mock-Status": "500"}).status_code, 400)
        self.assertEqual(self.process(json=payload, headers={"X-Mock-Delay-Ms": "1"}).status_code, 200)


if __name__ == "__main__":
    unittest.main()
