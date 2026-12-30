"""Release metadata helpers. Run directly to check the GitHub draft without publishing."""

import re
from pathlib import Path

VERSION_FILES = (
    "package.json", "package-lock.json", "src-tauri/Cargo.toml", "src-tauri/Cargo.lock",
    "src-tauri/tauri.conf.json", "src-tauri/src/shared/version.rs", "src-tauri/Info.ios.plist",
    "src-tauri/gen/apple/pawchive-client_iOS/Info.plist", "src-tauri/gen/apple/project.yml",
)
VERSION_RE = re.compile(r"^[0-9]+\.[0-9]+\.[0-9]+(?:\.[0-9]+)?$")


def bump_versions(root: Path, version: str) -> str:
    """Check all expected fields before writing any manifest. Preserve comments and layout."""
    if not VERSION_RE.fullmatch(version):
        raise ValueError("Expected a version like 1.2.3 or 1.2.3.4")
    major, minor, *patch = version.split(".")
    internal = f"{major}.{minor}.{sum(map(int, patch))}"
    updates = {path: (root / path).read_text() for path in VERSION_FILES}

    def replace(path, pattern, value=version, count=1):
        updated, found = re.subn(pattern, rf"\g<1>{value}\g<2>", updates[path],
                                 count=count, flags=re.M)
        if found != count:
            raise ValueError(f"Missing version field in {path}")
        updates[path] = updated

    json_version = r'("version"\s*:\s*")[\d.]+(")'
    replace("package.json", json_version)
    replace("package-lock.json", json_version, count=2)
    replace("src-tauri/tauri.conf.json", json_version, internal)
    replace("src-tauri/tauri.conf.json", r'("iOS"\s*:\s*\{[^}]*"bundleVersion"\s*:\s*")[\d.]+(")')
    replace("src-tauri/Cargo.toml", r'^(version = ")[\d.]+(")$', internal)
    replace("src-tauri/Cargo.lock", r'^(name = "pawchive-client"\nversion = ")[\d.]+(")$', internal)
    replace("src-tauri/src/shared/version.rs", r'^(pub const APP_VERSION: &str = ")[\d.]+(";)$')
    for key in ("CFBundleShortVersionString", "CFBundleVersion"):
        for path in ("src-tauri/Info.ios.plist", "src-tauri/gen/apple/pawchive-client_iOS/Info.plist"):
            replace(path, rf"(<key>{key}</key>\s*<string>)[\d.]+(</string>)")
        replace("src-tauri/gen/apple/project.yml", rf'^( +{key}: *"?)[\d.]+("?)$')

    for path, contents in updates.items():
        (root / path).write_text(contents)
    return internal


def workflows_ready(runs: list[dict], tag: str, sha: str) -> bool:
    """GitHub returns newest runs first. Never reuse an earlier successful attempt."""
    pending = {"Release", "Mobile Release"}
    current = {}
    for run in runs:
        if run["head_branch"] == tag and run["head_sha"] == sha and run["name"] in pending:
            current.setdefault(run["name"], run)
    for name, run in current.items():
        if run["status"] == "completed":
            if run["conclusion"] != "success":
                raise ValueError(f"{name} ended with {run['conclusion']}")
            pending.remove(name)
    return not pending


def check_draft(draft: dict, version: str) -> None:
    if draft.get("draft") is not True or draft.get("tag_name") != f"v{version}":
        raise ValueError(f"Expected a draft for v{version}")
    expected = {
        f"Pawchive-{version}-1.x86_64.rpm",
        "Pawchive_universal.app.tar.gz",
        f"Pawchive_{version}_amd64.AppImage",
        f"Pawchive_{version}_amd64.deb",
        f"Pawchive_{version}_android-arm64.apk",
        f"Pawchive_{version}_android-armv7.apk",
        f"Pawchive_{version}_ios-unsigned.ipa",
        f"Pawchive_{version}_universal.dmg",
        f"Pawchive_{version}_x64-setup.exe",
        f"Pawchive_{version}_x64_en-US.msi",
    }
    uploaded = {
        asset["name"] for asset in draft["assets"]
        if asset.get("state") == "uploaded" and asset.get("size", 0) > 0
    }
    missing = expected - uploaded
    if missing:
        raise ValueError("Missing or incomplete assets: " + ", ".join(sorted(missing)))


def verify_candidate(get, version: str, sha: str) -> int:
    """Read GitHub state again immediately before publishing the draft."""
    tag = f"v{version}"
    if get(f"/commits/{tag}")["sha"] != sha:
        raise ValueError("Release tag does not match the candidate commit")
    runs = get(f"/actions/runs?head_sha={sha}&per_page=100")["workflow_runs"]
    if not workflows_ready(runs, tag, sha):
        raise ValueError("Both release workflows must finish successfully")
    for draft in get("/releases?per_page=100"):
        if draft["tag_name"] == tag:
            check_draft(draft, version)
            return draft["id"]
    raise ValueError(f"No draft found for {tag}")


if __name__ == "__main__":
    import json
    import subprocess

    root = Path(__file__).resolve().parents[1]
    version = json.loads((root / "package.json").read_text())["version"]
    sha = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=root, text=True).strip()

    def github_get(path):
        output = subprocess.check_output(
            ["gh", "api", f"repos/tplw/Pawchive-Client{path}"], cwd=root
        )
        return json.loads(output)

    try:
        verify_candidate(github_get, version, sha)
    except ValueError as error:
        raise SystemExit(str(error)) from error
    print(f"Verified draft v{version} at {sha}")
