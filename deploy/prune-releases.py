#!/usr/bin/env python3
import argparse
import fcntl
import json
import re
import shutil
import sys
from pathlib import Path

RELEASE_ID = re.compile(r"[a-f0-9]{40}-(?:local|[0-9]+)-[0-9]+")


def prune_releases(base, keep, apply, lock_path):
    if keep < 2:
        raise ValueError("Se deben conservar al menos dos releases")
    base = Path(base).resolve(strict=True)
    releases = base / "releases"
    if releases.is_symlink() or not releases.is_dir():
        raise ValueError("El directorio de releases no es válido")

    with Path(lock_path).open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise ValueError("Hay otra activación o limpieza en curso") from None

        protected = set()
        for name in ("current", "previous"):
            link = base / name
            if name == "previous" and not link.is_symlink() and not link.exists():
                continue
            if not link.is_symlink():
                raise ValueError(f"{name} debe ser un enlace simbólico")
            target = link.resolve(strict=True)
            if (
                target.parent != releases
                or not target.is_dir()
                or not RELEASE_ID.fullmatch(target.name)
            ):
                raise ValueError(f"Destino inválido de {name}")
            protected.add(target)

        candidates = sorted(
            (
                path
                for path in releases.iterdir()
                if not path.is_symlink()
                and path.is_dir()
                and RELEASE_ID.fullmatch(path.name)
            ),
            key=lambda path: (path.stat().st_mtime_ns, path.name),
            reverse=True,
        )
        others = [path for path in candidates if path not in protected]
        retained = protected | set(others[: keep - len(protected)])
        records = [
            {
                "release": path.name,
                "accion": (
                    "PROTEGIDA" if path in protected
                    else "CONSERVAR" if path in retained
                    else "ELIMINAR"
                ),
            }
            for path in candidates
        ]
        if apply:
            for path in candidates:
                if path not in retained:
                    shutil.rmtree(path)

        return {
            "modo": "aplicar" if apply else "simulacion",
            "maximo": keep,
            "releases": records,
        }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--keep", type=int, default=5)
    parser.add_argument("--apply", action="store_true")
    args = parser.parse_args()
    try:
        result = prune_releases(
            Path("/opt/criterika"),
            args.keep,
            args.apply,
            Path("/run/lock/criterika-deploy.lock"),
        )
    except (OSError, ValueError) as error:
        print(f"No se pudo completar la retención: {error}", file=sys.stderr)
        return 1
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
