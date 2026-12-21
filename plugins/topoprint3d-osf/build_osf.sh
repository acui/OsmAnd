#!/bin/bash
# Packages the TopoPrint 3D web extension into an .osf.
set -euo pipefail
cd "$(dirname "$0")"
if ! command -v zip >/dev/null; then
	echo "zip is required (apt install zip)" >&2
	exit 1
fi
rm -f topoprint3d.osf
zip -qrDX topoprint3d.osf items.json extensions plugins
ls -lh topoprint3d.osf
