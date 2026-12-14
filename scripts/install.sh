#!/usr/bin/env bash
set -euo pipefail

UUID="headphones-battery@usman619.github.io"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
DEST_DIR="${HOME}/.local/share/gnome-shell/extensions/${UUID}"

if [[ "${1:-}" == "--uninstall" ]]; then
    echo "Disabling and removing ${UUID}..."
    gnome-extensions disable "${UUID}" 2>/dev/null || true
    rm -rf "${DEST_DIR}"
    echo "Uninstalled ${UUID}."
    exit 0
fi

echo "Compiling GSettings schema..."
glib-compile-schemas "${PROJECT_DIR}/schemas"

echo "Installing extension to ${DEST_DIR}..."
rm -rf "${DEST_DIR}"
mkdir -p "${DEST_DIR}/lib" "${DEST_DIR}/icons" "${DEST_DIR}/schemas"

cp "${PROJECT_DIR}/metadata.json" "${DEST_DIR}/"
cp "${PROJECT_DIR}/extension.js" "${DEST_DIR}/"
cp "${PROJECT_DIR}/prefs.js" "${DEST_DIR}/"
cp "${PROJECT_DIR}/stylesheet.css" "${DEST_DIR}/"
cp "${PROJECT_DIR}/lib/"*.js "${DEST_DIR}/lib/"
cp "${PROJECT_DIR}/lib/"*.py "${DEST_DIR}/lib/"
chmod +x "${DEST_DIR}/lib/"*.py
cp "${PROJECT_DIR}/icons/"*.svg "${DEST_DIR}/icons/"
cp "${PROJECT_DIR}/schemas/"*.xml "${DEST_DIR}/schemas/"
cp "${PROJECT_DIR}/schemas/gschemas.compiled" "${DEST_DIR}/schemas/"

echo "Installed successfully!"
echo ""
echo "Next steps:"
echo "  1. Enable the extension:"
echo "       gnome-extensions enable ${UUID}"
echo "  2. If GNOME Shell hasn't picked up the new extension yet:"
echo "       - On Wayland: log out and log back in."
echo "       - On X11: press Alt+F2, type 'r', and press Enter."
echo "  3. Open preferences anytime with:"
echo "       gnome-extensions prefs ${UUID}"
