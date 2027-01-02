#!/usr/bin/env bash
# Build a Debian package for SOrche with the freshly built web UI.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REPO_ROOT="$ROOT_DIR"
cd "$ROOT_DIR"

if ! command -v dpkg-deb >/dev/null 2>&1; then
  echo "build-deb: dpkg-deb is not installed (install the dpkg-dev/dpkg tools)." >&2
  exit 1
fi

if ! command -v bun >/dev/null 2>&1; then
  if [ -x "$HOME/.bun/bin/bun" ]; then
    PATH="$HOME/.bun/bin:$PATH"
    export PATH
  else
    echo "build-deb: bun is not installed. Install Bun from https://bun.sh" >&2
    exit 1
  fi
fi

if ! command -v cargo >/dev/null 2>&1; then
  if [ -x "$HOME/.cargo/bin/cargo" ]; then
    PATH="$HOME/.cargo/bin:$PATH"
    export PATH
  else
    echo "build-deb: cargo is not installed. Install Rust from https://rustup.rs" >&2
    exit 1
  fi
fi

VERSION="$(bun -e 'const pkg = JSON.parse(require("node:fs").readFileSync("package.json", "utf8")); process.stdout.write(typeof pkg.version === "string" ? pkg.version : "");' 2>/dev/null || true)"
VERSION="${VERSION#v}"
VERSION="${VERSION:-0.19.0}"

ARCH=""
if command -v dpkg >/dev/null 2>&1; then
  ARCH="$(dpkg --print-architecture 2>/dev/null || true)"
fi
ARCH="${ARCH:-amd64}"

STAGE_DIR="$(mktemp -d /tmp/sorche-deb-stage.XXXXXX)"
chmod 0755 "$STAGE_DIR"
cleanup() {
  if [ -n "${STAGE_DIR:-}" ] && [ -d "$STAGE_DIR" ]; then
    rm -rf "$STAGE_DIR"
  fi
}
trap cleanup EXIT

rm -f "$ROOT_DIR"/dist/sorche_*.deb

echo "build-deb: building web UI (version ${VERSION}, arch ${ARCH})"
bun --cwd apps/web run build

if [ ! -f "$ROOT_DIR/apps/web/dist/index.html" ]; then
  echo "build-deb: web UI build missing apps/web/dist/index.html" >&2
  exit 1
fi

echo "build-deb: building native desktop app (custom-protocol)"
cargo build --release --features custom-protocol --manifest-path "$REPO_ROOT/apps/desktop/src-tauri/Cargo.toml"

DESKTOP_BIN="$ROOT_DIR/apps/desktop/src-tauri/target/release/sorche-desktop"
if [ ! -x "$DESKTOP_BIN" ]; then
  echo "build-deb: desktop binary missing after cargo build: $DESKTOP_BIN" >&2
  exit 1
fi
if ! grep -a -q 'tauri://localhost' "$DESKTOP_BIN"; then
  echo "build-deb: desktop binary was not built with embedded Tauri custom-protocol assets (missing tauri://localhost)" >&2
  exit 1
fi
JS_ASSET="$(find "$ROOT_DIR/apps/web/dist/assets" -maxdepth 1 -type f -name 'index-*.js' -print -quit 2>/dev/null || true)"
if [ -z "$JS_ASSET" ]; then
  echo "build-deb: built web UI is missing assets/index-*.js" >&2
  exit 1
fi
if ! grep -a -q "$(basename "$JS_ASSET")" "$DESKTOP_BIN"; then
  echo "build-deb: desktop binary is missing embedded frontend asset $(basename "$JS_ASSET")" >&2
  exit 1
fi

mkdir -p \
  "$STAGE_DIR/DEBIAN" \
  "$STAGE_DIR/opt/sorche" \
  "$STAGE_DIR/usr/bin" \
  "$STAGE_DIR/usr/share/applications" \
  "$STAGE_DIR/usr/share/doc/sorche" \
  "$STAGE_DIR/usr/share/icons/hicolor/scalable/apps" \
  "$STAGE_DIR/usr/share/icons/hicolor/128x128/apps" \
  "$STAGE_DIR/usr/share/icons/hicolor/256x256/apps"

cat > "$STAGE_DIR/DEBIAN/control" <<EOF
Package: sorche
Version: ${VERSION}
Section: devel
Priority: optional
Architecture: ${ARCH}
Maintainer: SOrche Maintainers <sorche@localhost>
Depends: bubblewrap, git, libwebkit2gtk-4.1-0, libgtk-3-0
Recommends: ca-certificates
Description: SOrche local AI orchestration control plane
 Single-port control plane with web UI, telemetry ledger, sandboxed lanes, and native desktop studio.
EOF
chmod 0644 "$STAGE_DIR/DEBIAN/control"

cat > "$STAGE_DIR/DEBIAN/postinst" <<'EOF'
#!/bin/sh
set -e
update-desktop-database -q /usr/share/applications || true
gtk-update-icon-cache -q -t -f /usr/share/icons/hicolor || true
exit 0
EOF
chmod 0755 "$STAGE_DIR/DEBIAN/postinst"

# Stage server sources + built web assets (never ship tests, git metadata, DBs, or env files).
tar -C "$ROOT_DIR" \
  --exclude='.git' \
  --exclude='tests' \
  --exclude='sorche.db*' \
  --exclude='.env*' \
  -cf - apps/server apps/web/dist | tar -C "$STAGE_DIR/opt/sorche" -xf -
cp -a "$ROOT_DIR/package.json" "$STAGE_DIR/opt/sorche/package.json"
cp -a "$ROOT_DIR/tsconfig.json" "$STAGE_DIR/opt/sorche/tsconfig.json"

# Stage the production dependency closure from the installed node_modules.
ROOT_DIR="$ROOT_DIR" STAGE_DIR="$STAGE_DIR" bun -e '
import { cpSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

const root = process.env.ROOT_DIR;
const stage = process.env.STAGE_DIR;
const seen = new Set();

function excluded(filePath) {
  const base = filePath.split(/[\\/]/).pop() ?? "";
  return (
    base === "tests" ||
    base === ".git" ||
    base.startsWith("sorche.db") ||
    base.startsWith(".env")
  );
}

function copyPackage(name) {
  if (seen.has(name)) return;
  seen.add(name);
  const src = join(root, "node_modules", name);
  if (!existsSync(src)) return;
  const dest = join(stage, "opt", "sorche", "node_modules", name);
  mkdirSync(dirname(dest), { recursive: true });
  cpSync(src, dest, {
    recursive: true,
    verbatimSymlinks: true,
    filter: (filePath) => !excluded(filePath),
  });
  let pkg;
  try {
    pkg = JSON.parse(readFileSync(join(src, "package.json"), "utf8"));
  } catch {
    return;
  }
  for (const field of ["dependencies", "optionalDependencies", "peerDependencies"]) {
    for (const dep of Object.keys(pkg[field] ?? {})) copyPackage(dep);
  }
}

const rootPkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
for (const dep of Object.keys(rootPkg.dependencies ?? {})) copyPackage(dep);
'

cat > "$STAGE_DIR/usr/bin/sorche" <<'EOF'
#!/bin/sh
set -eu

BUN_BIN="$(command -v bun 2>/dev/null || true)"
if [ -z "$BUN_BIN" ] && [ -x "$HOME/.bun/bin/bun" ]; then
  BUN_BIN="$HOME/.bun/bin/bun"
fi
if [ -z "$BUN_BIN" ]; then
  echo "sorche: bun is not installed. Install Bun from https://bun.sh and ensure it is on PATH or at \$HOME/.bun/bin/bun." >&2
  exit 127
fi

export SORCHE_WEB_DIST="/opt/sorche/apps/web/dist"
exec "$BUN_BIN" run /opt/sorche/apps/server/src/index.ts "$@"
EOF
chmod 0755 "$STAGE_DIR/usr/bin/sorche"

cp -a "$DESKTOP_BIN" "$STAGE_DIR/usr/bin/sorche-desktop"
chmod 0755 "$STAGE_DIR/usr/bin/sorche-desktop"

cat > "$STAGE_DIR/usr/share/applications/sorche.desktop" <<'EOF'
[Desktop Entry]
Version=1.0
Type=Application
Name=SOrche
GenericName=AI Orchestration Studio
Comment=Local AI orchestration control plane and visual scope studio
Exec=/usr/bin/sorche-desktop %f
Icon=sorche
Terminal=false
Categories=Development;IDE;
StartupWMClass=sorche-desktop
EOF
chmod 0644 "$STAGE_DIR/usr/share/applications/sorche.desktop"

cp -a "$ROOT_DIR/apps/desktop/src-tauri/icons/sorche.svg" \
  "$STAGE_DIR/usr/share/icons/hicolor/scalable/apps/sorche.svg"
cp -a "$ROOT_DIR/apps/desktop/src-tauri/icons/128x128.png" \
  "$STAGE_DIR/usr/share/icons/hicolor/128x128/apps/sorche.png"
cp -a "$ROOT_DIR/apps/desktop/src-tauri/icons/256x256.png" \
  "$STAGE_DIR/usr/share/icons/hicolor/256x256/apps/sorche.png"
chmod 0644 \
  "$STAGE_DIR/usr/share/icons/hicolor/scalable/apps/sorche.svg" \
  "$STAGE_DIR/usr/share/icons/hicolor/128x128/apps/sorche.png" \
  "$STAGE_DIR/usr/share/icons/hicolor/256x256/apps/sorche.png"

cat > "$STAGE_DIR/usr/share/doc/sorche/sorche.service.example" <<'EOF'
# Example systemd --user unit for SOrche (not enabled automatically).
# Usage:
#   mkdir -p ~/.config/systemd/user
#   cp /usr/share/doc/sorche/sorche.service.example ~/.config/systemd/user/sorche.service
#   # Edit the --project path below, then:
#   systemctl --user daemon-reload
#   systemctl --user enable --now sorche.service

[Unit]
Description=SOrche local control plane
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
# Project directory containing .sorche/flow.json (or workspace/flows/flow.json).
ExecStart=/usr/bin/sorche --project %h/Projects/my-project
Environment=SORCHE_HOST=127.0.0.1
Environment=SORCHE_PORT=4310
Restart=on-failure
RestartSec=2

[Install]
WantedBy=default.target
EOF
chmod 0644 "$STAGE_DIR/usr/share/doc/sorche/sorche.service.example"

chmod -R go-w "$STAGE_DIR/opt/sorche" "$STAGE_DIR/usr"
chmod 0755 "$STAGE_DIR/usr/bin/sorche" "$STAGE_DIR/usr/bin/sorche-desktop"
chmod 0644 \
  "$STAGE_DIR/usr/share/applications/sorche.desktop" \
  "$STAGE_DIR/usr/share/icons/hicolor/scalable/apps/sorche.svg" \
  "$STAGE_DIR/usr/share/icons/hicolor/128x128/apps/sorche.png" \
  "$STAGE_DIR/usr/share/icons/hicolor/256x256/apps/sorche.png"

mkdir -p "$ROOT_DIR/dist"
DEB_PATH="$ROOT_DIR/dist/sorche_${VERSION}_${ARCH}.deb"
rm -f "$DEB_PATH"
dpkg-deb --build --root-owner-group "$STAGE_DIR" "$DEB_PATH"

# Post-build guard: reject stray top-level entries and required runtime files.
CONTENTS="$(dpkg-deb --contents "$DEB_PATH")"
CONTENT_PATHS="$(printf '%s\n' "$CONTENTS" | awk '{print $6}')"
while IFS= read -r entry; do
  [ -n "$entry" ] || continue
  case "$entry" in
    "./"|"./opt"|"./usr") ;;
    ./opt/*|./usr/*) ;;
    *)
      echo "build-deb: unexpected top-level entry in package: $entry" >&2
      exit 1
      ;;
  esac
done <<< "$CONTENT_PATHS"

require_entry() {
  if ! grep -Fxq "$1" <<< "$CONTENT_PATHS"; then
    echo "build-deb: required package entry missing: $1" >&2
    exit 1
  fi
}

require_entry "./opt/sorche/node_modules/hono/"
require_entry "./opt/sorche/apps/web/dist/index.html"
require_entry "./usr/bin/sorche"
require_entry "./usr/bin/sorche-desktop"
require_entry "./usr/share/applications/sorche.desktop"
require_entry "./usr/share/icons/hicolor/scalable/apps/sorche.svg"
if ! grep -Eq '^\./opt/sorche/node_modules/.*web-tree-sitter[^/]*\.wasm$' <<< "$CONTENT_PATHS"; then
  echo "build-deb: required web-tree-sitter wasm asset missing under /opt/sorche/node_modules" >&2
  exit 1
fi

echo "build-deb: wrote ${DEB_PATH}"
