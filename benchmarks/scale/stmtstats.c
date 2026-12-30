// stmt_work() returns [statements run, virtual machine steps, rows stepped by full scans] for this
// connection since the last call. better-sqlite3 has no API for SQLite's statement counters.
#include <string.h>
#include <sqlite3ext.h>
SQLITE_EXTENSION_INIT1

static void stmt_work(sqlite3_context *context, int argc, sqlite3_value **argv) {
  sqlite3 *db = sqlite3_context_db_handle(context);
  long long runs = 0, steps = 0, scanned = 0;
  for (sqlite3_stmt *s = sqlite3_next_stmt(db, 0); s; s = sqlite3_next_stmt(db, s)) {
    if (strstr(sqlite3_sql(s), "stmt_work()")) continue;
    runs += sqlite3_stmt_status(s, SQLITE_STMTSTATUS_RUN, 1);
    steps += sqlite3_stmt_status(s, SQLITE_STMTSTATUS_VM_STEP, 1);
    scanned += sqlite3_stmt_status(s, SQLITE_STMTSTATUS_FULLSCAN_STEP, 1);
  }
  sqlite3_result_text(context, sqlite3_mprintf("[%lld,%lld,%lld]", runs, steps, scanned), -1, sqlite3_free);
}

int sqlite3_extension_init(sqlite3 *db, char **error, const sqlite3_api_routines *api) {
  SQLITE_EXTENSION_INIT2(api);
  return sqlite3_create_function(db, "stmt_work", 0, SQLITE_UTF8, 0, stmt_work, 0, 0);
}
