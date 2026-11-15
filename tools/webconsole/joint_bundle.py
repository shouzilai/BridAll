"""联合观察**整包**的导出（MULTIOBS-001 / M5，core）。

一包 = `joint.json`（这一次联合观察的清单：成员、起止、中断结论）+ `sessions/<会话号>/…`（各路自己的证据）。

⚠️ **不合并各路字节**：包里仍然是一目录一路。需求 §5 要求“重导入后仍可逐路核对来源与时间”，
   把几路拼成一个文件就再也分不出谁是谁了。

⚠️ 这里只负责**造字节**（纯函数、不碰网络、不碰串口）：调用方负责响应头与文件名。
"""

from __future__ import annotations

import io
import json
from pathlib import Path
from typing import Any
import zipfile

#: 包里那份清单的版本（读的人据此判断字段含义）。
SCHEMA = 1

#: 清单文件名（包根目录下），与各会话目录并列。
MANIFEST_NAME = "joint.json"

#: 会话目录在包里的前缀。
SESSIONS_PREFIX = "sessions"

#: 单包**未压缩**上限：超过就报错，不静默截断（截断的包看起来“能导入”，但证据已经缺了）。
MAX_TOTAL_BYTES = 1024 * 1024 * 1024

#: 每路收哪些文件。会话目录里可能有别的派生文件，不认识的**不打包**（宁缺勿猜）。
SESSION_FILES = (
    "manifest.json",
    "raw.bin",
    "io_events.jsonl",
    "decoded.log",
    "app_events.jsonl",
    "live_tests.json",
)


class BundleError(Exception):
    """包里该有的东西拿不到：成员号为空、会话目录缺失、超过上限。"""


def member_session_ids(detail: dict[str, Any] | None) -> list[str]:
    """这一次联合观察的成员会话号（去空、保序、去重）。"""
    members = (detail or {}).get("members") or []
    out: list[str] = []
    for member in members:
        if not isinstance(member, dict):
            continue
        session_id = str(member.get("session_id") or "").strip()
        if session_id and session_id not in out:
            out.append(session_id)
    return out


def _collect(sessions_dir: Path, session_id: str) -> list[tuple[Path, str]]:
    """一路会话里要打进包的文件：`[(磁盘路径, 包内相对路径)]`。"""
    root = Path(sessions_dir) / session_id
    if not root.is_dir():
        raise BundleError(f"缺少会话目录：{session_id}")
    # 会话号来自清单；仍然挡一次路径穿越（恶意/损坏的清单不应能指到目录外）。
    if Path(session_id).name != session_id:
        raise BundleError(f"会话号不合法：{session_id}")
    picked: list[tuple[Path, str]] = []
    for name in SESSION_FILES:
        path = root / name
        if path.is_file():
            picked.append((path, f"{SESSIONS_PREFIX}/{session_id}/{name}"))
    if not picked:
        raise BundleError(f"会话目录里没有可导出的证据：{session_id}")
    return picked


def build_bundle(sessions_dir: Path, detail: dict[str, Any]) -> bytes:
    """把一次联合观察打成 zip 字节（清单 + 逐路证据）。"""
    session_ids = member_session_ids(detail)
    if not session_ids:
        raise BundleError("这次联合观察没有可导出的成员会话")
    picked: list[tuple[Path, str]] = []
    total = 0
    for session_id in session_ids:
        for path, arcname in _collect(Path(sessions_dir), session_id):
            total += path.stat().st_size
            if total > MAX_TOTAL_BYTES:
                raise BundleError(
                    f"这一包超过 {MAX_TOTAL_BYTES} 字节上限（{total}）：不截断，请分次导出"
                )
            picked.append((path, arcname))

    manifest = {
        "schema": SCHEMA,
        "joint": detail,
        # 明确写出“各路的证据在包里的位置”，导入方不必反推命名规则。
        "sessions": [
            {"session_id": session_id, "path": f"{SESSIONS_PREFIX}/{session_id}"}
            for session_id in session_ids
        ],
    }
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", compression=zipfile.ZIP_DEFLATED) as bundle:
        bundle.writestr(
            MANIFEST_NAME,
            json.dumps(manifest, ensure_ascii=False, indent=2).encode("utf-8"),
        )
        for path, arcname in picked:
            bundle.write(path, arcname)
    return buffer.getvalue()
