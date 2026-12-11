from pathlib import Path

from psycopg.rows import dict_row
from psycopg_pool import AsyncConnectionPool


def make_pool(settings):
    return AsyncConnectionPool(
        settings.database_url,
        min_size=1,
        max_size=settings.db_pool_size,
        kwargs={"row_factory": dict_row, "prepare_threshold": None},
        open=False,
        timeout=12,
    )


async def migrate(pool):
    schema = Path(__file__).with_name("schema.sql").read_text(encoding="utf-8")
    async with pool.connection() as conn:
        await conn.execute("SELECT pg_advisory_xact_lock(665482953)")
        await conn.execute(schema)


async def one(conn, sql, values=()):
    return await (await conn.execute(sql, values)).fetchone()


async def many(conn, sql, values=()):
    return await (await conn.execute(sql, values)).fetchall()
