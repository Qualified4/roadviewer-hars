"""The image build: what may invalidate which layer, the version checks and the push retries. No Docker needed."""
import contextlib
import io
import json
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import textwrap
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
import check_layer_cache  # noqa: E402
import push_image  # noqa: E402
import smoke_version  # noqa: E402


def workflow(name: str) -> str:
    return (ROOT / ".github/workflows" / name).read_text(encoding="utf-8")


class DockerfileOrder(unittest.TestCase):
    def setUp(self):
        text = (ROOT / "Dockerfile").read_text(encoding="utf-8").replace("\\\n", " ")
        lines = [line for line in text.splitlines() if line and not line.startswith("#")]
        starts = [i for i, line in enumerate(lines) if line.startswith("FROM ")] + [len(lines)]
        self.manifests, self.builder, self.runtime = (lines[a:b] for a, b in zip(starts, starts[1:]))

    def test_builder_reads_the_manifests_only_from_the_replaceable_stage(self):
        copies = [line for line in self.builder if line.startswith("COPY ")]
        self.assertEqual(copies, ["COPY --from=deps-manifest Cargo.toml Cargo.lock ./", "COPY build.rs ./",
                                  "COPY src ./src", "COPY resources ./resources"])
        self.assertFalse([line for line in self.builder if line.startswith(("ARG ", "ENV ")) or "VERSION" in line])

    def test_version_follows_the_executable_and_the_web_files(self):
        at = [next(i for i, line in enumerate(self.runtime) if line.startswith(start))
              for start in ("COPY --from=builder ", "COPY web ", "ARG BUILD_VERSION=", "LABEL ", "ENV ")]
        self.assertEqual(at, sorted(at))
        self.assertIn('HARS_VERSION="${BUILD_VERSION}"', self.runtime[at[-1]])


class NormalizedManifests(unittest.TestCase):
    def normalize(self, change=lambda name, text: text):
        with tempfile.TemporaryDirectory() as temp:
            root, out = Path(temp, "root"), Path(temp, "out")
            root.mkdir()
            for name in ("Cargo.toml", "Cargo.lock"):
                (root / name).write_text(change(name, (ROOT / name).read_text(encoding="utf-8")), encoding="utf-8")
            done = subprocess.run([sys.executable, ROOT / "scripts/normalize_deps_manifest.py", "--root", root, "--out", out],
                                  capture_output=True, text=True)
            return done, {path.name: path.read_text(encoding="utf-8") for path in out.glob("*")}

    def bump(self, *names):
        version = smoke_version.package_version()
        return lambda name, text: text.replace(f'"roadviewer-hars"\nversion = "{version}"',
                                               '"roadviewer-hars"\nversion = "77.0.1"') if name in names else text

    def test_a_version_bump_does_not_change_the_copies(self):
        done, before = self.normalize()
        self.assertEqual(done.returncode, 0, done.stderr)
        done, after = self.normalize(self.bump("Cargo.toml", "Cargo.lock"))
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertEqual(before, after)
        self.assertEqual(set(before), {"Cargo.toml", "Cargo.lock"})

    def test_a_lock_file_left_behind_is_refused(self):
        for name in ("Cargo.toml", "Cargo.lock"):
            done, copies = self.normalize(self.bump(name))
            self.assertNotEqual(done.returncode, 0)
            self.assertIn("77.0.1", done.stderr)
            self.assertEqual(copies, {})


class ServedVersion(unittest.TestCase):
    PAGES = {"/health": '{"version":"%s"}', "/": '<script src="assets/a.js?v=%s"></script>',
             "/assets/navigation.js": "import './page-scope.js?v=%s'"}

    def check(self, **changed):
        pages = {path: (200, (body % "2.8.30").encode()) for path, body in self.PAGES.items()}
        pages.update({{"health": "/health", "page": "/", "script": "/assets/navigation.js"}[k]: v for k, v in changed.items()})
        smoke_version.check_served_version(pages.__getitem__, "2.8.30")

    def test_the_built_version_passes(self):
        self.check()

    def test_any_other_answer_fails(self):
        for changed in ({"health": (200, b'{"version":"2.8.29"}')}, {"health": (500, b"")},
                        {"page": (200, b'"a.js?v=0.0.0"')}, {"page": (200, b"no assets")},
                        {"page": (200, b'"a.js?v=2.8.30" "b.js?v=2.8.29"')}, {"page": (404, b'"a.js?v=2.8.30"')},
                        {"script": (200, b"'./page-scope.js?v=__VERSION__'")}):
            with self.subTest(changed), self.assertRaises(AssertionError):
                self.check(**changed)


class PushRetries(unittest.TestCase):
    """`docker` is a script here that plays one line of `answers` per call: exit status, then output."""
    def push(self, *answers, timeout=10.0):
        with tempfile.TemporaryDirectory() as temp:
            for number, (code, output) in enumerate(answers, 1):
                Path(temp, f"{number}.txt").write_text(output + "\n", encoding="utf-8")
                Path(temp, f"{number}.code").write_text(str(code), encoding="utf-8")
            fake = Path(temp, "docker")
            fake.write_text(f'''#!/bin/sh
cd "{temp}"
n=$(($(cat calls 2>/dev/null || echo 0) + 1)); echo $n > calls
cat $n.txt
code=$(cat $n.code)
[ "$code" = hang ] && sleep 60
exit $code
''', encoding="utf-8")
            fake.chmod(0o755)
            shown = io.StringIO()
            with contextlib.redirect_stdout(shown):
                code = push_image.push_with_retries([str(fake), "push", "image"], timeout, 0)
            return code, int(Path(temp, "calls").read_text()), shown.getvalue()

    def test_success_is_not_repeated(self):
        self.assertEqual(self.push((0, "pushed"))[:2], (0, 1))

    def test_passing_failures_are_tried_again(self):
        for output in ("unknown blob", "received unexpected HTTP status: 503 Service Unavailable",
                       "unexpected status from PUT request to https://ghcr.io/v2/x: 500 Internal Server Error",
                       "write tcp 10.0.0.1:1->2.2.2.2:443: connection reset by peer", "net/http: TLS handshake timeout",
                       "Post \"https://ghcr.io/v2/x/blobs/uploads/\": EOF", "toomanyrequests: slow down"):
            with self.subTest(output):
                self.assertEqual(self.push((1, output), (0, "pushed"))[:2], (0, 2))

    def test_lasting_and_unknown_failures_stop_at_once_with_their_status(self):
        for output in ("denied: permission_denied: write_package", "unauthorized: authentication required",
                       "unexpected status from HEAD request: 403 Forbidden", "invalid reference format",
                       "An image does not exist locally with the tag: x", "something new",
                       "layer 5: digest: sha256:500 size: 503"):
            with self.subTest(output):
                self.assertEqual(self.push((7, output), (0, "pushed"))[:2], (7, 1))

    def test_the_last_error_and_status_survive_three_failures(self):
        code, calls, shown = self.push((1, "unknown blob"), (1, "unknown blob"), (5, "bad gateway"))
        self.assertEqual((code, calls), (5, 3))
        self.assertIn("::error::push attempt 3/3 failed (5): bad gateway", shown)

    def test_a_silent_push_is_ended_and_tried_again(self):
        self.assertEqual(self.push(("hang", "Preparing"), (0, "pushed"), timeout=1)[:2], (0, 2))


class LayerCache(unittest.TestCase):
    PULLED = "sha256:" + "a" * 64 + " 6.63MB / 6.63MB 0.5s done\n#{n} DONE 0.5s"

    def log(self, compile_="CACHED", executable="CACHED", web="CACHED"):
        return (f"#16 [builder 5/9] RUN mkdir src\n#16 CACHED\n#20 [builder 9/9] RUN cargo build\n#20 {compile_}\n"
                f"#17 [stage-2 3/4] COPY --from=builder /a /b\n#17 {executable}\n#25 [stage-2 4/4] COPY web /app/web\n#25 {web}\n")

    def test_marked_and_downloaded_layers_are_reused(self):
        self.assertEqual(check_layer_cache.uncached_steps(self.log(web=self.PULLED.format(n=25))), [])

    def test_steps_that_ran_are_named(self):
        ran = self.log("4.2    Compiling roadviewer-hars v0.0.0 (/build)\n#20 DONE 100.1s", "DONE 0.1s", "DONE 0.0s")
        self.assertEqual(len(check_layer_cache.uncached_steps(ran)), 3)
        self.assertEqual(len(check_layer_cache.uncached_steps(self.log(web="DONE 0.0s"))), 1)

    def test_a_log_without_the_steps_proves_nothing(self):
        with self.assertRaises(ValueError):
            check_layer_cache.uncached_steps("#1 DONE 0.0s\n")


class Workflows(unittest.TestCase):
    def test_every_image_build_uses_the_same_options(self):
        expected = {"--provenance=false", "--sbom=false", "--progress=plain",
                    '--build-context "deps-manifest=$RUNNER_TEMP/deps-manifest"', "--build-arg BUILD_ARCH=${{ matrix.arch }}"}
        for name, count in (("ci.yml", 1), ("release.yml", 1), ("cache-warmup.yml", 3)):
            builds = re.findall(r"docker buildx build .*?\n\s+\. 2>&1", workflow(name).replace("\\\n", " \n"), re.S)
            self.assertEqual(len(builds), count, name)
            for build in builds:
                self.assertFalse({option for option in expected if option not in build}, f"{name}: {build}")

    def test_warm_up_cannot_publish(self):
        text = re.sub(r"(?m)^\s*#.*$", "", workflow("cache-warmup.yml"))
        self.assertEqual(re.findall(r"(?m)^  (\w+):\n    inputs:", text), ["workflow_dispatch"])
        self.assertNotRegex(text, r"docker push|push_image|--push|imagetools create|gh release|git push|contents: write")
        self.assertIn("ignore-error=false", text)
        self.assertRegex(text, r"default: test\n")

    def test_one_writer_at_a_time_for_the_production_cache(self):
        group = r"    concurrency:\n      group: (.+)-\$\{\{ matrix\.arch \}\}\n      cancel-in-progress: false\n"
        release = workflow("release.yml")
        image = release[release.index("\n  image:"):release.index("\n  manifest:")]
        warm = workflow("cache-warmup.yml").split("\n  warm:")[1]
        self.assertEqual(re.findall(group, image), ["hars-layer-cache"])
        self.assertEqual(re.findall(group, warm),
                         ["${{ inputs.cache == 'production' && 'hars-layer-cache' || 'hars-layer-cache-test' }}"])
        writers = {name: text.count("--cache-to") for name in ("ci.yml", "release.yml", "cache-warmup.yml")
                   for text in [workflow(name)]}
        self.assertEqual(writers, {"ci.yml": 0, "release.yml": 1, "cache-warmup.yml": 1})
        self.assertIn("--cache-to", image)
        self.assertIn("--cache-to", warm)

    def gate_step(self, name, answer, sha="a" * 40, wanted=None):
        """Runs one step of the warm-up gate with a `gh` that applies the step's own filter to `answer`."""
        gate = workflow("cache-warmup.yml").split("\n  gate:")[1].split("\n  warm:")[0]
        step = next(part for part in gate.split("\n      - name: ") if part.startswith(name))
        script = textwrap.dedent(step.split("run: |\n")[1])
        with tempfile.TemporaryDirectory() as temp:
            Path(temp, "answer.json").write_text(json.dumps(answer), encoding="utf-8")
            fake = Path(temp, "gh")
            fake.write_text('#!/bin/sh\nwhile [ "$1" != --jq ]; do shift; done\nexec jq -r "$2" "$(dirname "$0")/answer.json"\n')
            fake.chmod(0o755)
            env = {"PATH": f"{temp}:/usr/bin:/bin", "GITHUB_SHA": sha, "GITHUB_REPOSITORY": "o/r", "WANTED": wanted or sha}
            return subprocess.run(["bash", "-e", "-o", "pipefail", "-c", script], env=env, capture_output=True).returncode

    def test_warm_up_builds_the_commit_it_was_asked_for(self):
        name = "The run builds the commit"
        self.assertEqual(self.gate_step(name, {}), 0)
        for wanted in ("b" * 40, "a" * 39, "main"):
            self.assertNotEqual(self.gate_step(name, {}, wanted=wanted), 0)

    @unittest.skipUnless(shutil.which("jq"), "jq is not installed")
    def test_production_needs_a_commit_on_main_with_a_successful_test_run(self):
        for status, code in {"identical": 0, "behind": 0, "ahead": 1, "diverged": 1}.items():
            with self.subTest(status):
                self.assertEqual(self.gate_step("The production cache takes", {"status": status}), code)
        good = {"head_sha": "a" * 40, "conclusion": "success", "display_title": "HARS cache warm-up: test " + "a" * 40}
        name = "The test cache was warmed"
        self.assertEqual(self.gate_step(name, {"workflow_runs": [good]}), 0)
        for changed in ({"head_sha": "b" * 40}, {"conclusion": "failure"},
                        {"display_title": good["display_title"].replace("test", "production")}):
            with self.subTest(changed):
                self.assertNotEqual(self.gate_step(name, {"workflow_runs": [good | changed]}), 0)
        self.assertNotEqual(self.gate_step(name, {"workflow_runs": []}), 0)
        text = workflow("cache-warmup.yml")
        self.assertIn('run-name: "HARS cache warm-up: ${{ inputs.cache }} ${{ inputs.sha }}"', text)
        self.assertEqual(text.count("        if: ${{ inputs.cache == 'production' }}\n"), 2)

    def test_release_checks_the_image_before_it_pushes(self):
        text = workflow("release.yml")
        self.assertNotIn("--entrypoint grep", text)
        steps = ["image_report.py", "container_smoke.py", "--entrypoint sha256sum", "push_image.py", "imagetools create"]
        self.assertEqual([text.index(step) for step in steps], sorted(text.index(step) for step in steps))


if __name__ == "__main__":
    unittest.main()
