#!/usr/bin/env python3
"""Apply a narrow, auditable package substitution to the disposable TSS.MSR checkout."""

from __future__ import annotations

import hashlib
import json
import subprocess
from pathlib import Path

PROJECT = Path("deps/TSS.MSR/TSS.NET/TSS.Net/TSS.Net.csproj")
OUTPUT = Path("qualification-output/tssnet-cmac-dependency-patch.json")
OLD_REFERENCE = '<PackageReference Include="BouncyCastle.NetCore" Version="1.8.8" />'
NEW_REFERENCE = '<PackageReference Include="BouncyCastle.Cryptography" Version="2.7.0" />'


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def main() -> None:
    original_bytes = PROJECT.read_bytes()
    original_text = original_bytes.decode("utf-8-sig")
    occurrences = original_text.count(OLD_REFERENCE)
    if occurrences != 1:
        raise SystemExit(
            f"Expected exactly one pinned BouncyCastle.NetCore 1.8.8 reference; found {occurrences}."
        )

    patched_text = original_text.replace(OLD_REFERENCE, NEW_REFERENCE)
    patched_bytes = patched_text.encode("utf-8")
    PROJECT.write_bytes(patched_bytes)

    source_commit = subprocess.check_output(
        ["git", "-C", "deps/TSS.MSR", "rev-parse", "HEAD"], text=True
    ).strip()
    OUTPUT.parent.mkdir(parents=True, exist_ok=True)
    record = {
        "qualificationOnly": True,
        "sourceRepository": "https://github.com/microsoft/TSS.MSR",
        "sourceCommit": source_commit,
        "projectPath": PROJECT.as_posix(),
        "originalProjectSha256": sha256(original_bytes),
        "patchedProjectSha256": sha256(patched_bytes),
        "originalPackage": "BouncyCastle.NetCore@1.8.8",
        "candidatePackage": "BouncyCastle.Cryptography@2.7.0",
        "replacementOccurrences": occurrences,
        "upstreamCheckoutModifiedOnlyForThisEphemeralJob": True,
    }
    OUTPUT.write_text(json.dumps(record, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(record, indent=2))


if __name__ == "__main__":
    main()
