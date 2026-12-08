"""磁盘剩余空间的保护线（**core**，不认设备、不碰串口）。

需求 §8 D2（v1，已冻结）只要求两件事：

* 采集所在卷的剩余空间**低于 2 GiB 提醒**、**低于 1 GiB 停止全部实时观察采集并收尾**；
* 页面能看见"本次联合会话全部成员证据"的磁盘占用。

本模块只做**算**与**判**，不改任何会话：谁去停、什么时候停由 `ObserveCenter` 决定。
这样边界（正好 2 GiB / 正好 1 GiB / 探针失败）都能用纯函数直接喂，不需要真的耗掉一块盘。

⚠️ 探针失败（`OSError` / 拿不到数字）**不许当成"空间充足"**：那是"不知道"，
所以结论是 `unknown`，由上层把它们暴露出来，而不是安静地当成 ok。
"""

from __future__ import annotations

import os
import shutil
from pathlib import Path
from typing import Callable, Iterable

#: 1 GiB = 1024³ 字节（需求 §8 D2 指定）。
GIB = 1024**3
#: 低于它提醒（不阻断）。
WARN_BYTES = 2 * GIB
#: 低于它停止全部实时观察采集并收尾；新的连接一律拒绝。
STOP_BYTES = 1 * GIB

LEVEL_OK = "ok"
LEVEL_WARN = "warn"
LEVEL_STOP = "stop"
LEVEL_UNKNOWN = "unknown"


def guard_level(free_bytes: object) -> str:
    """剩余空间 → `ok` / `warn` / `stop` / `unknown`（纯函数，边界含等号）。

    * 拿不到数字（`None`、负数、不是数字）⇒ `unknown`：**不知道不等于充足**。
    * `free < 1 GiB` ⇒ `stop`；`free < 2 GiB` ⇒ `warn`；其余 `ok`。
    """
    try:
        free = int(free_bytes)  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return LEVEL_UNKNOWN
    if free < 0:
        return LEVEL_UNKNOWN
    if free < STOP_BYTES:
        return LEVEL_STOP
    if free < WARN_BYTES:
        return LEVEL_WARN
    return LEVEL_OK


def free_bytes(path: Path) -> int | None:
    """采集卷的剩余字节（失败就是 `None`，不抛）。"""
    try:
        return int(shutil.disk_usage(str(path)).free)
    except OSError:
        return None


def directory_bytes(path: Path) -> int:
    """一个目录（递归）里所有文件的字节数之和；读不到的项跳过（不抛）。"""
    total = 0
    try:
        for root, _dirs, files in os.walk(str(path)):
            for name in files:
                try:
                    total += int(os.path.getsize(os.path.join(root, name)))
                except OSError:
                    continue
    except OSError:
        return total
    return total


def sessions_bytes(root: Path, session_ids: Iterable[str]) -> int:
    """这几份会话证据的占用之和（同一份会话只算一次）。"""
    seen: set[str] = set()
    total = 0
    for session_id in session_ids:
        wanted = str(session_id or "").strip()
        if not wanted or wanted in seen:
            continue
        seen.add(wanted)
        total += directory_bytes(Path(root) / wanted)
    return total


Probe = Callable[[Path], "int | None"]


class DiskGuard:
    """卷剩余空间的**读数**（带一点缓存，免得每次状态轮询都去问磁盘）。

    ⚠️ 只缓存"读数"，不缓存"结论"：结论永远由 `guard_level()` 当场算。
    """

    def __init__(self, root: Path, *, probe: Probe | None = None) -> None:
        self.root = Path(root)
        self._probe: Probe = probe or free_bytes
        self._cached: int | None = None
        self._cached_at = 0.0
        self._cache_ok = False

    def read(self, *, now: float, ttl_s: float = 2.0) -> int | None:
        """剩余字节（`ttl_s` 内复用上一次读数；`now` 由调用方给，便于回归对拍）。"""
        if self._cache_ok and (now - self._cached_at) < ttl_s:
            return self._cached
        try:
            value = self._probe(self.root)
        except OSError:  # 探针自己炸了也算"不知道"
            value = None
        self._cached = int(value) if isinstance(value, int) else None
        self._cached_at = float(now)
        self._cache_ok = True
        return self._cached

    def state(self, *, now: float, session_ids: Iterable[str] = ()) -> dict[str, object]:
        """一份可直接进快照的结论（**只读**）。"""
        free = self.read(now=now)
        level = guard_level(free)
        used = sessions_bytes(self.root, session_ids)
        return {
            "level": level,
            "free_bytes": free,
            "used_bytes": used,
            "warn_bytes": WARN_BYTES,
            "stop_bytes": STOP_BYTES,
            "gib": GIB,
        }
