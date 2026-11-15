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

try:  # 包内 import（`python -m webconsole.server`）
    from .joint_session import (
        KIND_CLOSED,
        KIND_MEMBER_CLOSED,
        KIND_MEMBER_OPENED,
        KIND_OPENED,
        JointLedger,
        read_joints,
    )
except ImportError:  # 直接跑脚本 / 测试时的回退
    from joint_session import (  # type: ignore[no-redef]
        KIND_CLOSED,
        KIND_MEMBER_CLOSED,
        KIND_MEMBER_OPENED,
        KIND_OPENED,
        JointLedger,
        read_joints,
    )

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


# --------------------------------------------------------------------- 导入


class ImportResult(dict):
    """导入结果（给调用方与判据看的事实表）。"""


def _member_for_ledger(member: dict[str, Any]) -> dict[str, Any]:
    """把导出清单里的成员行收成**账本允许的那几个字段**（多一个都不写）。"""
    out: dict[str, Any] = {}
    for key in ("instance_id", "session_id", "device_key", "port", "firmware_id", "label"):
        value = member.get(key)
        if isinstance(value, str) and value:
            out[key] = value
    opened = member.get("opened_utc") or member.get("started_utc")
    if isinstance(opened, str) and opened:
        out["opened_utc"] = opened
    return out


def import_bundle(data: bytes, sessions_dir: Path, *, ledger: Any = None) -> ImportResult:
    """把一整包拆回来：逐路证据各回自己的目录，清单**按原时刻**回放进账本。

    - 证据已存在就**跳过**（不覆盖已有字节：那是权威证据，不能拿包里的旧副本盖上去）；
    - 同一 `joint_id` 已在账本里就整包跳过（可重复导入）；
    - 原来没有收口记录（中断）就**不补**收口记录 —— 中断状态就是靠“缺收口”表达的。
    """
    try:
        bundle = zipfile.ZipFile(io.BytesIO(data))
    except zipfile.BadZipFile as error:
        raise BundleError(f"不是 zip 包：{error}") from error
    with bundle:
        try:
            manifest = json.loads(bundle.read(MANIFEST_NAME).decode("utf-8"))
        except KeyError as error:
            raise BundleError(f"包里没有 {MANIFEST_NAME}") from error
        except (UnicodeDecodeError, json.JSONDecodeError) as error:
            raise BundleError(f"{MANIFEST_NAME} 读不懂：{error}") from error
        if not isinstance(manifest, dict) or int(manifest.get("schema") or 0) != SCHEMA:
            raise BundleError(f"包格式版本不认识：{manifest.get('schema') if isinstance(manifest, dict) else ''}")
        detail = manifest.get("joint")
        if not isinstance(detail, dict):
            raise BundleError("清单里没有 joint")
        joint_id = str(detail.get("joint_id") or "").strip()
        if not joint_id:
            raise BundleError("清单里没有联合号")

        sessions_dir = Path(sessions_dir)
        written: list[str] = []
        skipped: list[str] = []
        seen: set[str] = set()
        for info in bundle.infolist():
            name = info.filename
            if name == MANIFEST_NAME or name.endswith("/"):
                continue
            parts = name.split("/")
            if len(parts) != 3 or parts[0] != SESSIONS_PREFIX:
                raise BundleError(f"包里有不认识的文件：{name}")
            session_id, filename = parts[1], parts[2]
            # 路径穿越（`..`、绝对路径、子目录）一律拒：包是外部来的。
            if Path(session_id).name != session_id or Path(filename).name != filename:
                raise BundleError(f"包里有不安全的路径：{name}")
            if info.file_size > MAX_TOTAL_BYTES:
                raise BundleError(f"包里的文件太大：{name}")
            target_dir = sessions_dir / session_id
            target = target_dir / filename
            if target.exists():
                if session_id not in skipped:
                    skipped.append(session_id)
                continue
            target_dir.mkdir(parents=True, exist_ok=True)
            with bundle.open(info) as source, target.open("wb") as handle:
                while True:
                    chunk = source.read(1024 * 1024)
                    if not chunk:
                        break
                    handle.write(chunk)
            if session_id not in seen:
                seen.add(session_id)
                written.append(session_id)

        if ledger is None:
            ledger = JointLedger(sessions_dir)
        existing = {str(row.get("joint_id") or "") for row in read_joints(sessions_dir)}
        if joint_id in existing:
            return ImportResult(
                joint_id=joint_id, imported=False, reason="already",
                sessions=written, skipped=skipped,
            )

        members = [m for m in (detail.get("members") or []) if isinstance(m, dict)]
        for index, member in enumerate(members):
            row = _member_for_ledger(member)
            if not row:
                continue
            at = str(row.get("opened_utc") or detail.get("opened_utc") or "").strip()
            kind = KIND_OPENED if index == 0 else KIND_MEMBER_OPENED
            ledger.note(kind, **({} if not at else {"utc": at}), joint_id=joint_id, member=row)
            closed = str(member.get("closed_utc") or member.get("ended_utc") or "").strip()
            if closed:
                ledger.note(
                    KIND_MEMBER_CLOSED,
                    utc=closed,
                    joint_id=joint_id,
                    member=row,
                    reason=str(member.get("reason") or ""),
                    rx_bytes=member.get("rx_bytes"),
                    tx_bytes=member.get("tx_bytes"),
                )
        closed_at = str(detail.get("closed_utc") or "").strip()
        if closed_at:
            ledger.note(
                KIND_CLOSED,
                utc=closed_at,
                joint_id=joint_id,
                reason=str(detail.get("reason") or ""),
                members=len(members),
            )
        return ImportResult(
            joint_id=joint_id,
            imported=True,
            interrupted=not closed_at,
            members=len(members),
            sessions=written,
            skipped=skipped,
        )
