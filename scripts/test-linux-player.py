"""Exercise the packaged Tauri UI on a private X display with a silent test pattern."""

import json
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import time


def run(binary, clip, profile):
    import gi
    gi.require_version("Gdk", "3.0")
    gi.require_version("Atspi", "2.0")
    from gi.repository import Atspi, Gdk

    # Start with a small legacy profile. Let the application run its own
    # migrations, and make the creator index current to avoid a network sync.
    data = profile / "data" / "pw.pawchive.client"
    folder = data / "downloads"
    folder.mkdir(parents=True)
    name = "Fixture.mp4"
    video = folder / name
    shutil.copyfile(clip, video)
    db = sqlite3.connect(data / "pawchive.sqlite3")
    for migration in sorted((Path(__file__).resolve().parents[1] / "src-tauri/migrations").glob("*.sql"))[:4]:
        db.executescript(migration.read_text())
    db.execute("PRAGMA user_version=4")
    now = int(time.time())
    settings = dict(playbackEngine="automatic", playbackStats=True, volume=0, autoplayNext=False,
                    autoCheckUpdates=False, downloadDir=str(folder))
    db.execute("INSERT INTO settings VALUES ('app',?),('creators_synced_at',?),('creators_import_state_synced','1')", (json.dumps(settings), str(now)))
    db.execute("INSERT INTO creators(service,id,name) VALUES ('patreon','1','Fixture')")
    db.execute("""INSERT INTO downloads(id,url,file_path,file_name,media_kind,title,
                 total_bytes,downloaded_bytes,status,created_at,updated_at)
                 VALUES ('1','https://file.pawchive.pw/data/fixture.mp4',?,?,'video',?,?,?,'completed',?,?)""",
               (str(video), name, name, video.stat().st_size, video.stat().st_size, now, now))
    db.commit()
    db.close()

    def nodes(node):
        if not node:
            return
        yield node
        for i in range(node.get_child_count()):
            yield from nodes(node.get_child_at_index(i))

    def control(label, wait=8):
        end = time.monotonic() + wait
        while time.monotonic() < end:
            if process.poll() is not None:
                raise RuntimeError("Pawchive exited early")
            for element in nodes(Atspi.get_desktop(0)):
                if element.get_role_name() == "button" and element.get_name() == label:
                    return element
            time.sleep(.15)
        raise RuntimeError(f"Missing control {label}")

    def click(label):
        box = control(label).get_extents(Atspi.CoordType.SCREEN)
        subprocess.run(["xdotool", "mousemove", str(box.x + box.width // 2),
                        str(box.y + box.height // 2), "click", "1"], check=True)

    def key(k):
        subprocess.run(["xdotool", "key", "--clearmodifiers", k], check=True)

    def read_pixels(label, compact):
        root = Gdk.get_default_root_window()
        image = Gdk.pixbuf_get_from_window(root, 0, 0, 1440, 960)
        rgb = image.get_pixels()
        stride, channels = image.get_rowstride(), image.get_n_channels()

        def samples(left, top, width, height, step):
            for y in range(top, top + height, step):
                for x in range(left, left + width, step):
                    offset = y * stride + x * channels
                    yield rgb[offset:offset + 3]

        if compact:
            box = control("Expand video player").get_extents(Atspi.CoordType.SCREEN)
            area = (box.x + 4, box.y + 4, box.width - 8, box.height - 8)
            # The rest of Downloads must survive every frame and the return
            # from the expanded view. A transparent window can lose that page.
            shell = list(samples(10, 40, 1410, 780, 20))
            if sum(max(p) >= 12 for p in shell) < len(shell) * .95:
                raise RuntimeError(f"{label} lost the surrounding page")
        else:
            area = (200, 160, 1000, 510)
        pixels = list(samples(*area, 4))
        colors = sum(max(p) - min(p) > 105 for p in pixels)
        return (pixels, colors) if pixels and colors >= len(pixels) * .45 else (None, 0)

    def check_pixels(label, compact=True, moving=False):
        deadline = time.monotonic() + 6
        previous = None
        while time.monotonic() < deadline:
            pixels, colors = read_pixels(label, compact)
            if pixels and (not moving or (previous and pixels != previous)):
                print(f"{label} visible test pattern {colors}/{len(pixels)}", flush=True)
                return
            previous = pixels
            time.sleep(.25)
        raise RuntimeError(f"{label} video remained hidden or frozen")

    process = subprocess.Popen([binary])
    try:
        control("Downloads")
        subprocess.run(["xdotool", "search", "--onlyvisible", "--name", "Pawchive", "windowfocus"], check=True)
        click("Downloads")
        click("Play " + name)
        control("Pause")
        # Some MP4s with an end-of-file index freeze just after preroll.
        # Confirm ongoing movement past those first decoded frames.
        time.sleep(1.25)
        check_pixels("playing", moving=True)
        key("k")
        control("Play")
        key("f")
        control("Minimize player")
        time.sleep(.65)
        check_pixels("paused and expanded", compact=False)
        forced = ("WEBKIT_DISABLE_DMABUF_RENDERER", "WEBKIT_DISABLE_COMPOSITING_MODE")
        expected = "WebView" if any(os.getenv(k) == "1" for k in forced) else "GStreamer"
        for node in nodes(Atspi.get_desktop(0)):
            if "Text" in node.get_interfaces():
                stats = Atspi.Text.get_text(node, 0, -1)
                if "Decoder" in stats:
                    if expected not in stats.splitlines()[0]:
                        raise RuntimeError(f"Expected {expected} playback")
                    print(stats.splitlines()[0], flush=True)
                    break
        else:
            raise RuntimeError("Decoder not reported")
        key("Escape")
        control("Expand video player")
        time.sleep(.65)
        check_pixels("minimized")
        key("k")
        control("Pause")
        check_pixels("resumed", moving=True)
        click("Stop playback")
    finally:
        process.terminate()
        try:
            process.wait(5)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait()


if __name__ == "__main__":
    if len(sys.argv) == 3:
        # Keep xdotool and AT-SPI on a private display and session bus.
        os.execvp("xvfb-run", ["xvfb-run", "-a", "-s", "-screen 0 1440x960x24",
                  "dbus-run-session", "--", sys.executable, __file__, "--isolated", *sys.argv[1:]])
    if len(sys.argv) != 4 or sys.argv[1] != "--isolated":
        raise SystemExit("Usage: test-linux-player.py <Pawchive binary> <12s testsrc2 MP4>")
    with tempfile.TemporaryDirectory(prefix="pawchive-test-") as tmp:
        home = Path(tmp)
        (home / "runtime").mkdir(mode=0o700)
        os.environ.update(HOME=tmp, XDG_DATA_HOME=str(home / "data"), XDG_CACHE_HOME=str(home / "cache"),
                          XDG_CONFIG_HOME=str(home / "config"), XDG_RUNTIME_DIR=str(home / "runtime"),
                          GTK_MODULES="atk-bridge", GDK_BACKEND="x11", GDK_SCALE="1")
        run(Path(sys.argv[2]).resolve(), Path(sys.argv[3]), home)
