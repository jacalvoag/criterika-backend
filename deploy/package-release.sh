#!/usr/bin/env bash
set -euo pipefail

cd "$(git rev-parse --show-toplevel)"

if [[ -n "$(git status --porcelain)" ]]; then
  echo "Hay cambios sin guardar en Git. Confírmalos antes de empaquetar." >&2
  exit 1
fi

commit_sha=$(git rev-parse HEAD)
release_id="${commit_sha}-${GITHUB_RUN_ID:-local}-${GITHUB_RUN_ATTEMPT:-1}"

if [[ ! "$release_id" =~ ^[a-f0-9]{40}-(local|[0-9]+)-[0-9]+$ ]]; then
  echo "Identificador de release inválido." >&2
  exit 1
fi

npm run build

for entry in \
  main.js \
  run-registration-worker.js \
  run-purge-worker.js \
  run-privacy.js \
  run-backups.js \
  check-database.js \
  check-registration.js \
  check-legal-package.js
do
  test -f "dist/$entry" || {
    echo "Falta dist/$entry" >&2
    exit 1
  }
done

stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT

cp -R dist "$stage/dist"
cp package.json package-lock.json "$stage/"
mkdir -p "$stage/deploy/systemd" "$stage/deploy/privacy"
cp deploy/Caddyfile "$stage/deploy/"
cp deploy/activate-release.sh "$stage/deploy/"
cp deploy/deploy-release.sh "$stage/deploy/"
cp deploy/prune-releases.py "$stage/deploy/"
cp deploy/privacy/iam-policy.py deploy/privacy/run-operation.sh "$stage/deploy/privacy/"
cp deploy/systemd/criterika-backup-retention.service deploy/systemd/criterika-backup-retention.timer "$stage/deploy/systemd/"

for service in criterika-api criterika-registration-worker criterika-purge-worker
do
  cp "deploy/systemd/$service.service" "$stage/deploy/systemd/"
done

printf '%s\n' "$commit_sha" > "$stage/REVISION"
printf '%s\n' "$release_id" > "$stage/RELEASE_ID"

mkdir -p artifacts
artifact="criterika-${release_id}.tar.gz"
tar -czf "artifacts/$artifact" -C "$stage" .

(
  cd artifacts
  sha256sum "$artifact" > "$artifact.sha256"
  sha256sum --check "$artifact.sha256"
)

printf 'Artefacto: artifacts/%s\n' "$artifact"
