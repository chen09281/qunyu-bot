#!/usr/bin/env python3
"""Bounded, read-only NapCat diagnostics from a Docker host (Python 3 stdlib)."""
import argparse
import datetime as dt
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time

CONTAINER = "qunyu-napcat-1"
PROBE_CONTAINER = "qunyu-qq-bot-1"
MAX_COMMAND_BYTES = 1024 * 1024
PHASES = {"qrcode", "qrcode_ready", "generating_qrcode", "waiting_qrcode", "qrcode_scanned", "initializing", "reconnecting", "offline"}
CRASH = re.compile(r"(heap out of memory|allocation failed - javascript heap|fatal error:.*heap)", re.I)
TIMESTAMP = re.compile(r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z")


def command(args, *, input_text=None, timeout=8, capture_stderr=False):
    """Never include command output or arguments in an exception."""
    try:
        p = subprocess.Popen(args, stdin=subprocess.PIPE if input_text is not None else subprocess.DEVNULL,
                             stdout=subprocess.PIPE, stderr=subprocess.PIPE if capture_stderr else subprocess.DEVNULL, text=False)
        try:
            raw, err = p.communicate(input_text.encode() if input_text is not None else None, timeout=timeout)
        except subprocess.TimeoutExpired:
            p.kill(); p.communicate()
            return None
        if p.returncode or len(raw) + len(err or b"") > MAX_COMMAND_BYTES:
            return None
        return (raw + (err or b"")).decode("utf-8", "replace")
    except (OSError, ValueError):
        return None


def docker_json(args):
    raw = command(["docker", *args])
    try:
        return json.loads(raw) if raw is not None else None
    except (ValueError, TypeError):
        return None


def iso(value):
    match = TIMESTAMP.match(str(value))
    return match.group(0) if match else None


def digits(value):
    return int(value) if isinstance(value, (int, str)) and str(value).isdigit() else None


def baseline(container):
    result = {"container_running": False, "restart_count": None, "docker_oom_killed": None,
              "image_tag": None, "image_digest": None, "image_id": None, "napcat_version": None, "qq_version": None}
    inspect = docker_json(["inspect", container])
    if not isinstance(inspect, list) or not inspect or not isinstance(inspect[0], dict):
        return result
    item = inspect[0]; state = item.get("State") or {}
    result["container_running"] = state.get("Running") is True
    result["restart_count"] = digits(item.get("RestartCount"))
    result["docker_oom_killed"] = state.get("OOMKilled") if isinstance(state.get("OOMKilled"), bool) else None
    image_id = item.get("Image")
    if isinstance(image_id, str) and re.fullmatch(r"sha256:[0-9a-f]{64}", image_id): result["image_id"] = image_id
    image_tag = (item.get("Config") or {}).get("Image")
    if isinstance(image_tag, str) and re.fullmatch(r"[\w./-]+:[\w.-]+", image_tag): result["image_tag"] = image_tag
    image = docker_json(["image", "inspect", image_id]) if result["image_id"] else None
    if isinstance(image, list) and image:
        for digest in image[0].get("RepoDigests") or []:
            if isinstance(digest, str) and re.fullmatch(r"[\w./-]+@sha256:[0-9a-f]{64}", digest):
                result["image_digest"] = digest; break
    if result["container_running"]:
        result.update(versions(container))
    return result


VERSION_PATHS = {
    "napcat_version": ("/app/napcat/package.json", "/app/napcat/packages/napcat/package.json",
                       "/app/napcat/node_modules/napcat-core/package.json"),
    "qq_version": ("/opt/QQ/resources/app/package.json", "/opt/QQ/resources/app/versions/config.json",
                   "/app/.config/QQ/versions/config.json"),
}
SOURCE_PATHS = ("/app/napcat/napcat.mjs", "/app/napcat/napcat.core.js", "/app/napcat/dist/napcat.core.js")
VERSION_PATTERN = re.compile(r"^[0-9A-Za-z][0-9A-Za-z.+_-]{0,39}$")
CORE_VERSION_PATTERN = re.compile(r"NapCat(?:\.Core)?\s+[Vv]ersion\s*[:=]?\s*v?(\d+\.\d+\.\d+(?:[-+][\w.]+)?)")


def container_file_prefix(container, path):
    # Fixed paths only; no shell interpolation of user input or raw file output.
    return command(["docker", "exec", container, "sh", "-c", 'head -c 65536 "$1"', "_", path])


def versions(container):
    result = {"napcat_version": None, "qq_version": None}
    for key, paths in VERSION_PATHS.items():
        for path in paths:
            raw = container_file_prefix(container, path)
            if raw is None: continue
            try: data = json.loads(raw)
            except ValueError: continue
            if not isinstance(data, dict): continue
            value = next((data.get(field) for field in ("version", "buildVersion", "currentVersion")
                          if isinstance(data.get(field), str)), None)
            # The distributed bundle can retain a package manifest placeholder;
            # use its Core startup version rather than report that as NapCat.
            if key == "napcat_version" and value in {"0.0.0", "0.0.1"}: continue
            if value and VERSION_PATTERN.fullmatch(value):
                result[key] = value; break
    if result["napcat_version"] is None:
        for path in SOURCE_PATHS:
            raw = container_file_prefix(container, path)
            match = CORE_VERSION_PATTERN.search(raw) if raw else None
            if match and VERSION_PATTERN.fullmatch(match.group(1)):
                result["napcat_version"] = match.group(1); break
    if result["napcat_version"] is None:
        raw = command(["docker", "logs", "--tail", "1000", container], capture_stderr=True)
        matches = CORE_VERSION_PATTERN.findall(raw or "")
        if matches and VERSION_PATTERN.fullmatch(matches[-1]): result["napcat_version"] = matches[-1]
    return result


STATUS_PROBE = r'''const fs=require('fs'),crypto=require('crypto');
const token=fs.readFileSync(0,'utf8').trim(); const out={webui:'unavailable',qq:'unavailable',phase:null};
const base=process.argv[1];
async function post(path,body,credential) {const r=await fetch(base+'/api/'+path,{method:'POST',headers:{'content-type':'application/json',...(credential?{'Authorization':'Bearer '+credential}:{})},body:JSON.stringify(body),signal:AbortSignal.timeout(3500)});return r.json()}
(async()=>{if(!token){out.webui='unconfigured';return} const h=crypto.createHash('sha256').update(token+'.napcat').digest('hex'); const a=await post('auth/login',{hash:h}); if(a?.data?.require2FA){out.webui='requires_2fa';return} const c=a?.data?.Credential; if(a?.code!==0||typeof c!=='string'||!c){out.webui='authentication_failed';return} out.webui='authenticated'; const q=await post('QQLogin/CheckLoginStatus',{},c); if(q?.code===0){const d=q.data||{}; out.qq=d.isLogin===true?'online':d.isOffline===true?'offline':['qrcode','qrcode_ready','generating_qrcode','waiting_qrcode','qrcode_scanned','initializing','reconnecting'].includes(d.loginPhase)?'waiting':'unknown'; const phase=d.loginPhase; if(['qrcode','qrcode_ready','generating_qrcode','waiting_qrcode','qrcode_scanned','initializing','reconnecting','offline'].includes(phase)) out.phase=phase}
})().catch(()=>{}).finally(()=>process.stdout.write(JSON.stringify(out)))'''


def status(probe_container, config_dir):
    result = {"webui": "unavailable", "qq": "unavailable", "phase": None}
    path = Path(config_dir) / "webui.json"
    try:
        # Do not print configuration or retain the token outside this call.
        config = json.loads(path.read_text(encoding="utf-8"))
        token = config.get("token") if isinstance(config, dict) else None
    except (OSError, ValueError, TypeError):
        token = None
    if not isinstance(token, str) or not token:
        result["webui"] = "unconfigured"; return result
    raw = command(["docker", "exec", "-i", probe_container, "node", "-e", STATUS_PROBE,
                   "http://napcat:6099"], input_text=token, timeout=8)
    try: parsed = json.loads(raw) if raw else {}
    except ValueError: parsed = {}
    if parsed.get("webui") in {"authenticated", "unconfigured", "requires_2fa", "authentication_failed", "unavailable"}:
        result["webui"] = parsed["webui"]
    if parsed.get("qq") in {"online", "offline", "waiting", "unknown", "unavailable"}: result["qq"] = parsed["qq"]
    if parsed.get("phase") in PHASES: result["phase"] = parsed["phase"]
    return result


def processes(container):
    raw = command(["docker", "top", container, "-eo", "pid,ppid,rss,comm"])
    rows = []
    if raw:
        for line in raw.splitlines()[1:]:
            columns = line.split()
            if len(columns) != 4: continue
            pid, ppid, rss, comm = columns
            if not all(x.isdigit() for x in (pid, ppid, rss)): continue
            # Process names are controlled vocabulary; never emit argv or unknown names.
            if comm.lower() not in {"qq", "node", "napcat", "chrome", "chromium", "bash", "sh", "xvfb"}: continue
            rows.append({"pid": int(pid), "ppid": int(ppid), "rss_kib": int(rss), "name": comm.lower()})
    rows.sort(key=lambda r: r["rss_kib"], reverse=True)
    return rows[:12]


def worker(container, proc_root=Path("/proc")):
    raw = command(["docker", "top", container, "-eo", "pid,ppid,rss,comm"])
    if not raw: return None
    for line in raw.splitlines()[1:1025]:
        columns = line.split()
        if len(columns) != 4 or not columns[0].isdigit(): continue
        pid = int(columns[0]); path = proc_root / str(pid)
        try:
            with (path / "environ").open("rb") as stream: env = stream.read(131073)
            if len(env) > 131072 or b"NAPCAT_WORKER_PROCESS=1" not in env.split(b"\0"): continue
            with (path / "status").open("r", encoding="utf-8", errors="replace") as stream: status_text = stream.read(65537)
            if len(status_text) > 65536: continue
        except OSError:
            continue
        ppid = re.search(r"^PPid:\s*(\d+)", status_text, re.M)
        rss = re.search(r"^VmRSS:\s*(\d+) kB", status_text, re.M)
        namespace = re.search(r"^NSpid:\s*([\d\s]+)$", status_text, re.M)
        return {"pid_host": pid, "ppid_host": int(ppid.group(1)) if ppid else None,
                "pid_namespace": int(namespace.group(1).split()[-1]) if namespace else None,
                "rss_kib": int(rss.group(1)) if rss else None}
    return None


def memory(container):
    item = docker_json(["stats", "--no-stream", "--format", "{{json .}}", container])
    if not isinstance(item, dict): return {"usage_bytes": None, "limit_bytes": None}
    # Docker CLI exposes human units here. Return normalized integer bytes only.
    usage = item.get("MemUsage", "").split("/")
    return {"usage_bytes": parse_size(usage[0]) if usage else None,
            "limit_bytes": parse_size(usage[1]) if len(usage) == 2 else None}


def parse_size(value):
    m = re.fullmatch(r"\s*(\d{1,12}(?:\.\d{1,3})?)\s*([KMGTP]?i?B)\s*", str(value))
    if not m: return None
    unit = m.group(2); power = {"B": 0, "KB": 1, "MB": 2, "GB": 3, "TB": 4, "PB": 5,
                               "KiB": 1, "MiB": 2, "GiB": 3, "TiB": 4, "PiB": 5}[unit]
    return int(float(m.group(1)) * (1024 if "i" in unit else 1000) ** power)


def crashes(container):
    raw = command(["docker", "logs", "--timestamps", "--since", "24h", "--tail", "500", container], timeout=8, capture_stderr=True)
    if raw is None: return {"v8_heap_oom_timestamps": [], "logs_available": False}
    found = []
    for line in raw.splitlines():
        stamp = iso(line)
        if stamp and CRASH.search(line): found.append(stamp)
    return {"v8_heap_oom_timestamps": list(dict.fromkeys(found))[-20:], "logs_available": True}


def collect(container, probe_container, config_dir, samples, interval):
    report = {"schema": 1, "captured_at": dt.datetime.now(dt.timezone.utc).isoformat(),
              "baseline": baseline(container), "samples": []}
    for i in range(samples):
        if i: time.sleep(interval)
        rows = processes(container)
        report["samples"].append({"at": dt.datetime.now(dt.timezone.utc).isoformat(),
                                  "memory": memory(container), "processes": rows,
                                  "worker": worker(container), "login": status(probe_container, config_dir),
                                  "crashes_last_24h": crashes(container)})
    return report


def write_rotated(path, line, max_bytes, keep):
    path = Path(path); path.parent.mkdir(parents=True, exist_ok=True)
    if path.is_symlink(): raise ValueError("output path must not be a symlink")
    encoded = (line + "\n").encode()
    if len(encoded) > max_bytes: raise ValueError("one report exceeds max bytes")
    if path.exists() and path.stat().st_size + len(encoded) > max_bytes:
        for i in range(keep, 1, -1):
            source = Path(f"{path}.{i-1}")
            target = Path(f"{path}.{i}")
            if source.exists(): os.replace(source, target)
        os.replace(path, Path(f"{path}.1"))
    fd = os.open(path, os.O_WRONLY | os.O_APPEND | os.O_CREAT | getattr(os, "O_NOFOLLOW", 0), 0o600)
    os.fchmod(fd, 0o600)
    with os.fdopen(fd, "ab") as out: out.write(encoded)


def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--container", default=CONTAINER, help="Docker container name")
    p.add_argument("--probe-container", default=PROBE_CONTAINER, help="qq-bot container with Node for WebUI probe")
    p.add_argument("--config-dir", default="data/napcat/config", help="local NapCat config directory")
    p.add_argument("--samples", type=int, default=5, help="1-30 samples (default: 5)")
    p.add_argument("--interval", type=int, default=60, help="seconds between samples (default: 60)")
    p.add_argument("--output", help="append one JSON line to a local file")
    p.add_argument("--max-bytes", type=int, default=1048576, help="maximum bytes per output file")
    p.add_argument("--keep", type=int, default=3, help="number of rotated output files")
    a = p.parse_args(argv)
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,127}", a.container): p.error("invalid container name")
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,127}", a.probe_container): p.error("invalid probe container name")
    if not 1 <= a.samples <= 30 or not 1 <= a.interval <= 3600: p.error("samples or interval outside permitted range")
    if not 4096 <= a.max_bytes <= 10485760 or not 1 <= a.keep <= 10: p.error("rotation setting outside permitted range")
    report = collect(a.container, a.probe_container, a.config_dir, a.samples, a.interval)
    line = json.dumps(report, ensure_ascii=False, separators=(",", ":"))
    if a.output: write_rotated(a.output, line, a.max_bytes, a.keep)
    else: print(line)
    return 0


if __name__ == "__main__":
    try: sys.exit(main())
    except ValueError as error: sys.exit(f"diagnostic output error: {error}")
