#!/usr/bin/env bash
set -Eeuo pipefail

export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

[[ $EUID -eq 0 ]] || {
  echo "Este comando debe ejecutarse como root." >&2
  exit 1
}

release_id=${1:?Falta el identificador de release}
verify_gameplay=false
case ${2:-} in
  '') ;;
  --verify-gameplay) verify_gameplay=true ;;
  *) echo "Opción de activación inválida." >&2; exit 1 ;;
esac
[[ "$release_id" =~ ^[a-f0-9]{40}-(local|[0-9]+)-[0-9]+$ ]] || {
  echo "Identificador de release inválido." >&2
  exit 1
}

base=/opt/criterika
target="$base/releases/$release_id"
services=(
  criterika-api.service
  criterika-registration-worker.service
  criterika-purge-worker.service
)

exec 9>/run/lock/criterika-deploy.lock
flock -n 9 || {
  echo "Ya hay una activación en curso." >&2
  exit 1
}

[[ -d "$target" && ! -L "$target" ]]
[[ "$(cat "$target/RELEASE_ID")" == "$release_id" ]]
[[ "$(cat "$target/REVISION")" == "${release_id:0:40}" ]]
[[ -d "$target/node_modules" ]]
[[ -L "$base/current" ]]
[[ ! -e "$base/previous" || -L "$base/previous" ]]

old=$(readlink -f "$base/current")
old_previous=$(readlink -e "$base/previous" || true)
[[ "$old" == "$base/releases/"* && -d "$old" ]]

if [[ "$target" == "$old" ]]; then
  echo "La release indicada ya está activa." >&2
  exit 1
fi

for entry in main.js run-registration-worker.js run-purge-worker.js; do
  test -f "$target/dist/$entry"
done

for service in "${services[@]}"; do
  test -f "$target/deploy/systemd/$service"
  test -f "/etc/systemd/system/$service"
  systemd-analyze verify "$target/deploy/systemd/$service"
done

caddy validate --config "$target/deploy/Caddyfile" --adapter caddyfile

systemd-run \
  --unit="criterika-preflight-db-$$" \
  --collect --wait --pipe \
  --property=User=criterika \
  --property=Group=criterika \
  --property=EnvironmentFile=/etc/criterika/api.env \
  --property="WorkingDirectory=$target" \
  /usr/local/bin/node "$target/dist/check-database.js"

backup=$(mktemp -d /run/criterika-activation.XXXXXX)

trap 'rm -rf "$backup"; rm -f "$base/.current.$$" "$base/.previous.$$"' EXIT

for service in "${services[@]}"; do
  cp -p "/etc/systemd/system/$service" "$backup/$service"
done
cp -p /etc/caddy/Caddyfile "$backup/Caddyfile"

set_link() {
  local name=$1 destination=$2
  ln -s "$destination" "$base/.$name.$$"
  mv -Tf "$base/.$name.$$" "$base/$name"
}

valid_health_body() {
  /usr/local/bin/node -e '
    const fs = require("node:fs");
    const body = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    process.exit(body.estado === "OK" ? 0 : 1);
  ' "$backup/health.json"
}

healthy() {
  local require_gameplay=${1:-false}
  local service
  for service in caddy.service "${services[@]}"; do
    systemctl is-active --quiet "$service" || return 1
  done

  curl --silent --show-error --fail --max-time 5 \
    http://127.0.0.1:3000/api/v1/health \
    -o "$backup/health.json" || return 1
  valid_health_body || return 1

  curl --silent --show-error --fail --max-time 5 \
    --resolve criterika.duckdns.org:443:127.0.0.1 \
    https://criterika.duckdns.org/api/v1/health \
    -o "$backup/health.json" || return 1
  valid_health_body || return 1

  if [[ "$require_gameplay" == true ]]; then
    local status
    status=$(curl --silent --show-error --max-time 5 \
      --resolve criterika.duckdns.org:443:127.0.0.1 \
      https://criterika.duckdns.org/api/v1/me/attempts/current \
      -o "$backup/current-attempt.json" -w '%{http_code}') || return 1
    [[ "$status" == 401 ]] || return 1
    /usr/local/bin/node -e '
      const body = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
      process.exit(body.code === "AUTHENTICATION_REQUIRED" ? 0 : 1);
    ' "$backup/current-attempt.json" || return 1
  fi
}

wait_healthy() {
  local _
  for _ in {1..30}; do
    if healthy "$@"; then
      return 0
    fi
    sleep 2
  done
  return 1
}

rollback() {
  local result=$1
  trap - ERR INT TERM
  set +e

  echo "Falló la activación. Restaurando la release anterior." >&2

  systemctl stop "${services[@]}"
  rm -f "$base/.current.$$" "$base/.previous.$$"
  set_link current "$old"

  if [[ -n "$old_previous" ]]; then
    set_link previous "$old_previous"
  else
    rm -f "$base/previous"
  fi

  for service in "${services[@]}"; do
    cp -p "$backup/$service" "/etc/systemd/system/$service"
  done
  cp -p "$backup/Caddyfile" /etc/caddy/Caddyfile

  systemctl daemon-reload
  systemctl restart "${services[@]}"
  systemctl reload caddy

  if wait_healthy; then
    echo "Rollback comprobado: servicios y HTTPS funcionan." >&2
  else
    echo "ERROR: el rollback requiere revisión manual." >&2
  fi

  exit "$result"
}

trap 'rollback $?' ERR
trap 'rollback 130' INT
trap 'rollback 143' TERM

systemctl stop "${services[@]}"

for service in "${services[@]}"; do
  install -o root -g root -m 644 \
    "$target/deploy/systemd/$service" "/etc/systemd/system/$service"
done
install -o root -g root -m 644 \
  "$target/deploy/Caddyfile" /etc/caddy/Caddyfile

set_link current "$target"
systemctl daemon-reload
systemctl restart "${services[@]}"
systemctl reload caddy

wait_healthy "$verify_gameplay"
set_link previous "$old"

trap - ERR INT TERM
echo "Release activada y comprobada: $release_id"
