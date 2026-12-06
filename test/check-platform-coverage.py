"""Check that the Linux and macOS unit suites execute every reported source line."""
from pathlib import Path
import sys


def read_lcov(path):
    sources = {}
    for record in Path(path).read_text().split("end_of_record"):
        lines = record.splitlines()
        if not any(lines):
            continue
        source, = (line[3:] for line in lines if line.startswith("SF:"))
        counts = sources.setdefault(source, {})
        for line in lines:
            if line.startswith("DA:"):
                number, hits, *_ = line[3:].split(",")
                counts[int(number)] = counts.get(int(number), 0) + int(hits)
    return sources


def main(linux_path, macos_path):
    root = Path(__file__).resolve().parents[1]
    expected = {"media/dashboard.js"} | {
        file.relative_to(root).as_posix() for file in (root / "src").rglob("*.ts")
        if not file.name.endswith(".d.ts")
    }
    linux, macos = read_lcov(linux_path), read_lcov(macos_path)
    for platform, report in [("Linux", linux), ("macOS", macos)]:
        if report.keys() != expected:
            raise SystemExit(f"{platform} coverage source list differs: {sorted(report.keys() ^ expected)}")

    total = 0
    missed = []
    for source in sorted(expected):
        if not linux[source] or linux[source].keys() != macos[source].keys():
            raise SystemExit(f"Missing or inconsistent executable lines for {source}")
        for number, hits in linux[source].items():
            total += 1
            if hits == 0 and macos[source][number] == 0:
                missed.append(f"{source}:{number}")
    print(f"Linux and macOS unit tests covered {total - len(missed)}/{total} executable lines.")
    if missed:
        raise SystemExit("Uncovered lines:\n" + "\n".join(missed))


if __name__ == "__main__":
    main(*sys.argv[1:])
