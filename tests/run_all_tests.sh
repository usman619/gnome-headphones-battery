#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "${PROJECT_DIR}"

echo "=== 1. Python syntax check (py_compile) ==="
python3 -m py_compile lib/galaxyBudsHelper.py lib/hfpBatteryHelper.py

echo "=== 2. Python Galaxy Buds helper unit, protocol & regression tests ==="
python3 -m unittest tests/test_galaxy_buds_helper.py tests/test_challenger_regressions.py

echo "=== 3. ESM syntax check for GNOME Shell-importing JS files ==="
for file in extension.js lib/panelIndicator.js prefs.js; do
    echo "  Checking ${file}..."
    gjs -c "
        const Gio = imports.gi.Gio;
        const GLib = imports.gi.GLib;
        const [ok, bytes] = GLib.file_get_contents('${file}');
        if (!ok)
            throw new Error('Failed to read ${file}');
        const src = new TextDecoder().decode(bytes);
        Reflect.parse(src, {target: 'module'});
    "
done

echo "=== 4. GJS ESM import checks for non-Shell JS modules ==="
for mod in lib/deviceUtils.js lib/audioUtils.js lib/audioController.js lib/deviceMonitor.js; do
    echo "  Importing ${mod}..."
    gjs -m "${mod}"
done

echo "=== 5. AudioController & AudioUtils tests ==="
gjs -m tests/test_audio_controller.js

echo "=== 6. Challenger JS regression tests ==="
gjs -m tests/test_challenger_regressions.js

echo "=== 7. UI acceptance tests ==="
gjs -m tests/test_acceptance_ui.js

echo "=== 8. AudioDeviceMonitor unit + Buds control + live D-Bus tests ==="
gjs -m tests/verify_monitor.js

echo "=== 9. GSettings schema validation ==="
glib-compile-schemas --strict schemas/

echo ""
echo "[ALL TESTS PASSED]"
