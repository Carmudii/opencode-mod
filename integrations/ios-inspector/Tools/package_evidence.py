"""Package annotated Swift compiler inputs into the inspector's build manifest."""
import argparse
import hashlib
import json
import os
import re
import subprocess
from pathlib import Path
import tempfile
import uuid


def source_revision(paths):
    """Report HEAD only when every source belongs to the same worktree."""
    identities = set()
    environment = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
    for directory in {p.resolve().parent for p in paths}:
        try:
            result = subprocess.run(["git", "-C", str(directory), "rev-parse", "--show-toplevel", "HEAD"],
                                    capture_output=True, check=True, text=True, env=environment)
        except (OSError, subprocess.CalledProcessError):
            return None
        root, separator, revision = result.stdout.rstrip("\n").rpartition("\n")
        if not separator or not re.fullmatch(r"(?:[0-9a-f]{40}|[0-9a-f]{64})", revision):
            return None
        identities.add((root, revision))
    return identities.pop()[1] if len(identities) == 1 else None


def evidence(module, paths):
    entries = []
    identifiers = set()
    for path in paths:
        if path.suffix != ".swift":
            raise ValueError(f"Expected a Swift compiler input: {path}")
        file_id = f"{module}/{path.name}"
        if file_id in identifiers:
            raise ValueError(f"Duplicate compiler file ID: {file_id}")
        identifiers.add(file_id)
        raw = path.read_bytes()
        digest = hashlib.sha256(raw).hexdigest()
        lines = raw.decode("utf-8").replace("\r\n", "\n").replace("\r", "\n").split("\n")
        start = None
        for number, line in enumerate(lines, 1):
            if line.rstrip().endswith("// inspector-evidence-begin"):
                if start is not None:
                    raise ValueError(f"Nested range in {file_id}:{number}")
                start = number
            elif line.rstrip().endswith("// inspector-evidence-end"):
                if start is None:
                    raise ValueError(f"Unmatched end in {file_id}:{number}")
            elif start is None and line.rstrip().endswith("// inspector-evidence"):
                start = number
            else:
                continue
            if line.rstrip().endswith("// inspector-evidence-begin"):
                continue
            text = "\n".join(lines[start - 1:number])
            entries.append(dict(file=file_id, startLine=start, endLine=number, fileSHA256=digest,
                                evidence=text, fingerprint=hashlib.sha256(text.encode()).hexdigest()))
            start = None
        if start is not None:
            raise ValueError(f"Unclosed range in {file_id}:{start}")
    build = dict(id=str(uuid.uuid4()))
    revision = source_revision(paths)
    if revision is not None:
        build["gitRevision"] = revision
    return dict(build=build, entries=entries)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--module", required=True)
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("sources", nargs="+", type=Path)
    args = parser.parse_args()
    manifest = evidence(args.module, args.sources)
    with tempfile.NamedTemporaryFile(mode="w", dir=args.output.parent, delete=False) as stream:
        try:
            json.dump(manifest, stream)
            stream.close()
            os.replace(stream.name, args.output)
        finally:
            Path(stream.name).unlink(missing_ok=True)


if __name__ == "__main__":
    main()
