#!/usr/bin/env bash
# Verify ZIP entries and ELF segments independently on the packaged ARM64 APK.
set -euo pipefail
apk=${1:?Pass an ARM64 APK}
sdk=${ANDROID_HOME:-${ANDROID_SDK_ROOT:?Set ANDROID_HOME or ANDROID_SDK_ROOT}}
ndk=${NDK_HOME:-"$sdk/ndk/27.0.12077973"}
readelf=("$ndk"/toolchains/llvm/prebuilt/*/bin/llvm-readelf)
"$sdk/build-tools/36.0.0/zipalign" -c -P 16 4 "$apk"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
unzip -Z1 "$apk" | grep -E '^lib/arm64-v8a/[^/]+\.so$' > "$tmp/libraries" || {
  echo "No ARM64 libraries in $apk" >&2
  exit 1
}
while IFS= read -r lib; do
  unzip -p "$apk" "$lib" > "$tmp/library.so"
  "${readelf[0]}" -lW "$tmp/library.so" > "$tmp/headers"
  segments=0
  while read -r alignment; do
    if (( alignment < 16384 )); then
      echo "$lib has $alignment LOAD alignment, expected at least 0x4000" >&2
      exit 1
    fi
    ((segments+=1))
  done < <(awk '$1 == "LOAD" { print $NF }' "$tmp/headers")
  (( segments > 0 )) || exit 1
  echo "$lib passes 16 KB alignment ($segments LOAD segments)"
done < "$tmp/libraries"
