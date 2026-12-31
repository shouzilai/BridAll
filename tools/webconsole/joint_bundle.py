"""联合观察**整包**的导出（MULTIOBS-001 / M5，core）。

一包 = `joint.json`（这一次联合观察的清单：成员、起止、中断结论）+ `sessions/<会话号>/…`（各路自己的证据）。

⚠️ **不合并各路字节**：包里仍然是一目录一路。需求 §5 要求“重导入后仍可逐路核对来源与时间”，
   把几路拼成一个文件就再也分不出谁是谁了。

导入使用独立目录，校验通过后才发布。
"""

from __future__ import annotations

import hashlib
import io
import shutil
import tempfile
import threading
import json
from pathlib import Path
from typing import Any
import zipfile

try:  # 包内 import（`python -m webconsole.server`）
    from .observe_store import IMPORT_RECORD_NAME, SESSION_ID_PATTERN
    from .core_primitives import utc_now
    from .joint_session import (
        KIND_CLOSED,
        KIND_MEMBER_CLOSED,
        KIND_MEMBER_OPENED,
        KIND_OPENED,
        JointLedger,
        read_joints,
    )
except ImportError:  # 直接跑脚本 / 测试时的回退
    from observe_store import IMPORT_RECORD_NAME, SESSION_ID_PATTERN
    from core_primitives import utc_now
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
    if not SESSION_ID_PATTERN.fullmatch(session_id):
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
        hashes = {}
        for path, arcname in picked:
            with path.open("rb") as source, bundle.open(arcname, "w") as dest:
                hashes[arcname] = _copy_hash(source, dest)
        manifest["sha256"] = hashes
        bundle.writestr(MANIFEST_NAME, json.dumps(manifest, ensure_ascii=False).encode())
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


_publish_lock = threading.Lock()


def _copy_hash(source, dest=None):
    digest = hashlib.sha256()
    while chunk := source.read(1024 * 1024):
        digest.update(chunk)
        if dest is not None:
            dest.write(chunk)
    return digest.hexdigest()


def _stage_ledger(stage, detail):
    ledger = JointLedger(stage)

    def note(kind, **fields):
        ledger.note(kind, **fields)
        if ledger.last_error:
            raise BundleError(ledger.last_error)

    joint_id = detail["joint_id"]
    members = [m for m in (detail.get("members") or []) if isinstance(m, dict)]
    for index, member in enumerate(members):
        row = _member_for_ledger(member)
        if not row:
            continue
        at = detail.get("opened_utc") if index == 0 else row.get("opened_utc")
        kind = KIND_OPENED if index == 0 else KIND_MEMBER_OPENED
        note(kind, utc=at or "", joint_id=joint_id, member=row)
        closed = str(member.get("closed_utc") or member.get("ended_utc") or "").strip()
        if closed:
            note(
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
        note(
            KIND_CLOSED,
            utc=closed_at,
            joint_id=joint_id,
            reason=str(detail.get("reason") or ""),
            members=len(members),
        )
    return ledger.path


def _same_files(folder, files):
    if {name for name in SESSION_FILES if (folder / name).exists()} != set(files):
        return False
    for name, digest in files.items():
        with (folder / name).open("rb") as source:
            if _copy_hash(source) != digest:
                return False
    return True


def _publish(stage, root, local, detail, files):
    # 只替换导入区的账本。采集中的本机账本始终只读。
    staged = _stage_ledger(stage, detail)
    jid = detail["joint_id"]
    rows = read_joints(stage)
    if len(rows) != 1 or len(rows[0]["members"]) != len(detail["members"]):
        raise BundleError("无法还原联合清单")
    row = rows[0]
    existing = next((item for base in (local, root) if base is not None
                     for item in read_joints(base) if item["joint_id"] == jid), None)
    if existing and existing != row:
        raise BundleError("联合号相同，清单不同")
    pending = []
    for sid, hashes in files.items():
        if local is not None and (local / sid).exists():
            if not existing or not _same_files(local / sid, hashes):
                raise BundleError(f"与本机会话冲突：{sid}")
        elif (root / sid).exists():
            if not _same_files(root / sid, hashes):
                raise BundleError(f"会话号相同，内容不同：{sid}")
        else:
            pending.append(sid)
    if existing:
        if pending:
            raise BundleError("已有联合记录缺少成员，拒绝补写")
        return ImportResult(joint_id=jid, imported=False, reason="already",
                            sessions=[], skipped=list(files))

    root.mkdir(parents=True, exist_ok=True)
    target = root / staged.name
    merged = stage / "merged.jsonl"
    with merged.open("xb") as dest:
        for source in (target, staged):
            if source.exists():
                with source.open("rb") as handle:
                    shutil.copyfileobj(handle, dest)
    moved = []
    try:
        for sid in pending:
            (stage / sid).rename(root / sid)
            moved.append(sid)
        merged.replace(target)
    except OSError:
        for sid in reversed(moved):
            (root / sid).rename(stage / sid)
        raise
    return ImportResult(joint_id=jid, imported=True, interrupted=not detail.get("closed_utc"),
                        members=len(detail["members"]), sessions=moved,
                        skipped=[sid for sid in files if sid not in moved])


def import_bundle(data, imports_dir: Path, *, local_dir: Path | None = None) -> ImportResult:
    """先校验整包，再发布到独立导入区。兼容无哈希的旧包并明确标记未核验。"""
    root = Path(imports_dir)
    source = io.BytesIO(data) if isinstance(data, bytes) else data
    try:
        source.seek(0)
        digest = _copy_hash(source)
        size = source.tell()
        root.parent.mkdir(parents=True, exist_ok=True)
        with zipfile.ZipFile(source) as bundle, tempfile.TemporaryDirectory(dir=root.parent) as temp:
            stage = Path(temp)
            entries = bundle.infolist()
            names = {entry.filename for entry in entries}
            if len(names) != len(entries) or MANIFEST_NAME not in names:
                raise BundleError("清单缺失或包内文件重复")
            if (bundle.getinfo(MANIFEST_NAME).file_size > 8 * 1024 * 1024 or
                    sum(e.file_size for e in entries if e.filename != MANIFEST_NAME) > MAX_TOTAL_BYTES):
                raise BundleError("联合包超过大小上限")
            manifest = json.loads(bundle.read(MANIFEST_NAME))
            if not isinstance(manifest, dict) or manifest.get("schema") != SCHEMA:
                raise BundleError("包格式版本不认识")
            detail = manifest.get("joint")
            if not isinstance(detail, dict) or not isinstance(detail.get("joint_id"), str) or not detail["joint_id"].strip():
                raise BundleError("缺少联合号")
            if not isinstance(detail.get("members"), list):
                raise BundleError("缺少成员清单")
            ids = member_session_ids(detail)
            if (not ids or len(ids) != len(detail["members"]) or len(set(s.casefold() for s in ids)) != len(ids)
                    or any(not SESSION_ID_PATTERN.fullmatch(s) for s in ids)
                    or any(not isinstance(m, dict) or m.get("session_id") not in ids for m in detail["members"])
                    or manifest.get("sessions") != [
                        {"session_id": sid, "path": f"{SESSIONS_PREFIX}/{sid}"} for sid in ids]):
                raise BundleError("成员与会话清单不一致")
            files = {sid: {} for sid in ids}
            hashes = {}
            for name in sorted(names - {MANIFEST_NAME}):
                parts = name.split("/")
                if (len(parts) != 3 or parts[0] != SESSIONS_PREFIX
                        or parts[1] not in files or parts[2] not in SESSION_FILES):
                    raise BundleError(f"未声明的文件：{name}")
                _, sid, filename = parts
                (stage / sid).mkdir(exist_ok=True)
                with bundle.open(name) as src, (stage / sid / filename).open("xb") as dest:
                    files[sid][filename] = hashes[name] = _copy_hash(src, dest)
            if not all(files.values()):
                raise BundleError("联合包缺少成员证据")
            if "sha256" in manifest and manifest["sha256"] != hashes:
                raise BundleError("联合包文件哈希不一致")
            for sid, digests in files.items():
                if "manifest.json" not in digests:
                    raise BundleError(f"缺少成员清单：{sid}")
                member = json.loads((stage / sid / "manifest.json").read_bytes())
                if not isinstance(member, dict) or member.get("session_id", sid) != sid:
                    raise BundleError(f"成员清单与会话号不符：{sid}")
                record = dict(imported_utc=utc_now(), imported_from=detail["joint_id"],
                              bundle_sha256=digest, bundle_bytes=size, verified="sha256" in manifest,
                              declared={"files": [dict(name=n, sha256=h) for n, h in digests.items()]})
                (stage / sid / IMPORT_RECORD_NAME).write_text(json.dumps(record), encoding="utf-8")
            with _publish_lock:
                return _publish(stage, root, local_dir, detail, files)
    except zipfile.BadZipFile as error:
        raise BundleError(f"不是 zip 包或内容损坏：{error}") from error
    except (OSError, ValueError, TypeError, RuntimeError) as error:
        raise BundleError(f"联合包导入失败：{error}") from error
