"""Alternate two library_load builds on copies of a closed synthetic database."""

import argparse
from hashlib import sha256
import json
from pathlib import Path
import statistics
import subprocess


def run(binary, fixture):
    result = subprocess.run(
        [str(binary), "run", str(fixture)],
        stdout=subprocess.PIPE,
        check=True,
        encoding="utf-8",
    )
    cases = [json.loads(line) for line in result.stdout.splitlines()]
    if len(cases) != 25 or cases[-1].get("errors") != 0:
        raise RuntimeError("Incomplete run")
    return cases


def compare(base, candidate, fixture, pairs, report):
    binaries = {"before": base.resolve(), "after": candidate.resolve()}
    digests = {side: sha256(path.read_bytes()).hexdigest() for side, path in binaries.items()}
    wal = Path(str(fixture) + "-wal")
    if not fixture.is_file() or (wal.is_file() and wal.stat().st_size):
        raise ValueError("Use a closed library_load seed fixture with no pending WAL data")
    expected = None
    samples = []
    with report.open("x", encoding="utf-8") as output:
        for pair in range(pairs):
            order = ["before", "after"] if pair % 2 == 0 else ["after", "before"]
            for side in order:
                print(f"Pair {pair + 1}/{pairs}   {side}", flush=True)
                cases = run(binaries[side], fixture.resolve())
                observation = [{k: v for k, v in row.items() if k != "us"} for row in cases]
                if expected is None:
                    expected = observation
                if observation != expected:
                    mismatch = next(
                        a["name"] for a, b in zip(observation, expected) if a != b
                    )
                    raise RuntimeError(f"Output differs for {mismatch}")
                trial = dict(pair=pair, side=side, exe_sha256=digests[side], cases=cases)
                samples.append(trial)
                output.write(json.dumps(trial, ensure_ascii=False) + "\n")
                output.flush()
    print("Operation                  Before ms (median [min, max])   After ms (median [min, max])")
    for index, row in enumerate(expected):
        columns = []
        for side in binaries:
            ms = [s["cases"][index]["us"] / 1000 for s in samples if s["side"] == side]
            columns.append(f"{statistics.median(ms):.3f} [{min(ms):.3f}, {max(ms):.3f}]")
        print(f"{row['name']:<26} {columns[0]:<32} {columns[1]}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("base", type=Path)
    parser.add_argument("candidate", type=Path)
    parser.add_argument("fixture", type=Path)
    parser.add_argument("report", type=Path)
    parser.add_argument("--pairs", type=int, default=6)
    args = parser.parse_args()
    if args.pairs < 1:
        parser.error("at least one pair is required")
    compare(args.base, args.candidate, args.fixture, args.pairs, args.report)
