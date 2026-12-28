"""Read-only cross-platform release metadata check. Requires Python 3.11+."""

import json
import plistlib
import re
import tomllib
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
TAURI = ROOT / "src-tauri"
APP_ID = "pw.pawchive.client"


def check_versions():
    version = json.loads((ROOT / "package.json").read_text())["version"]
    if not re.fullmatch(r"[0-9]+(?:\.[0-9]+){2,3}", version):
        raise SystemExit(f"Invalid package version {version!r}")
    major, minor, *patch = map(int, version.split("."))
    internal = f"{major}.{minor}.{sum(patch)}"
    errors = []

    def check(field, actual, expected=version):
        if actual != expected:
            errors.append(f"{field} expected {expected!r}, found {actual!r}")

    lock = json.loads((ROOT / "package-lock.json").read_text())
    check("package-lock.json", lock["version"])
    check("package-lock.json root package", lock["packages"][""]["version"])
    cargo = tomllib.loads((TAURI / "Cargo.toml").read_text())["package"]
    check("Cargo.toml", cargo["version"], internal)
    packages = tomllib.loads((TAURI / "Cargo.lock").read_text())["package"]
    locked = [p["version"] for p in packages if p["name"] == cargo["name"]]
    check("Cargo.lock", locked, [internal])
    conf = json.loads((TAURI / "tauri.conf.json").read_text())
    check("Tauri version", conf["version"], internal)
    check("Tauri identifier", conf["identifier"], APP_ID)
    check("iOS bundleVersion", conf["bundle"]["iOS"]["bundleVersion"])
    rust = (TAURI / "src/shared/version.rs").read_text()
    versions = re.findall(r'^pub const APP_VERSION: &str = "([^"]+)";', rust, re.M)
    check("APP_VERSION", versions, [version])
    android = (TAURI / "gen/android/app/build.gradle.kts").read_text()
    ids = re.findall(r'^\s*applicationId\s*=\s*"([^"]+)"', android, re.M)
    check("Android applicationId", ids, [APP_ID])

    project = (TAURI / "gen/apple/project.yml").read_text()
    for key, expected in (
        ("PRODUCT_BUNDLE_IDENTIFIER", APP_ID),
        ("CFBundleVersion", version),
        ("CFBundleShortVersionString", version),
    ):
        values = re.findall(rf'^\s*{key}:\s*"?([\w.]+)"?\s*$', project, re.M)
        check(f"project.yml {key}", values, [expected])
    for file in ("Info.ios.plist", "gen/apple/pawchive-client_iOS/Info.plist"):
        plist = plistlib.loads((TAURI / file).read_bytes())
        for key in ("CFBundleVersion", "CFBundleShortVersionString"):
            check(f"{file} {key}", plist.get(key))

    if errors:
        raise SystemExit("\n".join(errors))
    print(f"Verified {APP_ID} {version} (Cargo and Tauri {internal})")


if __name__ == "__main__":
    check_versions()
