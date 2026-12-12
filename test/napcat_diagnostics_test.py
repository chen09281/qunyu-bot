import importlib.util
import json
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

SCRIPT = Path(__file__).resolve().parents[1] / "scripts/napcat-diagnostics.py"
spec = importlib.util.spec_from_file_location("napcat_diagnostics", SCRIPT)
diag = importlib.util.module_from_spec(spec)
spec.loader.exec_module(diag)


class DiagnosticsTest(unittest.TestCase):
    def test_baseline_whitelists_image_metadata_and_versions(self):
        digest = "sha256:" + "a" * 64
        replies = [json.dumps([{"State": {"Running": True, "OOMKilled": False}, "RestartCount": 0,
                                "Image": digest, "Config": {"Image": "mlikiowa/napcat-docker:v4.18.42"}}]),
                   json.dumps([{"RepoDigests": ["mlikiowa/napcat-docker@" + digest]}]),
                   json.dumps({"version": "4.18.42", "token": "SECRET"}),
                   json.dumps({"version": "9.9.20", "password": "SECRET"})]
        with patch.object(diag, "command", side_effect=replies):
            data = diag.baseline("napcat")
        self.assertEqual(data["image_digest"], "mlikiowa/napcat-docker@" + digest)
        self.assertEqual(data["qq_version"], "9.9.20")
        self.assertNotIn("SECRET", json.dumps(data))

    def test_versions_use_shell_prefix_and_filter_raw_file_data(self):
        calls = []
        def fake(args, **kwargs):
            calls.append(args)
            if args[-1] == "/app/napcat/package.json": return None
            if args[-1] == "/app/napcat/packages/napcat/package.json": return '{"version":"4.18.42","secret":"PRIVATE"}'
            if args[-1] == "/opt/QQ/resources/app/package.json": return '{"version":"9.9.20","token":"PRIVATE"}'
            return None
        with patch.object(diag, "command", side_effect=fake): data = diag.versions("napcat")
        self.assertEqual(data, {"napcat_version": "4.18.42", "qq_version": "9.9.20"})
        self.assertTrue(all("node" not in args for args in calls))
        self.assertTrue(all("sh" in args for args in calls))
        self.assertNotIn("PRIVATE", json.dumps(data))

    def test_status_token_only_passes_on_stdin_and_never_emits_it(self):
        with tempfile.TemporaryDirectory() as temp:
            Path(temp, "webui.json").write_text('{"token":"SECRET","password":"PRIVATE"}')
            def fake(args, **kwargs):
                self.assertEqual(kwargs["input_text"], "SECRET")
                self.assertNotIn("SECRET", " ".join(args))
                self.assertEqual(args[3], "qunyu-qq-bot-1")
                return '{"webui":"authenticated","qq":"online","phase":"qrcode","Credential":"SECRET"}'
            with patch.object(diag, "command", side_effect=fake): data = diag.status("qunyu-qq-bot-1", temp)
            self.assertEqual(data, {"webui": "authenticated", "qq": "online", "phase": "qrcode"})
            self.assertNotIn("SECRET", json.dumps(data))
            for invalid in ['null', '[]', '{broken']:
                Path(temp, "webui.json").write_text(invalid)
                with patch.object(diag, "command") as command:
                    self.assertEqual(diag.status("qunyu-qq-bot-1", temp)["webui"], "unconfigured")
                    command.assert_not_called()

    def test_placeholder_package_version_falls_back_to_core_startup_version(self):
        def fake(args, **kwargs):
            if args[-1] == "/app/napcat/package.json": return '{"version":"0.0.1"}'
            if args[1] == "logs": return '11-14 21:27:03 [NapCat] [Core] NapCat.Core Version: 4.18.42\nPRIVATE-TOKEN'
            return None
        with patch.object(diag, "command", side_effect=fake): data = diag.versions("napcat")
        self.assertEqual(data["napcat_version"], "4.18.42")
        self.assertNotIn("PRIVATE", json.dumps(data))

    def test_status_probe_with_fake_http_and_two_factor(self):
        # Exercise the actual in-container JavaScript without a socket or credential.
        fake_http = "global.fetch=async()=>({json:async()=>({code:0,data:{require2FA:true,Credential:'SECRET'}})});"
        run = subprocess.run(["node", "-e", fake_http + diag.STATUS_PROBE], input="FAKE-TOKEN",
                             text=True, capture_output=True, timeout=4, check=True)
        self.assertEqual(json.loads(run.stdout)["webui"], "requires_2fa")
        self.assertNotIn("SECRET", run.stdout)
        self.assertNotIn("FAKE-TOKEN", run.stdout)

    def test_status_probe_unknown_phase_is_not_waiting(self):
        fake_http = "let n=0;global.fetch=async()=>({json:async()=>++n===1?{code:0,data:{Credential:'FAKE'}}:{code:0,data:{loginPhase:'future_phase'}}});"
        run = subprocess.run(["node", "-e", fake_http + diag.STATUS_PROBE], input="FAKE-TOKEN",
                             text=True, capture_output=True, timeout=4, check=True)
        self.assertEqual(json.loads(run.stdout)["qq"], "unknown")
        self.assertIsNone(json.loads(run.stdout)["phase"])

    def test_processes_and_crashes_discard_raw_text(self):
        with patch.object(diag, "command", side_effect=["PID PPID RSS COMMAND\n42 1 12345 QQ\n43 1 999 secret-service\n",
                                                     "2026-11-14T16:05:01.123Z SECRET Fatal error: heap out of memory\n"]):
            rows = diag.processes("napcat")
            crashes = diag.crashes("napcat")
        self.assertEqual(rows, [{"pid": 42, "ppid": 1, "rss_kib": 12345, "name": "qq"}])
        self.assertEqual(crashes["v8_heap_oom_timestamps"], ["2026-11-14T16:05:01.123Z"])
        self.assertNotIn("SECRET", json.dumps([rows, crashes]))

    def test_size_and_rotation(self):
        self.assertEqual(diag.parse_size("1.5GiB"), 1610612736)
        self.assertEqual(diag.parse_size("900MiB"), 943718400)
        self.assertIsNone(diag.parse_size("..GiB"))
        self.assertIsNone(diag.parse_size("9" * 100 + "GiB"))
        with tempfile.TemporaryDirectory() as temp:
            file = Path(temp, "report.jsonl")
            for i in range(5): diag.write_rotated(file, json.dumps({"sample": i, "pad": "x" * 4050}), 4096, 3)
            self.assertEqual(json.loads(file.read_text())["sample"], 4)
            self.assertEqual(json.loads(Path(str(file) + ".1").read_text())["sample"], 3)
            self.assertEqual(json.loads(Path(str(file) + ".2").read_text())["sample"], 2)
            self.assertEqual(json.loads(Path(str(file) + ".3").read_text())["sample"], 1)
            self.assertFalse(Path(str(file) + ".4").exists())
            self.assertEqual(file.stat().st_mode & 0o777, 0o600)
            one = Path(temp, "one.jsonl")
            for i in range(3): diag.write_rotated(one, json.dumps({"sample": i, "pad": "x" * 4050}), 4096, 1)
            self.assertEqual(json.loads(one.read_text())["sample"], 2)
            self.assertEqual(json.loads(Path(str(one) + ".1").read_text())["sample"], 1)
            self.assertFalse(Path(str(one) + ".2").exists())

    def test_exact_worker_and_crashes_collected_every_sample(self):
        with tempfile.TemporaryDirectory() as temp:
            proc = Path(temp, "73"); proc.mkdir()
            (proc / "environ").write_bytes(b"X=1\0NAPCAT_WORKER_PROCESS=1\0SECRET=hidden\0")
            (proc / "status").write_text("Name:\tnode\nPPid:\t1\nNSpid:\t73\t9\nVmRSS:\t9000 kB\n")
            with patch.object(diag, "command", return_value="PID PPID RSS COMMAND\n73 1 9000 qq\n"):
                found = diag.worker("napcat", Path(temp))
            self.assertEqual(found, {"pid_host": 73, "ppid_host": 1, "pid_namespace": 9, "rss_kib": 9000})
            self.assertNotIn("SECRET", json.dumps(found))
        with patch.object(diag, "baseline", return_value={}), patch.object(diag, "processes", return_value=[]), \
             patch.object(diag, "memory", return_value={}), patch.object(diag, "worker", return_value=None), \
             patch.object(diag, "status", return_value={}), patch.object(diag, "crashes", side_effect=[{"v8_heap_oom_timestamps": []}, {"v8_heap_oom_timestamps": ["2026-11-14T16:05:01Z"]}]), \
             patch.object(diag.time, "sleep"):
            report = diag.collect("napcat", "qunyu-qq-bot-1", "unused", 2, 60)
        self.assertEqual(report["samples"][1]["crashes_last_24h"]["v8_heap_oom_timestamps"], ["2026-11-14T16:05:01Z"])


if __name__ == "__main__": unittest.main()
