#!/usr/bin/env bash
set -euo pipefail

sudo apt-get update
# Request libunwind-dev explicitly so apt can replace conflicting LLVM unwind headers.
sudo apt-get install -y \
  libwebkit2gtk-4.1-dev librsvg2-dev patchelf \
  build-essential curl wget file libssl-dev libgtk-3-dev libunwind-dev libgstreamer1.0-dev \
  libayatana-appindicator3-dev libfuse2 rpm
