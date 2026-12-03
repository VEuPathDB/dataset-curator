# syntax=docker/dockerfile:1
# Built by buildIsfTemplateImage.bash. No role in the image has a password: trial sets the login's per sandbox.
ARG PG_IMAGE=postgres:18.4

FROM ${PG_IMAGE} AS restore
ARG TEMPLATE_DB
ARG LOGIN_ROLE
ARG ROLES
ARG NON_EMPTY
ARG GUS_USER
ARG PROJECT
ENV PGDATA=/pgdata
USER root
RUN mkdir /pgdata && chown postgres:postgres /pgdata
USER postgres
COPY --chown=postgres:postgres dump/ /dump/
COPY --chown=postgres:postgres filtered.list /filtered.list
RUN set -eu \
 && case "$LOGIN_ROLE" in ''|gus_r|gus_w) echo "LOGIN_ROLE must be a role of its own, not '$LOGIN_ROLE'" >&2; exit 1;; esac \
 && if [ -z "$TEMPLATE_DB" ] || [ -z "$ROLES" ] || [ -z "$NON_EMPTY" ] || [ -z "$GUS_USER" ] || [ -z "$PROJECT" ]; then \
      echo "TEMPLATE_DB, ROLES, NON_EMPTY, GUS_USER and PROJECT are required" >&2; exit 1; fi \
 && initdb --auth-local=trust --auth-host=scram-sha-256 \
 && echo "shared_preload_libraries = 'pg_stat_statements'" >> "$PGDATA/postgresql.conf" \
 && echo "listen_addresses = '*'" >> "$PGDATA/postgresql.conf" \
 && echo "host all all all scram-sha-256" >> "$PGDATA/pg_hba.conf" \
 && pg_ctl start -w -o "-c listen_addresses='' -c maintenance_work_mem=1GB -c max_wal_size=8GB -c pg_stat_statements.save=off" \
 && for role in $ROLES; do echo 'create role :"r";' | psql -v ON_ERROR_STOP=1 -v r="$role" || exit 1; done \
 && echo 'create role :"r" login createdb in role gus_r, gus_w;' | psql -v ON_ERROR_STOP=1 -v r="$LOGIN_ROLE" \
 && createdb "$TEMPLATE_DB" \
 && pg_restore --exit-on-error -j 8 -L /filtered.list -d "$TEMPLATE_DB" /dump \
 && psql -q -v ON_ERROR_STOP=1 -d "$TEMPLATE_DB" -c "UPDATE core.userinfo SET password = 'redacted'" > /dev/null \
 && psql -q -v ON_ERROR_STOP=1 -d "$TEMPLATE_DB" -c "VACUUM FULL core.userinfo" \
 && unredacted=$(psql -tA -v ON_ERROR_STOP=1 -d "$TEMPLATE_DB" -c "SELECT count(*) FROM core.userinfo WHERE password <> 'redacted'") \
 && if [ "$unredacted" != 0 ]; then echo "$unredacted core.userinfo row(s) still hold a password" >&2; exit 1; fi \
 && vacuumdb --freeze --analyze -j 8 -d "$TEMPLATE_DB" \
 && with_password=$(psql -tA -v ON_ERROR_STOP=1 -c 'SELECT count(*) FROM pg_authid WHERE rolpassword IS NOT NULL') \
 && if [ "$with_password" != 0 ]; then echo "$with_password role(s) have a password; the image must hold none" >&2; exit 1; fi \
 && empty='' \
 && for t in $NON_EMPTY; do \
      has=$(psql -tA -v ON_ERROR_STOP=1 -d "$TEMPLATE_DB" -c "SELECT EXISTS (SELECT 1 FROM $t)") || exit 1; \
      [ "$has" = t ] || empty="$empty $t"; \
    done \
 && if [ -n "$empty" ]; then echo "tables the trial needs are empty:$empty" >&2; exit 1; fi \
 && users=$(echo "SELECT count(*) FROM core.userinfo WHERE login = :'u'" | psql -tA -v ON_ERROR_STOP=1 -d "$TEMPLATE_DB" -v u="$GUS_USER") \
 && if [ "$users" = 0 ]; then echo "core.userinfo has no row with login = '$GUS_USER' (GUS_USER)" >&2; exit 1; fi \
 && projects=$(echo "SELECT count(*) FROM core.projectinfo WHERE name = :'p'" | psql -tA -v ON_ERROR_STOP=1 -d "$TEMPLATE_DB" -v p="$PROJECT") \
 && if [ "$projects" = 0 ]; then echo "core.projectinfo has no row with name = '$PROJECT' (PROJECT)" >&2; exit 1; fi \
 && psql -v ON_ERROR_STOP=1 -c "alter database \"$TEMPLATE_DB\" is_template true" \
 && pg_ctl stop -w -m fast
# The restore's WAL still holds the unredacted rows; after a clean stop, drop it for one empty segment.
RUN pg_controldata | grep -q '^Database cluster state: *shut down$' \
 && pg_resetwal -f "$PGDATA" \
 && pg_ctl start -w -o "-c listen_addresses='' -c pg_stat_statements.save=off" \
 && psql -v ON_ERROR_STOP=1 -c 'select 1' > /dev/null \
 && pg_ctl stop -w -m fast \
 && pg_controldata | grep -q '^Database cluster state: *shut down$' \
 && du -sh "$PGDATA/pg_wal"

FROM ${PG_IMAGE}
ARG TEMPLATE_DB
ARG LOGIN_ROLE
ARG GUS_USER
ARG PROJECT
ENV PGDATA=/pgdata
LABEL org.veupathdb.isf-template.database="${TEMPLATE_DB}" \
      org.veupathdb.isf-template.login="${LOGIN_ROLE}" \
      org.veupathdb.isf-template.gusUser="${GUS_USER}" \
      org.veupathdb.isf-template.project="${PROJECT}"
COPY --from=restore --chown=postgres:postgres /pgdata /pgdata
