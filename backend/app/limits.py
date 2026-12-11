import asyncio
import time

from redis.asyncio import Redis


class Limits:
    def __init__(self, redis_url: str | None):
        self.redis = Redis.from_url(redis_url, socket_timeout=3) if redis_url else None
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
        async with self.lock:
            previous, count = self.local.get(key, (0, 0))
            if len(self.local) > 2048:
                self.local = {entry: value for entry, value in self.local.items() if value[0] > now}
            expires = (window + 1) * seconds
            count = count + 1 if previous == expires else 1
            self.local[key] = (expires, count)
            return count <= limit
