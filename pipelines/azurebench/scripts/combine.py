"""Merge AzureBench datasets from this repository and external repositories into one release.

Usage: python3 combine.py <sources.json> <checkouts-dir> <output-dir>
Run from the repository root. Check out each external source's branch (normally its latest
commit) at <checkouts-dir>/<checkout> first; its tasks are pinned to the checked-out commit.
Writes dataset.jsonl, splits/<split>.txt (one per source) and sources.lock.json, which records
the commit used for each source, to <output-dir>.
Exit codes: 0 success, 1 a check failed, 2 usage error.
"""
import json
from pathlib import Path, PurePosixPath
import re
import subprocess
import sys

SHA = re.compile(r"[0-9a-f]{40}")
NAME = re.compile(r"[a-z0-9][a-z0-9-]*")
REPO = re.compile(r"https://github\.com/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+")


def canonical(url):
    url = url.rstrip("/")
    return url[:-4] if url.endswith(".git") else url


def relative(path):
    p = PurePosixPath(path)
    return bool(path) and not p.is_absolute() and ":" not in path and ".." not in p.parts


def head(root):
    result = subprocess.run(["git", "-C", str(root), "rev-parse", "HEAD"], capture_output=True, text=True)
    return result.stdout.strip() if result.returncode == 0 else None


def load_source(source, benchmark, checkouts, errors):
    before = len(errors)
    split = source.get("split", "")
    where = f"source {split or '?'}"
    if not NAME.fullmatch(split):
        errors.append(f"{where}: split must be lowercase letters, digits and hyphens")
    dataset = source.get("dataset", "")
    if not relative(dataset):
        errors.append(f"{where}: dataset must be a relative path inside the source")
        return None
    repo = source.get("repository")
    root, commit = Path("."), None
    if repo is not None:
        branch, checkout = source.get("branch", ""), source.get("checkout", "")
        if not REPO.fullmatch(repo):
            errors.append(f"{where}: repository must be https://github.com/<owner>/<repo>")
        if not branch:
            errors.append(f"{where}: branch is required")
        if not NAME.fullmatch(checkout):
            errors.append(f"{where}: checkout must be a simple folder name")
        if len(errors) > before:
            return None
        root = checkouts / checkout
        commit = head(root)
        if not commit or not SHA.fullmatch(commit):
            errors.append(f"{where}: {root} is not a git checkout")
            return None
    path = root / dataset
    if not path.is_file():
        errors.append(f"{where}: {path} not found")
        return None

    rows = []
    with open(path, encoding="utf-8-sig") as f:
        for number, line in enumerate(f, 1):
            if not line.strip():
                continue
            row = json.loads(line)
            if not row.get("instance_id") or not row.get("image_tag"):
                errors.append(f"{where}: {dataset}:{number} needs instance_id and image_tag")
                continue
            row["benchmark"] = benchmark
            if repo is not None and (row.get("task_path") or row.get("task_repo")):
                task_repo = canonical(row.get("task_repo") or repo)
                if task_repo == canonical(repo):
                    pinned = row.get("task_repo_commit")
                    if pinned and pinned != commit:
                        errors.append(f"{where}: {row['instance_id']} pins {pinned}, expected source commit {commit}")
                    row.update(task_repo=repo, task_repo_type="github", task_repo_commit=commit)
            rows.append(row)
    if not rows:
        errors.append(f"{where}: {dataset} has no tasks")
    lock = {
        "split": split, "repository": repo, "branch": source.get("branch"), "commit": commit, "dataset": dataset, "count": len(rows),
        "checkout": root.resolve().as_posix() if repo is not None else None,
    }
    return rows, lock


def main():
    if len(sys.argv) != 4:
        print(__doc__, file=sys.stderr)
        return 2
    config_path, checkouts, output = sys.argv[1], Path(sys.argv[2]), Path(sys.argv[3])
    with open(config_path, encoding="utf-8") as f:
        config = json.load(f)
    benchmark, sources = config["benchmark"], config["sources"]
    errors = []
    splits = [s.get("split") for s in sources]
    if len(set(splits)) != len(splits):
        errors.append(f"{config_path}: split names must be unique")
    if (output / "dataset.jsonl").exists():
        errors.append(f"{output}: already contains dataset.jsonl")

    merged, locks, owner = [], [], {}
    for source in sources:
        loaded = load_source(source, benchmark, checkouts, errors)
        if loaded is None:
            continue
        rows, lock = loaded
        for row in rows:
            first = owner.setdefault(row["instance_id"], lock["split"])
            if first != lock["split"]:
                errors.append(f"instance_id {row['instance_id']} is in both {first} and {lock['split']}")
        merged.append((lock["split"], rows))
        locks.append(lock)

    if errors:
        print("\n".join(errors))
        return 1
    (output / "splits").mkdir(parents=True, exist_ok=True)
    with open(output / "dataset.jsonl", "w", encoding="utf-8", newline="\n") as f:
        for split, rows in merged:
            for row in rows:
                f.write(json.dumps(row, separators=(",", ":")) + "\n")
            (output / "splits" / f"{split}.txt").write_text(
                "".join(r["instance_id"] + "\n" for r in rows), encoding="utf-8", newline="\n"
            )
    (output / "sources.lock.json").write_text(
        json.dumps({"benchmark": benchmark, "sources": locks}, indent=2) + "\n", encoding="utf-8", newline="\n"
    )
    print(", ".join(f"{lock['split']}: {lock['count']}" for lock in locks) + f" -> {output / 'dataset.jsonl'}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
