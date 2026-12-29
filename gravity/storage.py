from collections.abc import Iterator, Sequence
from contextlib import closing, contextmanager, nullcontext
from pathlib import Path
import sqlite3


SCHEMA = Path(__file__).with_name("schema.sql").read_text(encoding="utf-8")


class Connection:
    def __init__(self, connection, postgres: bool):
        self.connection = connection
        self.postgres = postgres

    def execute(self, statement: str, parameters: Sequence = ()):
        if self.postgres:
            statement = statement.replace("?", "%s")
        return self.connection.execute(statement, parameters)


class Database:
    """One connection per transaction, plus a bounded pool on PostgreSQL."""

    def __init__(self, path: str, url: str | None = None):
        self.path = path
        self.pool = None
        self.memory = None
        if url:
            from psycopg.rows import dict_row
            from psycopg_pool import ConnectionPool

            self.pool = ConnectionPool(
                url, min_size=1, max_size=5, open=False,
                kwargs={"row_factory": dict_row},
            )
        elif path == ":memory:":
            self.memory = self._sqlite()

    def _sqlite(self) -> sqlite3.Connection:
        connection = sqlite3.connect(self.path, timeout=10)
        connection.row_factory = sqlite3.Row
        connection.execute("PRAGMA foreign_keys = ON")
        return connection

    def initialize(self) -> None:
        if self.pool:
            self.pool.open(wait=True, timeout=15)
        elif self.memory is None:
            with closing(self._sqlite()) as connection:
                connection.execute("PRAGMA journal_mode = WAL")
        with self.transaction(write=True) as connection:
            for statement in SCHEMA.split(";"):
                if statement.strip():
                    connection.execute(statement)

    @contextmanager
    def transaction(self, *, write: bool = False) -> Iterator[Connection]:
        if self.pool:
            with self.pool.connection() as connection:
                if write:
                    # Serialize small writes while keeping lookups concurrent.
                    connection.execute("SELECT pg_advisory_xact_lock(418754, 16739)")
                else:
                    connection.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
                yield Connection(connection, postgres=True)
            return

        context = nullcontext(self.memory) if self.memory is not None else closing(self._sqlite())
        with context as connection, connection:
            connection.execute("BEGIN IMMEDIATE" if write else "BEGIN")
            yield Connection(connection, postgres=False)

    def close(self) -> None:
        if self.pool:
            self.pool.close()
        if self.memory is not None:
            self.memory.close()
