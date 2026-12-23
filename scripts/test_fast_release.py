"""Rules of the release command `~/bin/roadviewer-fast-release` (AGENTS.md section 2, kept outside this repository).

Everything runs in temporary git repositories with a local `origin`; GitHub and Home Assistant are stand-ins, so no
test reaches the network. Skipped where the command is not installed. ROADVIEWER_FAST_RELEASE names another copy.
"""
import contextlib
import copy
import datetime as dt
import hashlib
import importlib.machinery
import importlib.util
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from unittest import mock

COMMAND = Path(os.environ.get("ROADVIEWER_FAST_RELEASE") or Path.home() / "bin/roadviewer-fast-release")
if not COMMAND.is_file():
    raise unittest.SkipTest(f"{COMMAND} is not installed")
sys.dont_write_bytecode = True
_loader = importlib.machinery.SourceFileLoader("fast_release", str(COMMAND))
fr = importlib.util.module_from_spec(importlib.util.spec_from_loader("fast_release", _loader))
sys.modules["fast_release"] = fr
_loader.exec_module(fr)

ROOT = Path(__file__).resolve().parents[1]
GROUPS = {f"g{n}": [f"test{n}.cjs"] for n in range(1, 10)}
GROUPS["g1"] = ["video_overlay.cjs", "test1.cjs"]
GROUPS["g5"] = ["replay_layout.cjs"]
GROUPS["g9"] = [{"file": "maps.cjs", "env": {"RV_MAP_PARTS": "many,leak"}}]
LABELS = {"g1": ["video_overlay", "test1"], "g5": ["replay_layout"], "g9": ["maps[map_parts=many,leak]"],
          **{f"g{n}": [f"test{n}"] for n in (2, 3, 4, 6, 7, 8)}}
EXPECTATIONS = {"entries": 10, "restart_allowed": ["maps[map_parts=many,leak]"]}
KNOWN = {"replay_layout": 48, "video_overlay": 938}


def git(cwd, *args):
    return subprocess.run(["git", *args], cwd=cwd, check=True, capture_output=True, text=True).stdout.strip()


def failure(label, line, message="overlap 1,2"):
    return {"label": label, "file": f"{label}.cjs", "line": line, "message": message,
            "message_sha256": hashlib.sha256(message.encode()).hexdigest()}


def result(label, line=None, message="overlap 1,2", **changed):
    file = label.split("[")[0] + ".cjs"
    row = {"label": label, "file": file, "outcome": "pass", "gate": "pass", "exit": 0, "leftover_processes": [],
           "shim": {"restarts": 0, "refused_restarts": 0}, "failure": {"errors": 0}}
    if isinstance(line, tuple):
        line, message = line
    if line:
        row.update(outcome="fail", gate="fail", exit=1,
                   failure={"errors": 1, "error": "AssertionError", "message": message, "line": line})
    return row | changed


def write_browser_run(root, failing=KNOWN, edit=lambda shards, gate: None, attempt=1):
    """The folders nine shards and the aggregation leave behind; `edit` changes them before they are written."""
    def gate_of(rows):
        failed = [f"{row['label']} fail ({row['outcome']}, {row['failure']})" for row in rows if row["gate"] == "fail"]
        return {"ok": not failed, "reasons": failed, "counts": {"pass": len(rows) - len(failed), "fail": len(failed)}}
    shards = {}
    for number in range(1, 10):
        rows = [result(label, failing.get(label)) for label in LABELS[f"g{number}"]]
        shards[number] = {"groups": [f"g{number}"], "selected": LABELS[f"g{number}"], "results": rows, "gate": gate_of(rows),
                          "interrupted": False, "runner_leftover_processes": [], "isolate": "on"}
        shards[number]["code"] = shards[number]["exit_code"] = int(not shards[number]["gate"]["ok"])
    rows = [row for shard in shards.values() for row in shard["results"]]
    gate = {"results": copy.deepcopy(rows), "gate": gate_of(rows)}
    gate["exit_code"] = int(not gate["gate"]["ok"])
    edit(shards, gate)
    for number, shard in shards.items():
        folder = root / f"browser-summary-{number}-attempt-{attempt}"
        folder.mkdir(parents=True)
        (folder / "exit-code").write_text(str(shard.pop("code")))
        (folder / "summary.json").write_text(json.dumps(shard))
    (root / "browser-gate").mkdir()
    code = gate.pop("code", gate["exit_code"])
    (root / "browser-gate/summary.json").write_text(json.dumps(gate))
    return code


class Quiet(unittest.TestCase):
    def setUp(self):
        self.temp = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.shown = self.enterContext(contextlib.redirect_stdout(io.StringIO()))
        self.enterContext(mock.patch.object(fr, "STATE", self.temp / "state"))

    def stops(self, text, call, *args, **kwargs):
        with self.assertRaises(fr.Stop) as stopped:
            call(*args, **kwargs)
        self.assertIn(text, str(stopped.exception))


class Grades(unittest.TestCase):
    def grade(self, path, status="M", old="100644", new="100644"):
        return fr.grade_change(fr.Change(path, status, old, new))[0].name

    def test_each_path_has_the_strictest_grade_that_fits(self):
        expected = {
            "REMOTE": ["Dockerfile", ".github/workflows/ci.yml", ".github/README.md", "scripts/notes.md", "scripts/x.py",
                       "Cargo.toml", "Cargo.lock", "rust-toolchain.toml", "build.rs", "roadviewer_hars/config.yaml",
                       "tests/browser/package.json", "tests/browser/package-lock.json", "tests/browser/run_browser_tests.py",
                       "tests/browser/expectations.json", "tests/browser/browser-groups.json", "src/main.rs", "src/version.rs",
                       "src/http_diagnostics.rs", "src/upload.rs", "src/ha_events.rs", "src/auth.rs", "src/network.rs",
                       "src/archive/drive_auth.rs", "src/archive/archiver_nas.rs", "resources/schema/cereal/log.capnp",
                       "new-folder/file.txt", "LICENSE", "web/../Dockerfile", "web/a\nb.js", "/web/a.js", "web//a.js"],
            "LIGHT": ["web/mici_face.wasm", "README.md", "docs/hars/STATUS.md", "docs/hars/measurements/x.json",
                      "roadviewer_hars/CHANGELOG.md"],
            "GATED": ["web/app.js", "web/other.wasm", "web/sub/mici_face.wasm", "src/face.rs", "src/http.rs",
                      "resources/log-fields.json", "tests/media.rs", "tests/browser/maps.cjs"],
        }
        for grade, paths in expected.items():
            for path in paths:
                with self.subTest(path):
                    self.assertEqual(self.grade(path), grade)

    def test_anything_but_a_plain_change_of_a_plain_file_is_remote(self):
        for path in ("web/app.js", "web/mici_face.wasm", "README.md"):
            for change in (("D", "100644", "000000"), ("T", "100644", "120000"), ("M", "100644", "100755"),
                           ("A", "000000", "120000"), ("A", "000000", "160000"), ("M", "100755", "100755")):
                with self.subTest(path=path, change=change):
                    self.assertEqual(self.grade(path, *change), "REMOTE")
        self.assertEqual(self.grade("src/new_module.rs", "A", "000000"), "REMOTE")
        self.assertEqual(self.grade("web/new.js", "A", "000000"), "GATED")

    def test_release_history(self):
        tree = fr.Tree(ROOT)
        if not all(tree.commit_of(f"2.8.{n}") for n in range(23, 30)):
            self.skipTest("the release tags are not in this checkout")
        found = {}
        for n in range(24, 30):
            old, new = f"2.8.{n - 1}", f"2.8.{n}^"
            found[n] = fr.grade_changes(tree, old, new, tree.changes(old, new))[0].name
        self.assertEqual(found, {24: "LIGHT", 25: "GATED", 26: "LIGHT", 27: "REMOTE", 28: "GATED", 29: "GATED"})


class BrowserEvidence(Quiet):
    def evidence(self, failing=KNOWN, edit=lambda shards, gate: None):
        root = Path(tempfile.mkdtemp(dir=self.temp))
        code = write_browser_run(root, failing, edit)
        folders = {n: root / f"browser-summary-{n}-attempt-1" for n in range(1, 10)
                   if (root / f"browser-summary-{n}-attempt-1").is_dir()}
        failures, problems = fr.browser_evidence(LABELS, EXPECTATIONS, folders, root / "browser-gate", code)
        return {"failures": failures, "problems": problems}

    def test_the_same_known_failures_are_exempt(self):
        found = self.evidence()
        self.assertEqual([(f["file"], f["line"]) for f in found["failures"]], [("replay_layout.cjs", 48), ("video_overlay.cjs", 938)])
        self.assertEqual(fr.exemption_problems(found, self.evidence()), [])
        self.assertEqual(fr.exemption_problems(self.evidence({}), None), [])
        self.assertEqual(fr.exemption_problems(self.evidence({"replay_layout": 48}), found), [], "a fixed failure is fine")

    def test_without_an_equal_reference_nothing_is_exempt(self):
        found = self.evidence()
        self.assertTrue(fr.exemption_problems(found, None))
        other = copy.deepcopy(found)
        other["failures"][0] = failure("replay_layout", 48, "overlap 1,3")
        self.assertTrue(fr.exemption_problems(found, other))

    def test_a_new_failure_stays_new_even_when_the_reference_has_it(self):
        for failing in (KNOWN | {"test3": 5}, KNOWN | {"replay_layout": 49}):
            found = self.evidence(failing)
            self.assertTrue(any("새 실패" in p for p in fr.exemption_problems(found, copy.deepcopy(found))))

    def test_other_trouble_beside_the_known_failures_is_seen(self):
        def add_reason(shards, gate):
            gate["gate"]["reasons"].append("shards/4: exit status 1, summary exit_code 0")

        def change(number, index=0, **changed):
            def edit(shards, gate):
                shards[number]["results"][index].update(changed)
                rows = shards[number]["results"]
                failed = [f"{r['label']} fail ({r['outcome']}, {r['failure']})" for r in rows if r["gate"] == "fail"]
                shards[number]["gate"] = {"ok": not failed, "reasons": failed,
                                          "counts": {"pass": len(rows) - len(failed), "fail": len(failed)}}
                shards[number]["code"] = shards[number]["exit_code"] = int(bool(failed))
            return edit

        failed = {"gate": "fail", "exit": None, "failure": {"errors": 0}}
        cases = {
            "timeout in the same shard": change(1, 1, outcome="timeout", **failed),
            "maps variant timed out": change(9, outcome="timeout", **failed),
            "isolation failed": change(3, outcome="isolation-failed", **failed),
            "second error in a known failure": change(5, failure={"errors": 2, "error": "AssertionError", "message": "m", "line": 48}),
            "not an assertion": change(5, failure={"errors": 1, "error": "TimeoutError", "message": "m", "line": 48}),
            "no line": change(5, failure={"errors": 1, "error": "AssertionError", "message": "m", "line": None}),
            "process left": change(2, leftover_processes=["chrome"]),
            "refused restart": change(2, shim={"restarts": 0, "refused_restarts": 1}),
            "restart where none is allowed": change(2, shim={"restarts": 1, "refused_restarts": 0}),
            "missing shard": lambda shards, gate: shards.pop(7),
            "missing entry": lambda shards, gate: shards[1]["results"].pop(),
            "entry run twice": lambda shards, gate: shards[2]["results"].append(shards[2]["results"][0]),
            "exit status disagrees": lambda shards, gate: shards[4].update(code=1),
            "known failure with exit 0": lambda shards, gate: shards[5].update(code=0),
            "interrupted": lambda shards, gate: shards[4].update(interrupted=True),
            "not isolated": lambda shards, gate: shards[4].update(isolate="off"),
            "extra aggregate reason": add_reason,
            "aggregate lacks an entry": lambda shards, gate: gate["results"].pop(),
            "aggregate has another message": lambda shards, gate: gate["results"][0]["failure"].update(message="other"),
            "aggregate has another outcome": lambda shards, gate: gate["results"][3].update(outcome="timeout"),
            "aggregate reason names another failure": lambda shards, gate: gate["gate"]["reasons"].__setitem__(
                0, gate["gate"]["reasons"][0].replace("overlap", "other")),
            "aggregate counts differ": lambda shards, gate: gate["gate"]["counts"].update({"pass": 1}),
            "aggregate process ended with 0": lambda shards, gate: gate.update(code=0),
            "aggregate process crashed": lambda shards, gate: gate.update(code=2),
            "aggregate summary has another exit code": lambda shards, gate: gate.update(exit_code=0, code=1),
            "unreadable field": lambda shards, gate: shards[4].pop("gate"),
        }
        reference = self.evidence()
        for name, edit in cases.items():
            with self.subTest(name):
                found = self.evidence(edit=edit)
                self.assertTrue(found["problems"])
                self.assertTrue(fr.exemption_problems(found, reference))

    def test_an_allowed_restart_is_no_trouble(self):
        def restart(shards, gate):
            for row in (shards[9]["results"][0], gate["results"][-1]):
                row.update(shim={"restarts": 2, "refused_restarts": 0})
        found = self.evidence(edit=restart)
        self.assertEqual(found["problems"], [])


class Repository(Quiet):
    """A repository with release 2.8.29 on origin/main, a stand-in GitHub and a stand-in Home Assistant."""
    def setUp(self):
        super().setUp()
        self.origin, self.work = self.temp / "origin.git", self.temp / "work"
        git(self.temp, "init", "--bare", "-q", "-b", "main", str(self.origin))
        git(self.temp, "init", "-q", "-b", "main", str(self.work))
        for key, value in {"user.name": "t", "user.email": "t@example.invalid", "commit.gpgsign": "false"}.items():
            git(self.work, "config", key, value)
        git(self.work, "remote", "add", "origin", str(self.origin))
        self.write_all("2.8.28")
        self.commit("start")
        self.tree = fr.Tree(self.work)
        self.bump("2.8.29")
        git(self.work, "tag", "2.8.29")
        git(self.work, "push", "-q", "origin", "main", "2.8.29")
        git(self.work, "fetch", "-q", "origin")
        self.base = git(self.work, "rev-parse", "HEAD")
        self.github = GitHub(self)
        first = self.github.runs[-1]
        self.enterContext(mock.patch.object(fr, "FIRST_BASELINE", {
            "version": "2.8.29", "sha": self.base, "url": first["url"],
            "failures": [{key: value for key, value in failure(label, line).items() if key != "message"}
                         for label, line in KNOWN.items()]}))
        self.ha = mock.Mock()
        self.ha.addon.return_value = {"version": "2.8.29", "state": "started"}
        self.idle = mock.Mock()
        self.updated = mock.Mock()
        real_run = fr.run

        def run(*cmd, **kwargs):
            if cmd[0] == "gh":
                return self.github.command(cmd)
            if "extract_release_notes.py" in " ".join(cmd):
                return subprocess.CompletedProcess(cmd, 0, "notes", "")
            return real_run(*cmd, **kwargs)

        for name, value in {"run": run, "local_checks": mock.Mock(), "HomeAssistant": lambda env: self.ha,
                            "require_idle": self.idle, "update_haos": self.updated, "verify_serving": mock.Mock(),
                            "wait_run": lambda run_id, *_: self.github.finish(run_id)}.items():
            self.enterContext(mock.patch.object(fr, name, value))
        self.enterContext(mock.patch.object(fr.time, "sleep"))
        # open_tree wants the real remote's name; the stand-in is a local path.
        self.enterContext(mock.patch.object(fr, "REPO", "origin"))

    def write_all(self, version):
        for name, line in fr.VERSION_LINES.items():
            path = self.work / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text("top\n" + line.format(v=version) + "\nend\n", encoding="utf-8")
        (self.work / "Cargo.toml").write_text(f'[package]\nname = "roadviewer-hars"\nversion = "{version}"\n')
        (self.work / "Cargo.lock").write_text(f'[[package]]\nname = "roadviewer-hars"\nversion = "{version}"\n')
        (self.work / fr.STATUS).parent.mkdir(parents=True, exist_ok=True)
        (self.work / fr.STATUS).write_text(f"현재 버전은 **{version}**이다\n**{version} 변경 사항** — 처음\n", encoding="utf-8")
        for name in fr.CHANGELOGS.values():
            (self.work / name).write_text(f"## {version}\n\n- 처음\n", encoding="utf-8")
        for name, text in {"web/app.js": "1\n", "web/mici_face.wasm": "wasm1", "src/http.rs": "fn list() {\n    1;\n}\n",
                           "tests/browser/browser-groups.json": json.dumps(GROUPS),
                           "tests/browser/expectations.json": json.dumps(EXPECTATIONS)}.items():
            (self.work / name).parent.mkdir(parents=True, exist_ok=True)
            (self.work / name).write_text(text)

    def commit(self, message="change"):
        git(self.work, "add", "-A")
        git(self.work, "commit", "-q", "-m", message)
        return git(self.work, "rev-parse", "HEAD")

    def change(self, name="web/app.js", text="2\n"):
        (self.work / name).parent.mkdir(parents=True, exist_ok=True)
        (self.work / name).write_text(text)
        return self.commit()

    def bump(self, version, edit=lambda: None):
        old = self.tree.package_version("HEAD")
        for name, text in fr.bumped_files(self.tree.read, old, version, {"ko": "- 새 기능", "en": "- New"}, "새 기능").items():
            (self.work / name).write_text(text, encoding="utf-8")
        edit()
        return self.commit(f"Release Road Viewer {version}")

    def tree_id(self, rev="HEAD"):
        return git(self.work, "rev-parse", f"{rev}^{{tree}}")

    def record_gate(self, rev="HEAD", failures=(), **changed):
        with mock.patch.object(fr, "tool_problems", return_value=[]):
            names = set(fr.gate_steps(changed.get("profile", "full"), "", Path(), Path())) - {"image build rules"}
        fr.write_record(fr.gate_path(self.tree_id(rev)), {
            "policy": fr.POLICY, "profile": "full", "tree": self.tree_id(rev), "commands": dict.fromkeys(names, 0),
            "tools": {"node": "v22.13.1", "nextest": "cargo-nextest 0.9.100 (x)", "rust": "rustc 1.100.0 (x)",
                      "ffmpeg": "ffmpeg version 6.1", "ffprobe": "ffprobe version 6.1"},
            "failures": list(failures), "problems": []} | changed)

    def record_audit(self, rev="HEAD", **changed):
        fr.write_record(fr.STATE / "audits" / f"{self.tree_id(rev)}.json", {
            "tree": self.tree_id(rev), "base": self.base, "verdict": "PASS", "security_touch": False,
            "implementer": "model-a", "auditor": "model-b", "evidence": ["read the whole diff"]} | changed)

    def release(self, *extra, version="2.8.30"):
        notes = self.temp / "notes.md"
        notes.write_text("- 새 기능\n", encoding="utf-8")
        fr.release(fr.parse_args(["--worktree", str(self.work), "--version", version, "--changelog-ko", str(notes),
                                  "--changelog-en", str(notes), *extra]))

    def remote(self, ref):
        return git(self.work, "ls-remote", "origin", ref).split("\t")[0]


class GitHub:
    """Runs per workflow and what the `gh` calls of the command return."""
    def __init__(self, repo):
        self.repo, self.runs, self.dispatched = repo, [], []
        self.releases, self.release_result = ["2.8.29", "2.8.28"], "success"
        self.add("release.yml", "push", repo.base, "2.8.29")
        self.add("ci.yml", "workflow_dispatch", repo.base, "check/rv-release-2.8.29", failing=KNOWN)

    def add(self, workflow, event, sha, branch, conclusion="success", status="completed", failing=None, edit=None):
        number = 100 + len(self.runs)
        self.runs.append({"workflow": workflow, "event": event, "headSha": sha, "headBranch": branch, "databaseId": number,
                          "status": status, "conclusion": conclusion if status == "completed" else "",
                          "createdAt": dt.datetime.fromtimestamp(time.time() + len(self.runs), dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
                          "workflowName": "HARS CI" if workflow == "ci.yml" else "HARS release", "attempt": 1, "url": f"https://example.invalid/runs/{number}",
                          "failing": failing or {}, "edit": edit})
        return self.runs[-1]

    def find(self, number):
        return next(run for run in self.runs if run["databaseId"] == int(number))

    def finish(self, number):
        run = self.find(number)
        if run["status"] != "completed":
            run.update(status="completed", conclusion="success")
        return self.view(run)

    def view(self, run):
        red = {f"Browser shard {g[1:]}" for g, labels in LABELS.items() if set(labels) & set(run["failing"])}
        red |= fr.CI_AGGREGATES if red else set()
        jobs = [{"name": name, "conclusion": "failure" if name in red else "success",
                 "steps": [{"name": "Set up job", "conclusion": "success"}, {"name": fr.CI_FAILING_STEP.get(name, "x"), "conclusion": "failure" if name in red else "success"}]}
                for name in fr.CI_REQUIRED] + [{"name": name, "conclusion": "skipped", "steps": []} for name in fr.CI_SKIPPED]
        view = {**run, "conclusion": "failure" if red else run["conclusion"], "updatedAt": run["createdAt"], "jobs": jobs}
        if run["edit"]:
            run["edit"](view)
        return view

    def command(self, cmd):
        text, cmd = "", list(cmd[1:])
        if cmd[:2] == ["release", "list"]:
            text = json.dumps([{"tagName": v, "isDraft": False, "isPrerelease": False} for v in self.releases])
        elif cmd[:2] == ["release", "view"]:
            text = "notes"
        elif cmd[:2] == ["run", "list"]:
            text = json.dumps([run for run in self.runs if run["workflow"] == cmd[cmd.index("--workflow") + 1]
                               and run["headSha"] == cmd[cmd.index("--commit") + 1]], default=str)
        elif cmd[:2] == ["run", "view"]:
            text = json.dumps(self.view(self.find(cmd[2])), default=str)
        elif cmd[:2] == ["run", "download"]:
            run = self.find(cmd[2])
            write_browser_run(Path(cmd[cmd.index("-D") + 1]), run["failing"], attempt=run["attempt"])
        elif cmd[:2] == ["workflow", "run"]:
            ref = cmd[cmd.index("--ref") + 1]
            self.dispatched.append(ref)
            sha = self.repo.remote(f"refs/heads/{ref}") or self.repo.remote(f"refs/tags/{ref}")
            made = self.add("ci.yml", "workflow_dispatch", sha, ref, failing=self.next_ci if ref.startswith("check/") else {},
                            status="completed" if ref.startswith("check/") else "in_progress")
            text = made["url"].replace("/runs/", "/actions/runs/") if self.shows_url else ""
        return subprocess.CompletedProcess(cmd, 0, text, "")

    next_ci = KNOWN
    shows_url = True

    def tag_pushed(self):
        """GitHub starts HARS release for a tag; the stand-in is told so by the wrapped push."""
        version = git(self.repo.work, "describe", "--tags", "--exact-match")
        if not [r for r in self.runs if r["headBranch"] == version and r["workflow"] == "release.yml"]:
            self.add("release.yml", "push", self.repo.remote(f"refs/tags/{version}"), version, self.release_result)
        if self.release_result == "success" and version not in self.releases:
            self.releases.append(version)


class Flow(Repository):
    def setUp(self):
        super().setUp()
        real = fr.push_tag

        def push_tag(*args):
            real(*args)
            self.github.tag_pushed()
        self.enterContext(mock.patch.object(fr, "push_tag", push_tag))

    def ready_gated(self):
        self.change()
        self.record_gate()
        self.record_audit()

    # M5: what lets a GATED change go without waiting for the remote CI
    def test_gated_change_with_both_records_goes_direct_and_main_follows_the_release(self):
        self.ready_gated()
        order = []
        self.updated.side_effect = lambda *_: order.append(self.remote("refs/heads/main"))
        self.release()
        head = git(self.work, "rev-parse", "HEAD")
        self.assertEqual(self.remote("refs/tags/2.8.30"), head)
        self.assertEqual(order, [head], "Home Assistant is updated after main has the commit")
        record = fr.read_record(fr.state_path("2.8.30"))
        self.assertEqual((record["route"], record["grade"], record["sha"]), ("direct", "GATED", head))
        self.assertEqual(self.github.dispatched, ["2.8.30"], "one CI run, after the release")
        self.assertEqual(record["post_ci"]["run"]["run_id"], self.github.runs[-1]["databaseId"])

    def test_gated_change_without_usable_records_waits_for_the_remote_ci(self):
        self.change()
        self.release()
        self.assertEqual(self.github.dispatched, ["check/rv-release-2.8.30"], "a checked commit needs no second run")
        record = fr.read_record(fr.state_path("2.8.30"))
        self.assertEqual((record["route"], record["ci"]["ref"]), ("remote", "check/rv-release-2.8.30"))
        head = git(self.work, "rev-parse", "HEAD")
        self.assertEqual(fr.approved_ci(self.tree, "2.8.30", head)[1], "approved")
        self.assertEqual(self.remote("refs/heads/check/rv-release-2.8.30"), "")

    def test_every_gap_in_the_records_blocks_a_direct_release(self):
        self.change()
        gates = {"old policy": {"policy": 0}, "wasm only": {"profile": "wasm"}, "failed command": {"commands": {"fmt": 1}},
                 "wrong tool": {"tools": {"node": "v24"}}, "browser trouble": {"problems": ["g3: x"]}, "other tree": {"tree": "x"},
                 "new failure": {"failures": [failure("a", 1)]},
                 "known line with another message": {"failures": [failure("replay_layout", 48, "moved")]},
                 "missing part": {"tools": None}}
        self.record_audit()
        for name, changed in gates.items():
            with self.subTest(name):
                self.record_gate(**changed)
                self.stops("생략할 수 없다", self.release, "--skip-remote-ci")
        self.record_gate()
        for name, changed in {"touches security": {"security_touch": True}, "no answer": {"security_touch": None},
                              "not a boolean": {"security_touch": "false"}, "not passed": {"verdict": "FAIL"},
                              "same model": {"auditor": "MODEL-A "}, "no evidence": {"evidence": []},
                              "other base": {"base": "x"}, "other tree": {"tree": "x"}}.items():
            with self.subTest(name):
                self.record_audit(**changed)
                self.stops("생략할 수 없다", self.release, "--skip-remote-ci")
        self.assertEqual(self.remote("refs/tags/2.8.30"), "")
        self.assertEqual(git(self.work, "status", "--porcelain"), "")

    def test_no_record_becomes_its_own_reference(self):
        """The first baseline is fixed in the command; equal records of the last release cannot stand in for it."""
        self.record_gate("HEAD", [failure("replay_layout", 48, "new coordinates")])
        self.change()
        self.record_audit()
        self.record_gate(failures=[failure("replay_layout", 48, "new coordinates")])
        self.stops("기준과 다르다", self.release, "--skip-remote-ci")
        self.record_gate(failures=[failure("replay_layout", 48)])
        self.release("--skip-remote-ci")
        self.assertEqual(self.github.dispatched, ["2.8.30"])

    def test_a_release_without_its_record_is_no_reference(self):
        run = self.github.add("ci.yml", "workflow_dispatch", self.base, "x", failing={"replay_layout": (48, "different coordinates")})
        self.assertEqual(fr.approved_ci(self.tree, "2.8.28", self.base)[:2], (None, "unknown"))
        evidence = fr.run_evidence(self.tree, run["databaseId"])
        self.assertTrue(fr.exemption_problems(evidence, fr.FIRST_BASELINE))
        self.ready_gated()
        self.release()
        self.github.runs[-1].update(status="completed", conclusion="success")
        head = git(self.work, "rev-parse", "HEAD")
        self.assertEqual(fr.approved_ci(self.tree, "2.8.30", head)[1], "approved")
        fr.state_path("2.8.30").unlink()
        self.assertEqual(fr.approved_ci(self.tree, "2.8.30", head)[:2], (None, "unknown"), "not even from the cached approval")
        self.assertIsNone(fr.ci_reference(self.tree, fr.Release("2.8.30", head)))

    def test_a_record_of_an_earlier_tree_does_not_count(self):
        self.ready_gated()
        self.change(text="3\n")
        self.stops("게이트 기록이 없다", self.release, "--skip-remote-ci")

    def test_protected_and_sensitive_changes_cannot_skip_the_remote_ci(self):
        self.change("scripts/x.py")
        self.record_gate()
        self.record_audit()
        self.stops("보호 경로", self.release, "--skip-remote-ci")
        git(self.work, "reset", "-q", "--hard", self.base)
        self.change("src/http.rs", "fn list() {\n    ingress_token();\n}\n")
        self.record_gate()
        self.record_audit()
        self.stops("보안 관련 줄", self.release, "--skip-remote-ci")

    def test_documents_go_direct_and_the_wasm_needs_its_test_and_origin(self):
        self.change("docs/hars/NOTE.md")
        self.release("--dry-run", "--skip-remote-ci")
        self.assertFalse(fr.state_path("2.8.30").exists())
        content = "wasm2"
        self.change(fr.WASM, content)
        digest = hashlib.sha256(content.encode()).hexdigest()
        origin = ("--wasm-commit", "a" * 40, "--wasm-sha256", digest)
        self.stops("게이트 기록이 없다", self.release, "--skip-remote-ci", *origin)
        self.record_gate(profile="wasm")
        self.stops("--wasm-commit", self.release, "--skip-remote-ci")
        self.stops("--wasm-sha256", self.release, "--skip-remote-ci", "--wasm-commit", "a" * 40, "--wasm-sha256", "0" * 64)
        self.release("--skip-remote-ci", *origin)
        record = fr.read_record(fr.state_path("2.8.30"))
        self.assertEqual((record["grade"], record["wasm"]), ("LIGHT", {"commit": "a" * 40, "sha256": digest}))

    def test_a_wasm_without_its_origin_is_not_released_on_any_route(self):
        self.change(fr.WASM, "wasm2")
        for route in ((), ("--remote-ci",), ("--dry-run",), ("--remote-ci", "--wasm-commit", "a" * 40)):
            with self.subTest(route):
                self.stops("상류 근거가 없다", self.release, *route)
        self.assertEqual(self.github.dispatched, [])

    # M4: what was checked is what is tagged
    def commit_when_idle_is_asked(self, name):
        def idle(_):
            self.idle.side_effect = None
            self.change(name)
        self.idle.side_effect = idle

    def test_a_commit_made_after_the_checks_is_not_released(self):
        self.ready_gated()
        self.commit_when_idle_is_asked("scripts/other.py")
        self.stops("HEAD가 바뀌었다", self.release)
        self.assertEqual((self.remote("refs/tags/2.8.30"), self.github.dispatched), ("", []))
        self.assertEqual(git(self.work, "log", "-1", "--format=%s"), "change", "stopped before the bump")

    def test_a_commit_made_after_a_finished_bump_was_checked_is_not_released(self):
        self.ready_gated()
        self.bump("2.8.30")
        self.commit_when_idle_is_asked("scripts/other.py")
        self.stops("HEAD가 바뀌었다", self.release)
        self.assertEqual(self.remote("refs/tags/2.8.30"), "")

    def test_the_bump_must_sit_on_the_checked_commit(self):
        self.change()
        inspected = self.tree.freeze()
        self.change(text="3\n")
        self.bump("2.8.30")
        self.stops("검사한 커밋 바로 위", fr.require_bump_of, self.tree, self.tree.freeze(), inspected)
        self.stops("검사한 커밋 바로 위", fr.push_tag, self.tree, "2.8.30", self.tree.freeze(), inspected, {})
        self.assertEqual(self.remote("refs/tags/2.8.30"), "")
        other_tree = fr.Frozen(git(self.work, "rev-parse", "HEAD^"), "0" * 40)
        self.stops("검사한 커밋 바로 위", fr.require_bump_of, self.tree, self.tree.freeze(), other_tree)

    # M8 on the remote path
    def test_a_new_failure_in_the_remote_ci_publishes_nothing(self):
        self.change()
        for failing in (KNOWN | {"test3": 7}, KNOWN | {"replay_layout": 50}):
            self.github.next_ci = failing
            self.stops("새 실패", self.release)
            self.assertEqual(self.remote("refs/tags/2.8.30"), "")
            self.assertEqual(self.remote("refs/heads/main"), self.base)

    def test_trouble_outside_the_browser_tests_is_not_exempt(self):
        def fail(name, step=None):
            def edit(view):
                job = next(job for job in view["jobs"] if job["name"] == name)
                job["conclusion"] = "failure"
                if step:
                    job["steps"].append({"name": step, "conclusion": "failure"})
            return edit

        def drop(view):
            view["jobs"] = [job for job in view["jobs"] if job["name"] != "Container (aarch64)"]

        for edit in (fail("Rust lint"), fail("Browser shard 1", "Run npm ci"), fail("Browser shard 3", "Browser tests"), drop):
            run = self.github.add("ci.yml", "workflow_dispatch", self.base, "x", failing=KNOWN, edit=edit)
            self.assertTrue(fr.run_evidence(self.tree, run["databaseId"])["problems"])
        run = self.github.add("ci.yml", "workflow_dispatch", self.base, "x", failing=KNOWN)
        run["attempt"] = 2
        self.assertEqual(fr.run_evidence(self.tree, run["databaseId"])["problems"], [])

    # M7: a new failure found after a release never becomes the next release's excuse
    def test_a_new_failure_after_a_direct_release_is_not_inherited(self):
        self.ready_gated()
        self.release()
        post = self.github.runs[-1]
        self.change(text="3\n")
        self.record_gate()
        self.record_audit(base=git(self.work, "rev-parse", "2.8.30"))
        self.stops("(running)", self.release, "--skip-remote-ci", version="2.8.31")
        post.update(status="completed", conclusion="failure", failing=KNOWN | {"test3": 7})
        self.stops("새 실패 test3.cjs:7", self.release, "--skip-remote-ci", version="2.8.31")
        self.github.next_ci = KNOWN | {"test3": 7}
        self.stops("새 실패 test3.cjs:7", self.release, version="2.8.31")
        self.github.next_ci = KNOWN
        self.release(version="2.8.31")
        self.assertEqual(self.remote("refs/heads/main"), git(self.work, "rev-parse", "HEAD"), "fixed again, against 2.8.29")

    def test_a_known_line_that_fails_differently_after_a_release_is_not_inherited(self):
        self.ready_gated()
        self.release()
        self.github.runs[-1].update(status="completed", conclusion="failure", failing=KNOWN | {"replay_layout": (48, "moved")})
        evidence, state, reason = fr.approved_ci(self.tree, "2.8.30", git(self.work, "rev-parse", "2.8.30"))
        self.assertEqual((evidence, state), (None, "rejected"))
        self.assertIn("기준과 다르다", reason)

    def released(self):
        """2.8.30 went direct; returns its commit, its post-release run and a checked change on top of it."""
        self.ready_gated()
        self.release()
        head, post = git(self.work, "rev-parse", "HEAD"), self.github.runs[-1]
        self.change(text="3\n")
        self.record_gate()
        self.record_audit(base=head)
        return head, post

    def post_state(self):
        return fr.read_record(fr.state_path("2.8.30"))["post_ci"]

    def test_only_the_recorded_run_is_judged(self):
        head, post = self.released()
        post.update(status="completed", conclusion="failure", failing={"test3": 7})
        self.github.add("ci.yml", "workflow_dispatch", head, "other-ref")
        self.github.add("ci.yml", "workflow_dispatch", head, "2.8.30")
        self.assertEqual(fr.approved_ci(self.tree, "2.8.30", head)[1], "rejected")
        self.stops("새 실패 test3.cjs:7", self.release, "--skip-remote-ci", version="2.8.31")
        self.assertEqual(self.post_state()["run"]["run_id"], post["databaseId"])
        self.assertEqual(self.github.dispatched, ["2.8.30"], "a judged run is not asked for again")

    def test_a_run_that_is_not_the_recorded_one_any_more_is_not_judged(self):
        head, post = self.released()
        post.update(status="completed", conclusion="success")
        for key, value in {"attempt": 2, "headBranch": "main", "headSha": self.base, "event": "push",
                           "workflowName": "Other", "createdAt": "2001-01-01T00:00:00Z"}.items():
            with self.subTest(key), mock.patch.dict(post, {key: value}):
                self.assertEqual(fr.approved_ci(self.tree, "2.8.30", head)[1], "changed")
        self.assertEqual(fr.approved_ci(self.tree, "2.8.30", head)[1], "approved")
        post.update(conclusion="failure", failing={"test3": 7})
        self.assertEqual(fr.approved_ci(self.tree, "2.8.30", head)[1], "approved", "a judged run is not fetched again")
        fr.write_record(fr.ci_path(head), fr.read_record(fr.ci_path(head)) | {"run_id": 1})
        self.assertEqual(fr.approved_ci(self.tree, "2.8.30", head)[1], "rejected", "a stored approval of another run")

    def test_a_cancelled_run_stays_open_and_is_asked_for_again(self):
        _, post = self.released()
        post.update(status="completed", conclusion="cancelled")
        self.stops("(cancelled)", self.release, "--skip-remote-ci", version="2.8.31")
        state = self.post_state()
        self.assertEqual([(old["state"], old["run"]["run_id"]) for old in state["history"]], [("cancelled", post["databaseId"])])
        self.assertNotEqual(state["run"]["run_id"], post["databaseId"])
        self.assertEqual(self.github.dispatched, ["2.8.30", "2.8.30"])
        self.stops("(running)", self.release, "--skip-remote-ci", version="2.8.31")
        self.github.runs[-1].update(status="completed", conclusion="success")
        self.release("--skip-remote-ci", version="2.8.31")

    def test_a_dry_run_asks_for_nothing(self):
        _, post = self.released()
        post.update(status="completed", conclusion="cancelled")
        before = self.post_state()
        self.release("--dry-run", version="2.8.31")
        self.assertEqual((self.post_state(), self.github.dispatched), (before, ["2.8.30"]))

    def test_a_run_that_never_appears_is_missing_not_replaced(self):
        self.github.shows_url = False
        hidden = mock.patch.object(fr, "list_runs", side_effect=lambda workflow, event, sha: [
            row for row in real(workflow, event, sha) if workflow != "ci.yml" or row["headBranch"] == "other-ref"])
        real = fr.list_runs
        with hidden:
            head, _ = self.released()
            self.github.add("ci.yml", "workflow_dispatch", head, "other-ref")
            self.assertEqual(self.post_state()["state"], "requested")
            self.stops("(missing)", self.release, "--skip-remote-ci", version="2.8.31")
            self.assertEqual(self.github.dispatched, ["2.8.30"], "too early to ask again")
            record = fr.read_record(fr.state_path("2.8.30"))
            record["post_ci"]["requested"] -= 3600
            fr.write_record(fr.state_path("2.8.30"), record)
            self.stops("(missing)", self.release, "--skip-remote-ci", version="2.8.31")
            self.assertEqual([old["state"] for old in self.post_state()["history"]], ["missing"])
            self.assertEqual(self.github.dispatched, ["2.8.30", "2.8.30"])
        self.release("--dry-run", version="2.8.31")

    def test_without_the_address_the_first_run_of_this_request_is_taken(self):
        self.github.shows_url = False
        self.ready_gated()
        self.release()
        self.assertEqual(self.post_state()["run"]["run_id"], self.github.runs[-1]["databaseId"])
        self.assertEqual(self.post_state()["run"]["ref"], "2.8.30")

    def test_a_missing_post_release_run_is_requested_by_the_next_release(self):
        self.ready_gated()
        with mock.patch.object(self.github, "command", side_effect=self.failing_dispatch()):
            self.release()
        self.assertEqual((self.post_state()["state"], self.post_state().get("run")), ("missing", None))
        fr.settle_post_ci("2.8.30")
        fr.settle_post_ci("2.8.30")
        fr.settle_post_ci("2.8.30")
        self.assertEqual(self.github.dispatched, ["2.8.30"])
        self.assertEqual(self.post_state()["run"]["run_id"], self.github.runs[-1]["databaseId"])

    def failing_dispatch(self):
        real = self.github.command

        def command(cmd):
            if cmd[1:3] == ("workflow", "run"):
                raise fr.Stop("HTTP 502")
            return real(cmd)
        return command

    # M6: stop and go on at every boundary
    def test_a_failed_release_leaves_main_and_home_assistant_alone_and_can_go_on(self):
        self.ready_gated()
        self.github.release_result = "failure"
        self.stops("main과 HAOS는 바꾸지 않았다", self.release)
        self.assertEqual(self.remote("refs/heads/main"), self.base)
        self.updated.assert_not_called()
        self.stops("main까지 반영된 버전에만", self.release, "--resume-haos")
        next(r for r in self.github.runs if r["headBranch"] == "2.8.30").update(conclusion="success")
        self.release()
        self.assertEqual(self.remote("refs/heads/main"), git(self.work, "rev-parse", "HEAD"))
        self.updated.assert_called_once()

    def test_a_tag_nobody_verified_here_goes_nowhere(self):
        self.change()
        self.bump("2.8.30")
        git(self.work, "tag", "2.8.30")
        git(self.work, "push", "-q", "origin", "2.8.30")
        self.stops("검증한 기록이 없다", self.release)
        fr.write_record(fr.state_path("2.8.30"), {"sha": self.base, "policy": fr.POLICY})
        self.stops("검증한 기록이 없다", self.release)

    def test_after_a_stop_in_home_assistant_nothing_is_pushed_again(self):
        self.ready_gated()
        self.updated.side_effect = fr.Stop("설치 실패")
        self.stops("설치 실패", self.release)
        head = git(self.work, "rev-parse", "HEAD")
        self.assertEqual(self.remote("refs/heads/main"), head)
        self.updated.side_effect = None
        self.release("--resume-haos")
        self.assertIn("main에 이미 들어 있다", self.shown.getvalue())
        self.assertEqual(self.github.dispatched, ["2.8.30"])

    def test_a_published_tag_without_its_record_is_not_installed(self):
        self.ready_gated()
        self.updated.side_effect = fr.Stop("설치 실패")
        self.stops("설치 실패", self.release)
        self.updated.reset_mock(side_effect=True)
        record = fr.read_record(fr.state_path("2.8.30"))
        fr.state_path("2.8.30").unlink()
        for extra in (("--resume-haos",), ()):
            self.stops("검증한 기록이 없다", self.release, *extra)
        for changed in ({"sha": self.base}, {"policy": 0}):
            fr.write_record(fr.state_path("2.8.30"), record | changed)
            self.stops("검증한 기록이 없다", self.release, "--resume-haos")
        self.updated.assert_not_called()
        fr.write_record(fr.state_path("2.8.30"), record)
        self.release("--resume-haos")
        self.updated.assert_called_once()

    def other_clone(self):
        clone = self.temp / "other"
        git(self.temp, "clone", "-q", str(self.origin), str(clone))
        git(clone, "config", "user.name", "o")
        git(clone, "config", "user.email", "o@example.invalid")
        return clone

    def test_a_main_that_moved_on_stops_the_release_before_and_after_the_tag(self):
        self.ready_gated()
        clone = self.other_clone()
        (clone / "web/app.js").write_text("other\n")
        git(clone, "commit", "-qam", "other")
        self.github.release_result = "failure"
        self.stops("main과 HAOS는", self.release)
        next(r for r in self.github.runs if r["headBranch"] == "2.8.30").update(conclusion="success")
        git(clone, "push", "-q", "origin", "main")
        self.stops("후손이어야", self.release)
        self.updated.assert_not_called()
        frozen = self.tree.freeze()
        self.stops("갈라졌다", fr.advance_main, self.tree, "2.8.30", frozen, self.ha)
        self.assertNotEqual(self.remote("refs/heads/main"), frozen.head)

    def test_a_main_with_a_later_version_is_not_installed_as_the_old_one(self):
        self.ready_gated()
        self.release()
        old = git(self.work, "rev-parse", "HEAD")
        self.change(text="4\n")
        self.bump("2.8.31")
        git(self.work, "push", "-q", "origin", "main")
        git(self.work, "checkout", "-q", "--detach", old)
        self.stops("이미 다른 버전(2.8.31)", self.release, "--resume-haos")

    def test_a_busy_home_assistant_keeps_main_where_it_is(self):
        self.ready_gated()
        self.idle.side_effect = [None, fr.Stop("업로드 진행 중")]
        self.stops("업로드 진행 중", self.release)
        self.assertEqual(self.remote("refs/heads/main"), self.base)
        self.idle.side_effect = None
        self.release()
        self.assertEqual(self.remote("refs/heads/main"), git(self.work, "rev-parse", "HEAD"))

    def test_other_release_notes_stop_before_main(self):
        self.ready_gated()
        with mock.patch.object(self.github, "command", side_effect=self.other_notes()):
            self.stops("CHANGELOG와 다르다", self.release)
        self.assertEqual(self.remote("refs/heads/main"), self.base)

    def other_notes(self):
        real = self.github.command
        return lambda cmd: subprocess.CompletedProcess(cmd, 0, "other", "") if cmd[1:3] == ("release", "view") else real(cmd)

    def test_a_local_tag_in_the_way_is_found_before_anything_is_pushed(self):
        self.ready_gated()
        git(self.work, "tag", "2.8.30", self.base)
        self.stops("로컬 태그 2.8.30", self.release)
        self.assertEqual(self.remote("refs/tags/2.8.30"), "")

    def test_after_a_failed_version_the_base_is_the_last_successful_release(self):
        self.ready_gated()
        self.github.release_result = "failure"
        self.stops("main과 HAOS는", self.release)
        self.change(text="5\n")
        self.stops("REMOTE Cargo.toml", self.release, "--skip-remote-ci", version="2.8.31")
        self.assertIn("2.8.29 → 2.8.31", self.shown.getvalue())

    def test_two_releases_cannot_run_at_once(self):
        with fr.exclusive("release"), self.assertRaises(fr.Stop), fr.exclusive("release"):
            pass


class Inputs(Repository):
    # M4: the base and the checked input are exactly what they are taken for
    def test_the_last_release_must_be_complete(self):
        self.change()
        self.assertEqual(fr.last_release(self.tree, "2.8.30"), fr.Release("2.8.29", self.base))
        self.stops("새 릴리스가 이미", fr.last_release, self.tree, "2.8.28")
        self.github.runs[0]["conclusion"] = "failure"
        self.stops("성공 실행이 없다", fr.last_release, self.tree, "2.8.30")
        self.github.runs[0]["conclusion"] = "success"
        git(self.work, "tag", "-f", "2.8.29", "HEAD")
        self.stops("원격과 로컬에서 다르다", fr.last_release, self.tree, "2.8.30")
        git(self.work, "push", "-qf", "origin", "2.8.29")
        self.stops("아직 origin/main에 없다", fr.last_release, self.tree, "2.8.30")

    def test_the_lock_file_must_have_the_package_version(self):
        self.change("Cargo.lock", '[[package]]\nname = "roadviewer-hars"\nversion = "2.8.1"\n')
        self.stops("Cargo.lock", self.tree.package_version, "HEAD")

    def test_files_a_checkout_would_not_have_are_refused(self):
        (self.work / ".gitignore").write_text("*.mp4\n/target/\n/artifacts/\nAGENTS.md\n")
        self.commit()
        for name in ("target/x", "artifacts/ccnc-compat.json", "AGENTS.md", "scripts/__pycache__/a.pyc", ".ruff_cache/a.mp4"):
            (self.work / name).parent.mkdir(parents=True, exist_ok=True)
            (self.work / name).write_text("x")
        (self.work / ".git/info/exclude").write_text("__pycache__/\n")
        self.tree.require_clean()
        (self.work / "web/.ruff_cache").mkdir()
        for name in ("web/new.js", "web/clip.mp4", "src/AGENTS.md", "web/.ruff_cache/a.mp4"):
            with self.subTest(name):
                (self.work / name).write_text("x")
                self.stops(name, self.tree.require_clean)
                (self.work / name).unlink()
        (self.work / "web/app.js").write_text("edited\n")
        self.stops("web/app.js", self.tree.require_clean)
        git(self.work, "update-index", "--assume-unchanged", "web/app.js")
        self.stops("변경을 숨긴 파일", self.tree.require_clean)

    def test_a_commit_during_the_checks_is_noticed(self):
        frozen = self.tree.freeze()
        self.tree.require_same(frozen)
        self.change()
        self.stops("HEAD가 바뀌었다", self.tree.require_same, frozen)

    def test_a_release_commit_holds_the_bump_and_nothing_else(self):
        self.change()
        start = git(self.work, "rev-parse", "HEAD")
        self.bump("2.8.30")
        self.assertTrue(fr.is_release_commit(self.tree, "2.8.30"))
        self.assertFalse(fr.is_release_commit(self.tree, "2.8.31"))

        def append(name, data):
            return lambda: (self.work / name).write_bytes((self.work / name).read_bytes() + data)
        changelog = fr.CHANGELOGS["ko"]
        for name, edit in {
            "extra file": append("web/app.js", b"x"), "status text": append(fr.STATUS, b"x"), "old notes": append(changelog, b"x"),
            "docker line": append("Dockerfile", b"RUN x\n"), "invalid byte": append("README.md", b"\xff"),
            "second heading": lambda: (self.work / changelog).write_text(
                (self.work / changelog).read_text().replace("- 새 기능", "- 새 기능\n\n## 1.0.0\n\n- x", 1)),
            "file mode": lambda: (self.work / "Dockerfile").chmod(0o755)}.items():
            with self.subTest(name):
                git(self.work, "reset", "-q", "--hard", start)
                self.bump("2.8.30", edit)
                with self.assertRaises(fr.Stop):
                    fr.is_release_commit(self.tree, "2.8.30")

    def test_renames_show_both_paths(self):
        git(self.work, "mv", "web/app.js", "docs/app.md")
        self.commit()
        changes = self.tree.changes("HEAD^", "HEAD")
        self.assertEqual({(c.path, c.status) for c in changes}, {("web/app.js", "D"), ("docs/app.md", "A")})
        self.assertEqual(fr.grade_changes(self.tree, "HEAD^", "HEAD", changes)[0].name, "REMOTE")


class LocalGate(Repository):
    """--local-gate with recorded command results instead of real builds and browsers."""
    def gate(self, failing=KNOWN, code=lambda cmd: 0, during=lambda: None, aggregate=None):
        def logged(cmd, log, cwd, env, timeout=0):
            Path(log).write_text(" ".join(cmd))
            if "--groups" in cmd or "--aggregate" in cmd:
                source = self.temp / "browser"
                if not source.exists():
                    write_browser_run(source, failing)
                out = Path(cmd[cmd.index("--out") + 1])
                name = f"browser-summary-{cmd[cmd.index('--groups') + 1][1:]}-attempt-1" if "--groups" in cmd else "browser-gate"
                out.mkdir(exist_ok=True)
                shutil.copy(source / name / "summary.json", out)
                if "--aggregate" in cmd:
                    during()
                    return int(bool(failing)) if aggregate is None else aggregate
                return int((source / name / "exit-code").read_text())
            return code(cmd)
        with mock.patch.object(fr, "logged", logged), mock.patch.object(fr, "install_gate_tools", return_value="python"), \
                mock.patch.object(fr, "tool_versions", return_value={
                    "node": "v22.13.1", "nextest": "cargo-nextest 0.9.100 (x)", "rust": "rustc 1.100.0 (x)",
                    "ffmpeg": "ffmpeg version 6.1", "ffprobe": "ffprobe version 6.1"}), \
                mock.patch.object(fr, "gh_json", side_effect=AssertionError("GitHub was asked")):
            return fr.main(["--worktree", str(self.work), "--local-gate"])

    def test_the_record_is_accepted_for_this_tree_only(self):
        self.assertEqual(self.gate(), 0)
        reference = fr.FIRST_BASELINE
        self.assertEqual(len(fr.read_record(fr.gate_path(self.tree_id()))["failures"]), 2)
        self.assertEqual(fr.gate_problems(self.tree, "HEAD", "full", reference), [])
        self.change()
        self.assertTrue(fr.gate_problems(self.tree, "HEAD", "full", reference))
        self.assertFalse(str(fr.STATE).startswith(str(self.work)), "the record outlives the work tree")

    def test_the_exit_status_of_the_aggregation_counts(self):
        for aggregate in (0, 2, 124):
            with self.subTest(aggregate):
                self.assertEqual(self.gate(aggregate=aggregate), 1)
                self.assertTrue(fr.gate_problems(self.tree, "HEAD", "full", fr.FIRST_BASELINE))

    def test_a_failed_command_or_a_moved_head_leaves_no_record(self):
        with contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(self.gate(code=lambda cmd: int("clippy" in cmd)), 1)
            self.assertIsNone(fr.read_record(fr.gate_path(self.tree_id())))
            before = self.tree_id()
            self.assertEqual(self.gate(during=self.change), 1)
            self.assertIsNone(fr.read_record(fr.gate_path(before)))

    def test_the_parent_environment_does_not_reach_the_checks(self):
        with mock.patch.dict(os.environ, {"HARS_VERSION": "9.9.9", "HARS_DATA": "/x", "RV_TEST": "1", "HOMEASSISTANT_TOKEN": "t"}):
            self.assertFalse([k for k in fr.child_environment() if k.startswith(("HARS_", "RV_", "HOMEASSISTANT_"))])


class Records(Quiet):
    def test_unreadable_and_old_records_do_not_count(self):
        path = fr.STATE / "x.json"
        self.assertIsNone(fr.read_record(path))
        fr.write_record(path, {"a": 1})
        self.assertEqual(fr.read_record(path)["a"], 1)
        for text in ("{", "[]", '{"a": 1}', '{"schema": 0}'):
            path.write_text(text)
            self.assertIsNone(fr.read_record(path))

    def test_nothing_secret_is_written(self):
        with mock.patch.object(fr, "SECRETS", {"hunter2"}):
            fr.write_record(fr.STATE / "x.json", {"a": "hunter2"})
        self.assertNotIn("hunter2", (fr.STATE / "x.json").read_text())


if __name__ == "__main__":
    unittest.main()
