#!/bin/sh
# Runs once, on the first start of an empty MySQL data directory (ADR 0001 compensating control 3).
# Two databases and two users, nothing else:
#
#   gatemind        core data
#   gatemind_audit  the tamper-evident audit log (SEC-070)
#
#   gatemind_app       runtime user. Data access only: no DROP, no FILE, no SUPER, no DDL. On the
#                      audit database it gets SELECT and INSERT only, so it can add history but can
#                      never change or delete it.
#   gatemind_migrator  used only by the migration job. Schema changes, no administration.
#
# Passwords come from the container environment, which Compose fills from
# infrastructure/compose/.env. Test databases are not created here: this is not a development
# stack (the development stack is infrastructure/dev).
set -eu

mysql -uroot -p"$MYSQL_ROOT_PASSWORD" <<SQL
CREATE DATABASE IF NOT EXISTS gatemind CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;
CREATE DATABASE IF NOT EXISTS gatemind_audit CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;

CREATE USER IF NOT EXISTS 'gatemind_app'@'%' IDENTIFIED BY '${GATEMIND_DB_APP_PASSWORD}';
CREATE USER IF NOT EXISTS 'gatemind_migrator'@'%' IDENTIFIED BY '${GATEMIND_DB_MIGRATOR_PASSWORD}';

GRANT SELECT, INSERT, UPDATE, DELETE ON gatemind.* TO 'gatemind_app'@'%';
GRANT SELECT, INSERT ON gatemind_audit.* TO 'gatemind_app'@'%';

GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, DROP, INDEX, REFERENCES ON gatemind.* TO 'gatemind_migrator'@'%';
GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, DROP, INDEX, REFERENCES ON gatemind_audit.* TO 'gatemind_migrator'@'%';

FLUSH PRIVILEGES;
SQL
