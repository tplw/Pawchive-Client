import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import release


ROOT = Path(__file__).resolve().parents[1]


class ReleaseTests(unittest.TestCase):
    def test_versions_match_across_platforms(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            for path in (*release.VERSION_FILES, "src-tauri/gen/android/app/build.gradle.kts"):
                (root / path).parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(ROOT / path, root / path)
            (root / "scripts").mkdir()
            shutil.copyfile(ROOT / "scripts/check-versions.py", root / "scripts/check-versions.py")
            for version in ("2.3.4.1", "2.4.0"):
                release.bump_versions(root, version)
                subprocess.run([sys.executable, "scripts/check-versions.py"], cwd=root, check=True)
                self.assertIn(f'"version": "{version}"', (root / "package.json").read_text())

    def test_invalid_project_leaves_other_manifests_untouched(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            for path in release.VERSION_FILES:
                (root / path).parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(ROOT / path, root / path)
            (root / "src-tauri/gen/apple/project.yml").write_text("invalid")
            with self.assertRaises(ValueError):
                release.bump_versions(root, "9.8.7")
            self.assertEqual((root / "package.json").read_bytes(), (ROOT / "package.json").read_bytes())

    def test_failed_or_pending_mobile_blocks_publication(self):
        desktop = dict(name="Release", head_sha="abc", head_branch="v1.2.0",
                       status="completed", conclusion="success")
        mobile = dict(desktop, name="Mobile Release")
        ready = lambda runs: release.workflows_ready(runs, "v1.2.0", "abc")
        self.assertTrue(ready([desktop, mobile]))
        for status in ("failure", "cancelled", "skipped"):
            with self.assertRaises(ValueError):
                ready([desktop, dict(mobile, conclusion=status)])
        self.assertFalse(ready([desktop, dict(mobile, head_sha="old")]))
        self.assertFalse(ready([desktop, dict(mobile, head_branch="dev")]))
        self.assertFalse(ready([desktop, dict(mobile, status="in_progress"), mobile]))

    def test_only_complete_drafts_pass(self):
        names = [
            "Pawchive-1.2.0-1.x86_64.rpm", "Pawchive_universal.app.tar.gz",
            *["Pawchive_1.2.0_" + suffix for suffix in (
                "amd64.AppImage", "amd64.deb", "android-arm64.apk", "android-armv7.apk",
                "ios-unsigned.ipa", "universal.dmg", "x64-setup.exe", "x64_en-US.msi")],
        ]
        assets = [dict(name=name, size=12, state="uploaded") for name in names]
        draft = dict(tag_name="v1.2.0", draft=True, assets=assets)
        run = dict(head_sha="abc", head_branch="v1.2.0", status="completed", conclusion="success")
        responses = {
            "/commits/v1.2.0": {"sha": "abc"},
            "/actions/runs?head_sha=abc&per_page=100": {
                "workflow_runs": [dict(run, name="Release"), dict(run, name="Mobile Release")]
            },
            "/releases?per_page=100": [dict(draft, id=17)],
        }
        self.assertEqual(release.verify_candidate(responses.__getitem__, "1.2.0", "abc"), 17)
        with self.assertRaisesRegex(ValueError, "tag"):
            release.verify_candidate(responses.__getitem__, "1.2.0", "other")
        for i in range(10):
            with self.assertRaises(ValueError):
                release.check_draft(dict(draft, assets=assets[:i] + assets[i+1:]), "1.2.0")
        for changes in (dict(draft=False), dict(tag_name="v1.1.0"),
                        dict(assets=[dict(assets[0], size=0), *assets[1:]]),
                        dict(assets=[dict(assets[0], state="starter"), *assets[1:]])):
            with self.assertRaises(ValueError):
                release.check_draft({**draft, **changes}, "1.2.0")
