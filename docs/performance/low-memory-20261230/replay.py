"""Rebuild the PNG or database comparison in a separate output directory on 64-bit Windows."""
import argparse
import json
import os
from pathlib import Path
import subprocess
import sys
import zipfile


BASE = "731fa12a9380bd9ed344d974398c929571bab536"
HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
CORE = [
    "giant:import:0:1:critical:0",
    "giant:metadata:0:1:critical:0",
    "giant:bytes:0:1:critical:0",
    "giant:view:256:1:critical:0",
    "giant:view:2048:1:critical:0",
    "giant-rgb:import:0:1:critical:0",
    "mixed:both:256:6:critical:0",
    "mixed:cancel:0:1:normal:0",
    "other:both:256:6:saving:0",
    "small:import:0:1:normal:0",
    "medium:both:256:6:saving:0",
    "large:both:256:6:critical:0",
]
SYSTEM = [
    "giant:import:0:1:auto:256",
    "giant:metadata:0:1:auto:512",
    "giant:bytes:0:1:auto:256",
    "giant:view:256:1:auto:256",
    "giant:view:2048:1:auto:256",
    "giant-rgb:import:0:1:auto:256",
    "mixed:both:256:6:auto:512",
    "mixed:both:256:6:auto:1408",
    "mixed:both:256:6:auto:0",
    "small:both:256:6:auto:256",
    "stochastic:bytes:0:1:auto:128",
    "stochastic:view:256:1:auto:128",
    "medium:both:256:6:auto:512",
    "large:both:256:6:auto:0",
]
CAPS = [
    "giant:import:0:1:auto:32",
    "giant:metadata:0:1:auto:16",
    "giant:bytes:0:1:auto:32",
    "giant:view:256:1:auto:16",
    "giant:view:2048:1:auto:64",
    "giant-rgb:import:0:1:auto:32",
    "mixed:both:256:6:auto:48",
    "large:both:256:6:auto:64",
]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, required=True, help="new directory for generated data")
    parser.add_argument("--target-dir", type=Path, default=ROOT / "target")
    parser.add_argument("--rounds", type=int, default=6)
    parser.add_argument("--windows", action="store_true", help="use native memory detection in both executables")
    parser.add_argument("--smoke", action="store_true", help="skip the large concurrent suites")
    parser.add_argument("--reuse", action="store_true", help="use the last local release library build")
    source = parser.add_mutually_exclusive_group()
    source.add_argument("--depth16", action="store_true", help="compare 16-bit PNG import, metadata and thumbnails")
    source.add_argument("--prompts", type=int, choices=(10000, 100000, 1000000),
                        help="run only the six prompt queries, with this many generated records")
    args = parser.parse_args()
    if args.prompts and args.smoke:
        parser.error("--smoke applies to the PNG scenarios only")
    if os.name != "nt" or sys.maxsize < 2**32:
        parser.error("64-bit Windows is required for the Job Object measurements")
    if not __debug__ or os.environ.get("PYTHONOPTIMIZE"):
        parser.error("Use ordinary Python so output checks remain enabled")
    if args.rounds < 1:
        parser.error("choose at least one round")
    dest = args.out.resolve()
    target = args.target_dir.resolve()
    dest.mkdir(parents=True)
    env = dict(os.environ, TEMP=str(dest), TMP=str(dest), PYTHONDONTWRITEBYTECODE="1",
               PYTHONUTF8="1", CARGO_TARGET_DIR=str(target), OPENBLAS_NUM_THREADS="1")
    for key in ("RUSTC_WRAPPER", "TAURI_CONFIG", "BENCH_NATIVE", "BENCH_RAM", "ONLY_CHECK"):
        env.pop(key, None)
    with zipfile.ZipFile(HERE / "evidence.zip") as bundle:
        for script in ("fixtures.py", "measure.py", "job.py", "integrated.py", "exercise.rs",
                       "checks.rs", "totals.py", "stats.py", "build.py"):
            name = "prompt_driver.rs" if args.prompts and script == "exercise.rs" else script
            (dest / script).write_bytes(bundle.read("replay/" + name))
        if args.depth16:
            (dest / "fixtures16.py").write_bytes(bundle.read("replay/fixtures16.py"))
        if args.prompts:
            (dest / "replay_prompts.py").write_bytes(bundle.read("replay/replay_prompts.py"))

    def run(*command, out=None):
        subprocess.run(list(map(str, command)), cwd=ROOT, env=env, stdout=out, check=True)

    def python(script, *params, out=None):
        run(sys.executable, "-B", dest / script, *params, out=out)

    run("git", "cat-file", "-e", BASE + "^{commit}")
    if not args.reuse:
        run("cargo", "build", "--release", "--lib", "--locked", "-j", "1")
    if not env.get("CARGO_HOME"):
        env["CARGO_HOME"] = str(Path.home() / ".cargo")
    if args.windows:
        env["BENCH_NATIVE"] = "1"
    for rev, tag in ((BASE, "base"), ("work", "candidate")):
        with (dest / (tag + ".json")).open("w", encoding="utf-8") as out:
            python("build.py", rev, tag, target / "release", out=out)

    if args.prompts:
        python("replay_prompts.py", args.prompts, args.rounds)
        return

    cases = SYSTEM if args.windows else CORE
    if args.smoke:
        cases = cases[:-2]
    limits = CAPS[:-1] if args.smoke else CAPS
    if args.depth16:
        individual = ["large:import:0:1", "large:metadata:0:1", "large:view:256:1",
                      "large:view:96:1", "large:view:48:1"]
        batch = [] if args.smoke else ["medium:import:0:5", "medium:metadata:0:5", "medium:view:256:5"]
        cases = [key + (":auto:448" if args.windows else ":critical:448") for key in individual]
        cases += [key + (":auto:1024" if args.windows else ":normal:1024") for key in batch]
        limits = [key + ":auto:16" for key in individual] + [key + ":auto:64" for key in batch]
    python("fixtures16.py" if args.depth16 else "fixtures.py", *sorted({case.split(":")[0] for case in cases + limits}))
    expected = {}
    for name, tags, workload in (("ab", "base,candidate", cases), ("caps", "candidate", limits)):
        path = dest / (name + ".out")
        with path.open("w", encoding="utf-8") as out:
            python("integrated.py", name, tags, args.rounds, *workload, out=out)
        measurements = path.read_text(encoding="utf-8").splitlines()
        expected_count = args.rounds * len(tags.split(",")) * sum(
            1 + int(":view:" in case) for case in workload
        )
        if len(measurements) != expected_count:
            raise ValueError(f"Expected {expected_count} records in {name}, got {len(measurements)}")
        for line in measurements:
            row = json.loads(line)
            key = tuple(row["case"].split(":")[:4])
            cap = int(row["case"].split(":")[-1]) * 2**20
            if row["mem"]["limit"] != cap or (cap and row["mem"]["peak"] > cap):
                raise ValueError("Inconsistent process cap: " + row["case"])
            if name == "ab":
                if expected.setdefault(key, row["check"]) != row["check"]:
                    raise ValueError("Different results under memory pressure: " + row["case"])
            elif row["level"] != "critical" or expected[key] != row["check"]:
                raise ValueError("The limited run differed from the reference: " + row["case"])
        python("totals.py", name)


if __name__ == "__main__":
    main()
