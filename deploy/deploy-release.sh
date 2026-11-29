#!/usr/bin/env bash
set -Eeuo pipefail
umask 022

export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

[[ $EUID -eq 0 ]] || {
  echo "Este comando debe ejecutarse como root." >&2
  exit 1
}

release_id=${1:?Falta el identificador de release}
expected_sha=${2:?Falta el SHA-256 del artefacto}

[[ "$release_id" =~ ^[a-f0-9]{40}-(local|[0-9]+)-[0-9]+$ ]]
[[ "$expected_sha" =~ ^[a-f0-9]{64}$ ]]

base=/opt/criterika
target="$base/releases/$release_id"
artifact="criterika-${release_id}.tar.gz"
bucket=s3://criterika-deploy-340514595798-mx-central-1/releases

exec 8>/run/lock/criterika-prepare.lock
flock -n 8 || {
  echo "Ya hay un despliegue en curso." >&2
  exit 1
}

if [[ -e "$target" || -L "$target" ]]; then
  echo "La carpeta de esta release ya existe. Detener y revisar." >&2
  exit 1
fi

download=$(mktemp -d /tmp/criterika-download.XXXXXX)
stage="$base/releases/.staging-${release_id}-$$"

cleanup() {
  rm -rf -- "$download"
  if [[ -d "$stage" ]]; then
    rm -rf -- "$stage"
  fi
}
trap cleanup EXIT

aws s3 cp "$bucket/$artifact" "$download/$artifact" \
  --region mx-central-1 --only-show-errors

aws s3 cp "$bucket/$artifact.sha256" "$download/$artifact.sha256" \
  --region mx-central-1 --only-show-errors

if [[ "$(cat "$download/$artifact.sha256")" != "$expected_sha  $artifact" ]]; then
  echo "El manifiesto SHA-256 no coincide con el esperado." >&2
  exit 1
fi

(
  cd "$download"
  printf '%s  %s\n' "$expected_sha" "$artifact" | sha256sum --check -
)

python3 - "$download/$artifact" <<'PY'
import sys
import tarfile
from pathlib import PurePosixPath

allowed = {
    "package.json", "package-lock.json", "REVISION", "RELEASE_ID",
    "deploy/Caddyfile",
    "deploy/activate-release.sh", "deploy/deploy-release.sh",
    "deploy/systemd/criterika-api.service",
    "deploy/systemd/criterika-registration-worker.service",
    "deploy/systemd/criterika-purge-worker.service",
    "deploy/prune-releases.py",
    "deploy/privacy/iam-policy.py", "deploy/privacy/run-operation.sh",
    "deploy/systemd/criterika-backup-retention.service",
    "deploy/systemd/criterika-backup-retention.timer",
}
with tarfile.open(sys.argv[1], "r:gz") as archive:
    for member in archive.getmembers():
        path = PurePosixPath(member.name)
        name = str(path)
        if path.is_absolute() or ".." in path.parts:
            raise SystemExit("Ruta de archivo inválida")
        if member.isdir():
            if name not in {".", "dist", "deploy", "deploy/systemd", "deploy/privacy"} and not name.startswith("dist/"):
                raise SystemExit("Directorio inesperado")
        elif member.isfile():
            if name not in allowed and not name.startswith("dist/"):
                raise SystemExit("Archivo inesperado")
        else:
            raise SystemExit("El artefacto contiene enlaces o entradas especiales")
PY

install -d -o criterika -g criterika -m 755 "$stage"
chmod 755 "$download"
chmod 644 "$download/$artifact"

runuser -u criterika -- tar \
  --no-same-owner --no-same-permissions \
  -xzf "$download/$artifact" -C "$stage"

[[ "$(cat "$stage/RELEASE_ID")" == "$release_id" ]]
[[ "$(cat "$stage/REVISION")" == "${release_id:0:40}" ]]

install -d -o criterika -g criterika -m 700 /var/cache/criterika-npm

(
  cd "$stage"
  runuser -u criterika -- env PATH=/usr/local/bin:/usr/bin:/bin \
    /usr/local/bin/npm ci --omit=dev \
    --cache /var/cache/criterika-npm
)

chown -R root:root "$stage"
chmod -R a+rX,go-w "$stage"

mv -T --no-clobber "$stage" "$target"
if [[ -e "$stage" ]]; then
  echo "No se pudo reservar el directorio final de release." >&2
  exit 1
fi

bash "$target/deploy/activate-release.sh" "$release_id" --verify-gameplay
python3 "$target/deploy/prune-releases.py" --apply
