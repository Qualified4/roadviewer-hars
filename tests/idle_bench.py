"""Linux idle benchmark. Run under unshare -rn with loopback enabled."""
import argparse
import hashlib
import http.client
import json
import math
import os
from pathlib import Path
import random
import shutil
import socket
import statistics
import subprocess
import tempfile
import time

HZ = os.sysconf("SC_CLK_TCK")
CPUS = sorted(os.sched_getaffinity(0))[:4]
WEB = Path(__file__).resolve().parents[1] / "web"


def dataset(root, count, seed):
    rng = random.Random(seed)
    digest = hashlib.sha256()
    size = 0
    for i in range(count):
        rid, gen = (f"{rng.getrandbits(128):032x}" for _ in range(2))
        folder = root / rid
        (folder / "prepared").mkdir(parents=True)
        events = [dict(k="brake", start=j*5, end=j*5+1, speed=rng.random()*90,
                       detail=dict(lane=j % 3, source="synthetic")) for j in range(8)]
        cameras = [dict(name=name, frames=1200, fps=20, duration=60)
                   for name in ("front", "wide", "driver")]
        summary = dict(km=rng.random(), speed=dict(max=101, avg=47), cameras=cameras)
        meta = dict(id=rid, status="ready", name=f"bench-{i}", uploaded=1700000000+i,
                    files={"rlog.zst": "rlog.zst", "camera.mp4": "camera.mp4"},
                    conversion_id=gen, video_downloads=[], drive_summary=summary,
                    drive_events=dict(v=1, gen=gen, items=events))
        for name, data in (("meta.json", meta), ("prepared/summary.json",
                           dict(drive_summary=summary, videos=cameras)),
                           ("rlog.zst", b"test"), ("camera.mp4", b"test")):
            if not isinstance(data, bytes):
                data = json.dumps(data, separators=(",", ":")).encode()
                size += len(data)
            digest.update((rid + "/" + name).encode() + b"\0" + data)
            (folder / name).write_bytes(data)
    return dict(records=count, files=count*4, json_bytes=size, sha256=digest.hexdigest())


def port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def request(ui, path, tag=None):
    conn = http.client.HTTPConnection("127.0.0.1", ui, timeout=60)
    try:
        start = time.monotonic()
        conn.request("GET", path, headers={"If-None-Match": tag} if tag else {})
        result = conn.getresponse()
        data = result.read()
        ms = (time.monotonic()-start)*1000
        if result.status != (304 if tag else 200):
            raise RuntimeError((path, result.status, data[:100]))
        return result.getheader("ETag"), data, ms
    finally:
        conn.close()


def lists(ui, count):
    times = []
    for path in ("/api/logs?view=summary", "/api/logs"):
        tag, body, ms = request(ui, path)
        if not tag or len(json.loads(body)["logs"]) != count:
            raise RuntimeError("missing records or ETag")
        times.extend([ms, request(ui, path, tag)[2]])
    return times


def sample(proc):
    stat = (proc / "stat").read_text().rsplit(")", 1)[1].split()
    status = dict(line.split(":", 1) for line in (proc / "status").read_text().splitlines())
    return (time.monotonic(), int(stat[11])+int(stat[12]),
            *(int(status[k].split()[0])*1024 for k in ("VmRSS", "RssAnon")))


def p95(xs):
    return sorted(xs)[math.ceil(.95*len(xs))-1]


def measure(proc, seconds):
    rollup = (proc / "smaps_rollup").read_text()
    start = previous = sample(proc)
    samples = []
    for i in range(seconds):
        time.sleep(max(0, start[0]+i+1-time.monotonic()))
        current = sample(proc)
        if current[0]-previous[0] > 1.5:
            raise RuntimeError("missed sample")
        samples.append(dict(t=current[0]-start[0], cpu_ms=(current[1]-previous[1])*1000/HZ,
                            rss=current[2], anon=current[3]))
        previous = current
    cpu = [s["cpu_ms"] for s in samples]
    windows = [cpu[i:i+10] for i in range(0, seconds-9, 10)]
    extra = [max(w)-statistics.median(w) for w in windows]
    load = sum(cpu)/samples[-1]["t"]
    return dict(samples=samples, anon=statistics.median(s["anon"] for s in samples[-60:]),
                rss=statistics.median(s["rss"] for s in samples[-60:]),
                cpu_ms_s=load, cpu_percent=load/40, typical_ms=statistics.median(cpu),
                extra=extra, extra_ms=statistics.median(extra), p95_ms=p95(extra),
                max_ms=max(cpu), smaps=[rollup, (proc/"smaps_rollup").read_text()])


def load(args, data, ui, proc):
    # Only mutate this server's private copy. Use tests/common/recording.rs::rlog().
    folder = min(p.parent for p in data.glob("*/meta.json") if len(p.parent.name) == 32)
    (folder / "rlog.zst").write_bytes(args.rlog.read_bytes())
    endpoint = "/api/logs/" + folder.name
    for method, action in (("DELETE", "prepared"), ("POST", "convert")):
        conn = http.client.HTTPConnection("127.0.0.1", ui, timeout=30)
        try:
            conn.request(method, endpoint+"/"+action, headers={"X-RoadViewer-Request": "1"})
            response = conn.getresponse()
            if response.status // 100 != 2:
                raise RuntimeError((action, response.status, response.read()[:100]))
            response.read()
        finally:
            conn.close()
    start = time.monotonic()
    claimed = None
    peak = 0
    while time.monotonic()-start < 90:
        meta = json.loads((folder/"meta.json").read_bytes())
        if meta["status"] == "error" or meta.get("memory_retries"):
            raise RuntimeError("conversion failed or retried")
        for thread in (proc/"task").glob("*/children"):
            try:
                for pid in thread.read_text().split():
                    peak = max(peak, sample(Path("/proc")/pid)[2])
            except (FileNotFoundError, ProcessLookupError, KeyError):
                pass  # short-lived conversion worker
        if meta["status"] == "processing" and claimed is None:
            claimed = time.monotonic()
        if meta["status"] == "ready":
            break
        time.sleep(.005)
    else:
        raise RuntimeError("conversion timeout")
    end = time.monotonic()
    times = lists(ui, args.records)
    return dict(total_ms=(end-start)*1000, wait_ms=(claimed-start)*1000 if claimed else None,
                conversion_ms=(end-claimed)*1000 if claimed else None, child_peak_sampled=peak,
                list_ms=times, list_p95_ms=p95(times), oom_retries=0,
                recovery=measure(proc, args.recovery))


def run(args, variant, source):
    with tempfile.TemporaryDirectory(dir=source.parent) as temp:
        data = Path(temp)/"data"
        shutil.copytree(source, data)
        ui, device = port(), port()
        while device == ui:
            device = port()
        env = dict(HARS_DATA=str(data), HARS_WEB=str(WEB), HARS_INGRESS_ONLY="0",
                   HARS_BIND=f"127.0.0.1:{ui}", HARS_DEVICE_BIND=f"127.0.0.1:{device}",
                   TOKIO_WORKER_THREADS="4", RUST_LOG="roadviewer_hars=info", PATH="/usr/bin")
        if variant == "after":
            env["MALLOC_ARENA_MAX"] = "2"
        binary = getattr(args, variant).resolve()
        with (Path(temp)/"server.log").open("w+") as log:
            child = subprocess.Popen([binary], env=env, stdout=log, stderr=log,
                                     preexec_fn=lambda: os.sched_setaffinity(0, CPUS))
            proc = Path("/proc")/str(child.pid)
            try:
                for _ in range(600):
                    if child.poll() is not None:
                        raise RuntimeError("server exited")
                    try:
                        with socket.create_connection(("127.0.0.1", ui), timeout=1):
                            break
                    except OSError:
                        time.sleep(.1)
                times = lists(ui, args.records)
                time.sleep(args.warmup)
                result = measure(proc, args.seconds)
                result.update(variant=variant, list_ms=times, list_p95_ms=p95(times))
                # A 64 MB aligned writable mapping is only a proxy for a glibc arena.
                result["arena_mapping_estimate"] = sum(
                    int(line.split("-")[0], 16) % (64 << 20) == 0 and " rw-p " in line
                    for line in (proc/"maps").read_text().splitlines())
                if args.recovery:
                    result["load"] = load(args, data, ui, proc)
                log.seek(0)
                result["maintenance"] = [line for line in log if "idle_trim" in line or "backfill" in line]
                return result
            finally:
                child.terminate()
                try:
                    child.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    child.kill()
                    child.wait()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--rlog", type=Path, help="synthetic recording for the recovery test")
    for name in ("before", "after", "output"):
        parser.add_argument("--"+name, type=Path, required=True)
    for name, default in dict(records=3473, seed=1519, warmup=60, seconds=180,
                              pairs=3, recovery=0).items():
        parser.add_argument("--"+name, type=int, default=default)
    args = parser.parse_args()
    if args.recovery and (args.recovery < 10 or not args.rlog):
        parser.error("recovery requires at least 10 seconds and --rlog")
    if len(CPUS) != 4 or args.seconds < 10:
        parser.error("need four CPUs and at least 10 seconds")
    if {row.split(":")[0].strip() for row in Path("/proc/net/dev").read_text().splitlines()[2:]} != {"lo"}:
        parser.error("use unshare -rn with loopback enabled")
    with tempfile.TemporaryDirectory(prefix="orca-scratch-idle-") as temp:
        source = Path(temp)/"source"
        results = dict(dataset=dataset(source, args.records, args.seed), cpus=CPUS,
                       memory_max=Path("/sys/fs/cgroup/memory.max").read_text().strip(),
                       filesystem=subprocess.check_output(["stat", "-f", "-c", "%T", temp], text=True).strip(),
                       options=vars(args), hz=HZ, threads=4, page_cache="warm copy", runs=[])
        for _ in range(args.pairs):
            for variant in ("before", "after"):
                result = run(args, variant, source)
                results["runs"].append(result)
                print(variant, result["anon"], result["cpu_percent"], result["extra_ms"], flush=True)
                args.output.write_text(json.dumps(results, default=str, indent=2))
        for key in ("anon", "rss", "cpu_percent", "extra_ms", "typical_ms", "list_p95_ms"):
            a, b = [statistics.median(r[key] for r in results["runs"] if r["variant"] == v)
                    for v in ("before", "after")]
            results[key] = dict(before=a, after=b, reduction=1-b/a if a else None)
        results["targets"] = {k: results[k]["after"] <= results[k]["before"]*ratio
                              for k, ratio in dict(anon=.5, cpu_percent=.3, extra_ms=.7,
                                                   list_p95_ms=1.1).items()}
        if args.recovery:
            for key in ("conversion_ms", "list_p95_ms", "child_peak_sampled", "wait_ms"):
                a, b = [statistics.median(r["load"][key] for r in results["runs"]
                                          if r["variant"] == v) for v in ("before", "after")]
                results["load_"+key] = dict(before=a, after=b)
                if key in ("conversion_ms", "list_p95_ms"):
                    results["targets"]["load_"+key] = b <= a*1.1
        results["targets"]["typical_ms"] = results["typical_ms"]["after"] <= 10
        args.output.write_text(json.dumps(results, default=str, indent=2))


if __name__ == "__main__":
    main()
