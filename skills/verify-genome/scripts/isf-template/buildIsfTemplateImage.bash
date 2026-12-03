#!/usr/bin/env bash
# Dumps the ISF template database (if the current directory holds no dump, or with --refresh), filters its
# restore list with restore-filter.json, and bakes it into a local image. Writes only to the current directory
# and the local Docker image store. Source credentials are read the way libpq reads them; none reach the image.
set -euo pipefail

PG_IMAGE=postgres:18.4
IMAGE_REPO=isf-template

usage() {
  echo "usage: $0 [--refresh] <source host> <source port> <source db> <login role> <gus user> <project>" >&2
  echo "Run it from a work directory outside the repository; the dump goes in ./dump." >&2
  exit 2
}

refresh=false
if [[ ${1:-} == --refresh ]]; then refresh=true; shift; fi
[[ $# -eq 6 ]] || usage
source_host=$1 source_port=$2 source_db=$3 login_role=$4 gus_user=$5 project=$6

if [[ $login_role == gus_r || $login_role == gus_w ]]; then
  echo "login role must be a role of its own, not $login_role (it is created IN ROLE gus_r, gus_w)" >&2
  exit 1
fi
[[ $login_role =~ ^[a-z_][a-z0-9_]*$ ]] || { echo "login role must be a plain lower-case identifier: $login_role" >&2; exit 1; }
[[ -n $gus_user ]] || { echo "gus user must not be empty (gus.config userName; a login in core.userinfo)" >&2; exit 1; }
[[ -n $project ]] || { echo "project must not be empty (gus.config project; a name in core.projectinfo)" >&2; exit 1; }

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)
work=$(pwd -P)
repo_top=$(git -C "$here" rev-parse --show-toplevel 2>/dev/null || true)
if [[ -n $repo_top ]]; then repo_top=$(cd "$repo_top" && pwd -P); fi
for guarded in "$here" "$repo_top"; do
  if [[ -n $guarded && ( $work == "$guarded" || $work == "$guarded"/* ) ]]; then
    echo "run this from a work directory outside the repository, not $work: the dump is hundreds of MB" >&2
    exit 1
  fi
done
dump_dir=$work/dump
config=$here/restore-filter.json
filter=$here/filterRestoreList.js

node "$filter" build-args "$config" > "$work/build-args.env"
roles=$(sed -n 's/^ROLES=//p' "$work/build-args.env")
non_empty=$(sed -n 's/^NON_EMPTY=//p' "$work/build-args.env")
for role in $roles; do
  if [[ $role == "$login_role" ]]; then
    echo "login role $login_role is one of the roles the image creates from restore-filter.json ($roles); pick another" >&2
    exit 1
  fi
done

if [[ $refresh == false && -f $dump_dir/toc.dat && ! -f $dump_dir/DUMPED_AT ]]; then
  echo "$dump_dir has no DUMPED_AT; write its dump date (YYYYMMDD) there, or rerun with --refresh" >&2
  exit 1
fi

if [[ $refresh == true || ! -f $dump_dir/toc.dat ]]; then
  export PGUSER=${PGUSER:-${USER:-}}
  creds=()
  for name in PGUSER PGPASSWORD PGSERVICE; do
    if [[ -n ${!name:-} ]]; then creds+=(-e "$name"); fi
  done
  pgpass=${PGPASSFILE:-$HOME/.pgpass}
  if [[ -f $pgpass ]]; then
    creds+=(-v "$pgpass:/pgpass:ro" -e PGPASSFILE=/pgpass)
  elif [[ -n ${PGPASSFILE:-} ]]; then
    echo "PGPASSFILE names a file that does not exist: $PGPASSFILE" >&2
    exit 1
  fi
  service_file=${PGSERVICEFILE:-$HOME/.pg_service.conf}
  if [[ -f $service_file ]]; then
    creds+=(-v "$service_file:/pg_service.conf:ro" -e PGSERVICEFILE=/pg_service.conf)
  elif [[ -n ${PGSERVICEFILE:-} ]]; then
    echo "PGSERVICEFILE names a file that does not exist: $PGSERVICEFILE" >&2
    exit 1
  fi

  rm -rf "$dump_dir.partial"
  mkdir -p "$dump_dir.partial"
  docker run --rm --network host --user "$(id -u):$(id -g)" \
    "${creds[@]}" \
    -v "$dump_dir.partial:/out" \
    "$PG_IMAGE" \
    pg_dump -h "$source_host" -p "$source_port" -d "$source_db" -Fd -j 4 -f /out/dump
  rm -rf "$dump_dir"
  mv "$dump_dir.partial/dump" "$dump_dir"
  rmdir "$dump_dir.partial"
  date -u +%Y%m%d > "$dump_dir/DUMPED_AT"
fi

docker run --rm -v "$dump_dir:/dump:ro" "$PG_IMAGE" pg_restore -l /dump > "$work/toc.list"
node "$filter" filter "$work/toc.list" "$config" > "$work/filtered.list"

docker run --rm -v "$dump_dir:/dump:ro" -v "$work/filtered.list:/filtered.list:ro" "$PG_IMAGE" \
  pg_restore -L /filtered.list --schema-only -f - /dump > "$work/schema.sql"
node "$filter" roles "$work/schema.sql" "$config"

# The context is the work directory; only the dump and the filtered list may enter it.
printf '%s\n' '*' '!dump' '!filtered.list' > "$work/.dockerignore"

template_db=${source_db}_local
tag=$IMAGE_REPO:$source_db-$(cat "$dump_dir/DUMPED_AT")
DOCKER_BUILDKIT=1 docker build \
  -f "$here/Dockerfile" \
  --build-arg PG_IMAGE="$PG_IMAGE" \
  --build-arg TEMPLATE_DB="$template_db" \
  --build-arg LOGIN_ROLE="$login_role" \
  --build-arg GUS_USER="$gus_user" \
  --build-arg PROJECT="$project" \
  --build-arg ROLES="$roles" \
  --build-arg NON_EMPTY="$non_empty" \
  -t "$tag" -t "$IMAGE_REPO:latest" \
  "$work"

echo "built $tag (template database: $template_db, login role: $login_role)"
