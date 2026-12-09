#!/usr/bin/env bash
# Construye y sube api y worker a ECR, y fija sus digests para runtime.
set -euo pipefail
cd "$(dirname "$0")/../.."
for tool in aws docker git python3; do command -v "$tool" >/dev/null; done
bash scripts/aws/assert-temporary-credentials.sh
if [[ -n "$(git status --porcelain)" ]]; then
  echo 'Publica desde un checkout limpio y con los cambios comprometidos para identificar la versión.' >&2
  exit 1
fi
# En CI el rol de imágenes no lee estado: recibe los repositorios por entorno.
repos="${IMAGE_REPOSITORIES:-$(.tools/bin/terraform -chdir=infra/aws/foundation output -json image_repositories)}"
release=$(git rev-parse HEAD)
registry=$(python3 -c 'import json,sys; print(json.loads(sys.argv[1])["api"].split("/")[0])' "$repos")
if [[ ! "$registry" =~ ^[0-9]{12}\.dkr\.ecr\.([a-z0-9-]+)\.amazonaws\.com$ ]]; then
  echo 'Registro ECR inválido.' >&2
  exit 1
fi
region="${BASH_REMATCH[1]}"
aws ecr get-login-password --region "$region" | docker login --username AWS --password-stdin "$registry"
mkdir -p .tools/releases
digests=()
for service in api worker; do
  repository=$(python3 -c 'import json,sys; print(json.loads(sys.argv[1])[sys.argv[2]])' "$repos" "$service")
  tag="${repository}:${release}"
  docker build --platform linux/amd64 --file "apps/${service}/Dockerfile" --tag "$tag" .
  docker push "$tag"
  digest=$(aws ecr describe-images --region "$region" --repository-name "${repository#*/}" \
    --image-ids imageTag="$release" --query 'imageDetails[0].imageDigest' --output text)
  if [[ ! "$digest" =~ ^sha256:[a-f0-9]{64}$ ]]; then
    echo "No se pudo resolver el digest de ${service}." >&2
    exit 1
  fi
  digests+=("${repository}@${digest}")
done
python3 - "$release" "${digests[@]}" <<'PY'
import hashlib, json, pathlib, sys
release, api, worker = sys.argv[1:]
payload = json.dumps({'images': {'api': api, 'worker': worker}}, indent=2) + '\n'
manifest = hashlib.sha256(payload.encode()).hexdigest()[:12]
archive = pathlib.Path(f'.tools/releases/{release}-{manifest}.tfvars.json')
archive.write_text(payload)
target = pathlib.Path('infra/aws/runtime/release.auto.tfvars.json')
temporary = target.with_suffix('.tmp')
temporary.write_text(payload)
temporary.replace(target)
print(f'Release {release}: imágenes publicadas; manifiesto {archive}; falta plan/apply de runtime.')
PY
