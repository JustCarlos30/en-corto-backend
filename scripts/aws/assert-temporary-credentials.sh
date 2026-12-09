#!/usr/bin/env bash
# Rechaza credenciales de AWS de larga duración: solo se opera con sesiones
# temporales (SSO, rol asumido con MFA u OIDC en GitHub Actions), que siempre
# traen token de sesión.
set -euo pipefail
command -v aws >/dev/null || { echo 'Falta AWS CLI v2.' >&2; exit 1; }
credentials=$(aws configure export-credentials --format env-no-export 2>/dev/null) || {
  echo 'No hay credenciales de AWS. Usa: aws sso login --profile <perfil>' >&2
  exit 1
}
if ! grep -q '^AWS_SESSION_TOKEN=.' <<<"$credentials"; then
  echo 'Credenciales permanentes detectadas (access key sin token de sesión). Usa SSO o un rol con MFA.' >&2
  exit 1
fi
identity=$(aws sts get-caller-identity --query Arn --output text)
echo "AWS: ${identity}"
