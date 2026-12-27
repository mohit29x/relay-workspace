import asyncio
import time

from redis.asyncio import Redis
from psycopg_pool import AsyncConnectionPool

from .db import one


class Limits:
    def __init__(self, redis_url: str | None, *, pool: AsyncConnectionPool | None = None):
        self.redis = Redis.from_url(redis_url, socket_timeout=3) if redis_url else None
        self.pool = pool
        self.cleanup_at = 0
        self.local: dict[str, tuple[int, int]] = {}
        self.lock = asyncio.Lock()

    async def take(self, key: str, limit: int, seconds: int = 60) -> bool:
        now = int(time.time())
        window = now // seconds
        if self.redis:
            count = await self.redis.eval(
                "local n=redis.call('INCR',KEYS[1]); "
                "if n==1 then redis.call('EXPIRE',KEYS[1],ARGV[1]); end; return n",
                1, f"relay:{key}:{seconds}:{window}", seconds + 1,
            )
            return count <= limit
        expires = (window + 1) * seconds
        if self.pool is not None:
            async with self.pool.connection() as conn:
                row = await one(conn, """
                    INSERT INTO rate_limit_buckets AS bucket (name, expires_at, count)
                    VALUES (%s, %s, 1)
                    ON CONFLICT (name) DO UPDATE SET
                        count = CASE WHEN bucket.expires_at = EXCLUDED.expires_at THEN bucket.count + 1 ELSE 1 END,
                        expires_at = EXCLUDED.expires_at
                    RETURNING count
                """, (f"{key}:{seconds}", expires))
                if now >= self.cleanup_at:
                    await conn.execute("DELETE FROM rate_limit_buckets WHERE expires_at < %s", (now - 600,))
                    self.cleanup_at = now + 600
            return row["count"] <= limit
        bucket_key = f"{key}:{seconds}"
        async with self.lock:
            previous, count = self.local.get(bucket_key, (0, 0))
            if len(self.local) > 2048:
                self.local = {entry: value for entry, value in self.local.items() if value[0] > now}
            count = count + 1 if previous == expires else 1
            self.local[bucket_key] = (expires, count)
            return count <= limit
