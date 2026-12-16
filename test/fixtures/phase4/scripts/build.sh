# Builds the given target; no shebang, so the dialect comes from the extension.
set -euo pipefail
target="$1"
mode="${2:-release}"

build() {
  local out="dist/$1"
  mkdir -p "$out"
  echo "built $1 ($mode)" > "$out/BUILD"
}

build "$target"
./scripts/release "$target"
echo "target=$target" >> "$GITHUB_OUTPUT"
