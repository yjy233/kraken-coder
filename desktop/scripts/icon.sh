#!/bin/sh
# Optional regeneration on macOS with librsvg installed. Packaging uses the checked-in icon.
set -eu
cd "$(dirname "$0")/.."
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
setdir="$tmp/Kraken.iconset"
mkdir "$setdir"
for n in 16 32 128 256 512; do
  rsvg-convert -w "$n" -h "$n" -o "$setdir/icon_${n}x${n}.png" icon.svg
  rsvg-convert -w "$((n*2))" -h "$((n*2))" -o "$setdir/icon_${n}x${n}@2x.png" icon.svg
done
iconutil -c icns -o icon.icns "$setdir"
