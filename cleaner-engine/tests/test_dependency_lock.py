"""EO-ENGINE-LOCK-1: keep pyproject.toml, constraints.txt and the installed
environment in agreement.

The engine image used to run `pip install .` against `>=` ranges with no lock,
so every rebuild drifted (20 of 57 packages moved between two rebuilds).
constraints.txt pins the dogfood-tested set; these tests fail the engine CI
job when the lock and pyproject disagree, or when what is installed differs
from the lock.
"""
from __future__ import annotations

import re
import sys
import tomllib
from importlib import metadata
from pathlib import Path

import pytest
from packaging.specifiers import SpecifierSet
from packaging.version import Version

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

CONSTRAINTS_PATH = ROOT / "constraints.txt"
DOCKERFILE_PATH = ROOT / "Dockerfile"


def _canonical(name: str) -> str:
    return re.sub(r"[-_.]+", "-", name).strip().lower()


def _lock_pins() -> dict[str, Version]:
    pins: dict[str, Version] = {}
    for raw in CONSTRAINTS_PATH.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        if "==" not in line:
            pytest.fail(f"constraints.txt: non-pinned line {raw!r}; every entry must be name==version")
        name, _, version = line.partition("==")
        pins[_canonical(name)] = Version(version.strip())
    return pins


def _pyproject_requirements() -> list[tuple[str, str]]:
    data = tomllib.loads((ROOT / "pyproject.toml").read_text(encoding="utf-8"))
    deps = list(data["project"]["dependencies"])
    out: list[tuple[str, str]] = []
    for spec in deps:
        name = re.split(r"[\[<>=!~;]", spec, maxsplit=1)[0].strip()
        out.append((name, spec))
    return out


def test_lock_is_valid_and_self_consistent():
    pins = _lock_pins()
    assert pins, "constraints.txt is empty"


def test_every_pyproject_dependency_is_pinned_and_compatible():
    pins = _lock_pins()
    problems: list[str] = []
    for name, spec in _pyproject_requirements():
        pinned = pins.get(_canonical(name))
        if pinned is None:
            problems.append(f"{name!r} from pyproject has no pin in constraints.txt")
            continue
        rest = re.sub(r"\[[^\]]*\]", "", spec)[len(name):].split(";", 1)[0].strip()
        specifier = SpecifierSet(rest)
        if pinned not in specifier:
            problems.append(
                f"constraints.txt pins {name}=={pinned} which violates pyproject {spec!r}"
            )
    assert not problems, "pyproject/lock disagreement:\n" + "\n".join(problems)


def test_installed_versions_match_lock():
    pins = _lock_pins()
    problems: list[str] = []
    for name, pinned in pins.items():
        try:
            installed = Version(metadata.version(name))
        except metadata.PackageNotFoundError:
            problems.append(f"{name}=={pinned} is in constraints.txt but not installed")
            continue
        if installed != pinned:
            problems.append(f"installed {name}=={installed} != lock {pinned}")
    assert not problems, "installed versions drift from constraints.txt:\n" + "\n".join(problems)


def test_dockerfile_base_images_are_digest_pinned():
    # EO-ENGINE-LOCK-1 R1: the interpreter must be locked too, not just the
    # packages. `python:3.12-slim` drifted 3.12.14 vs the tested 3.12.16.
    from_lines = [
        line.strip()
        for line in DOCKERFILE_PATH.read_text(encoding="utf-8").splitlines()
        if re.match(r"^\s*FROM\b", line, re.IGNORECASE)
    ]
    assert from_lines, "Dockerfile has no FROM lines"
    unpinned = [line for line in from_lines if "@sha256:" not in line]
    assert not unpinned, (
        "Dockerfile FROM lines must carry an @sha256: digest:\n" + "\n".join(unpinned)
    )
