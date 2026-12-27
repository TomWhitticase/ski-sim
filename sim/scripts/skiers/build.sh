#!/usr/bin/env bash
# Build the MakeHuman skiers (sim/src/assets/skiers/female.glb, male.glb) from cached sources.
#
# Needs: Blender 4.2+ with the MPFB 2 extension and its CC0 "makehuman system assets" pack
# installed (Blender → Get Extensions → MPFB; then MPFB → Apply assets → system assets), and
# network once for the clothes (cached in data/raw/makehuman/clothes/) and gltf-transform (npx).
#
#   sim/scripts/skiers/build.sh [preview-dir]
#
# CI has no Blender, so the GLBs are committed; rerun this after changing the scripts.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
repo="$(cd "$here/../../.." && pwd)"
blender="${BLENDER:-/Applications/Blender.app/Contents/MacOS/Blender}"
out="$repo/sim/src/assets/skiers"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

python3 "$here/fetch.py"
mkdir -p "$out"
for body in female male; do
  "$blender" -b --python "$here/build-skier.py" -- "$tmp/$body.glb" "$body" ${1:+"$1"} \
    | grep -E '^(fit|skin|HEAD|TRIS|DONE)' || true
  test -s "$tmp/$body.glb"
  # Meshopt geometry (the sim registers the decoder); textures are already WebP.
  npx -y @gltf-transform/cli@4 meshopt "$tmp/$body.glb" "$out/$body.glb" --level medium
  ls -l "$out/$body.glb"
done
