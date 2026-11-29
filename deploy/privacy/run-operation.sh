#!/usr/bin/env bash
set -euo pipefail
# systemd reads the root-only environment file. The interactive child runs without root.
operation_root=/opt/criterika/current
if [[ "${1:-}" == --release ]]; then
  release_id=${2:?Falta el identificador de release}
  [[ "$release_id" =~ ^[a-f0-9]{40}-(local|[0-9]+)-[0-9]+$ ]] || { echo 'Release inválida' >&2; exit 2; }
  operation_root="/opt/criterika/releases/$release_id"
  shift 2
fi
case "${1:-}" in
  privacy) entry=run-privacy.js ;;
  backups) entry=run-backups.js ;;
  purge) entry=run-purge-worker.js ;;
  *) echo 'Uso: run-operation.sh privacy|backups|purge [argumentos]' >&2; exit 2 ;;
esac
shift
exec sudo systemd-run --quiet --pty --wait --collect --service-type=exec \
  --property=User=criterika-maintenance \
  --property=Group=criterika-maintenance \
  --property=EnvironmentFile=/etc/criterika/maintenance.env \
  "--property=WorkingDirectory=$operation_root" \
  --property=UMask=0077 \
  /usr/local/bin/node "$operation_root/dist/$entry" "$@"
