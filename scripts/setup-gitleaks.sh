#!/usr/bin/env bash
# Instala la misma versión de gitleaks que el CI (cybops.yml), verificada por SHA-256.
set -euo pipefail
cd "$(dirname "$0")/.."
version=8.30.1
sha=551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb
if [[ "$(uname -s)" != Linux || "$(uname -m)" != x86_64 ]]; then
  echo 'Este instalador verificado requiere Linux x86_64; en otro sistema instala gitleaks 8.30.1 en .tools/bin.' >&2
  exit 1
fi
mkdir -p .tools/bin .tools/downloads
archive=".tools/downloads/gitleaks_${version}_linux_x64.tar.gz"
curl --fail --location --silent --show-error --max-time 120 \
  "https://github.com/gitleaks/gitleaks/releases/download/v${version}/gitleaks_${version}_linux_x64.tar.gz" \
  -o "$archive"
echo "${sha}  ${archive}" | sha256sum --check --quiet
tar -xzf "$archive" -C .tools/bin gitleaks
chmod 755 .tools/bin/gitleaks
.tools/bin/gitleaks version
