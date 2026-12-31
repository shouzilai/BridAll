"""联合观察会话的清单（MULTIOBS-001 / M2，**core**）。

多路同时观察时，每一路仍有**自己的**会话目录（`raw.bin` / `io_events.jsonl` …）；
这里只记"这一次联合观察包含哪几路、各自什么时候接入、什么时候断开、为什么断开"。

```text
observe-sessions/
  <时间戳>-live-<设备键>/        ← 单路证据（一个字都不合并）
  joints.jsonl                  ← 本模块：联合清单（只追加，一行一个事实）
```

为什么是**只追加的账本**，不是一份可改写的 manifest：

1. 联合观察的成员会**中途变化**（再勾一台、断一台）—— 改写一份文件难免"改半截"；
2. 追加写 + 每行一个事实，进程被强杀也只丢最后一行；读的时候**没有收口记录 = 中断**
   （需求 §2：异常退出后标明中断并保留已落盘证据）；
3. 旧会话目录里没有这个文件也不影响任何旧读法（`read_joints()` 返回空表）。

⚠️ 时基：每条记录都带主机墙钟 `utc`。各路自己的 `io_events.jsonl` 另有单调时钟
（`t_mono_us`），两者**不换算成同一个数**：联合时间轴用主机时基对照，各路原时间与字节
定位保持不变（需求 §5）。
"""

from __future__ import annotations

import json
from pathlib import Path
import threading
from typing import Any, Callable, Iterable

try:  # 包内 import（`python -m webconsole.server`）
    from .core_primitives import utc_now
except ImportError:  # 直接跑脚本/测试时的回退
    from core_primitives import utc_now  # type: ignore[no-redef]

#: 记录形状版本（读的人据此判断字段含义）。
SCHEMA = 1

#: 账本文件名（住在观察会话根目录下，与各路会话目录并列）。
LEDGER_NAME = "joints.jsonl"

KIND_OPENED = "joint.opened"
KIND_MEMBER_OPENED = "joint.member_opened"
KIND_MEMBER_CLOSED = "joint.member_closed"
KIND_CLOSED = "joint.closed"

#: 一次联合观察**至少**两路（一路不算联合）。
MIN_MEMBERS = 2


def ledger_path(sessions_dir: Path) -> Path:
    return Path(sessions_dir) / LEDGER_NAME


def new_joint_id(*, utc: str = "", seq: int = 1) -> str:
    """`20261115-143012-joint` 这样的联合号；同一秒里的第二份加 `-2`。

    ⚠️ 只由**调用方给的序号**决定后缀，不自己去查目录：这个模块不认识"现在有哪些
    联合"（那是中心的事），也就不会在并发下猜错。
    """
    stamp = str(utc or utc_now()).replace("-", "").replace(":", "").replace("T", "-")[:15]
    suffix = "" if int(seq) <= 1 else f"-{int(seq)}"
    return f"{stamp}-joint{suffix}"


class JointLedger:
    """把一次联合观察的事实**追加**进 `<sessions_dir>/joints.jsonl`。

    写失败不抛给调用方（观察本身不能因为"清单写不下"而中断），但会把原因记在
    `last_error` 上供自述使用 —— 悄悄吞掉和"本来就没有"长得一样。
    """

    def __init__(self, sessions_dir: Path, *, utc: Callable[[], str] = utc_now) -> None:
        self.sessions_dir = Path(sessions_dir)
        self.path = ledger_path(self.sessions_dir)
        self._utc = utc
        self._lock = threading.RLock()
        self.last_error = ""

    # ------------------------------------------------------------------ 写入
    def note(self, kind: str, **fields: Any) -> dict[str, Any]:
        record: dict[str, Any] = {"schema": SCHEMA, "kind": str(kind), "utc": self._utc()}
        record.update(fields)
        try:
            with self._lock:
                self.sessions_dir.mkdir(parents=True, exist_ok=True)
                with self.path.open("a", encoding="utf-8", newline="\n") as handle:
                    handle.write(json.dumps(record, ensure_ascii=False) + "\n")
            self.last_error = ""
        except OSError as error:  # 写不下不影响观察本身，但要留痕迹
            self.last_error = f"{type(error).__name__}: {error}"
        return record

    def opened(self, joint_id: str, member: dict[str, Any]) -> None:
        self.note(KIND_OPENED, joint_id=str(joint_id), member=_clean(member))

    def member_opened(self, joint_id: str, member: dict[str, Any]) -> None:
        self.note(KIND_MEMBER_OPENED, joint_id=str(joint_id), member=_clean(member))

    def member_closed(
        self, joint_id: str, member: dict[str, Any], *, reason: str = ""
    ) -> None:
        self.note(
            KIND_MEMBER_CLOSED,
            joint_id=str(joint_id),
            member=_clean(member),
            reason=str(reason or ""),
            rx_bytes=_int(member.get("rx_bytes")),
            tx_bytes=_int(member.get("tx_bytes")),
        )

    def closed(self, joint_id: str, *, reason: str = "", members: int = 0) -> None:
        self.note(
            KIND_CLOSED,
            joint_id=str(joint_id),
            reason=str(reason or ""),
            members=int(members),
        )


def _int(value: Any) -> int | None:
    return int(value) if isinstance(value, int) and not isinstance(value, bool) else None


#: 成员行里允许落盘的字段（多一个都不写：账本是给人和机器读的事实表，不是状态转储）。
MEMBER_FIELDS = (
    "instance_id",
    "session_id",
    "device_key",
    "port",
    "firmware_id",
    "label",
    "opened_utc",
)


def _clean(member: dict[str, Any]) -> dict[str, Any]:
    row: dict[str, Any] = {}
    for key in MEMBER_FIELDS:
        value = member.get(key)
        if isinstance(value, str) and value:
            row[key] = value
    return row


# ---------------------------------------------------------------------- 读取
def read_joints(sessions_dir: Path) -> list[dict[str, Any]]:
    """读回联合清单（按联合号归组、按开启时间排序）。

    返回的每一行：

    | 键 | 含义 |
    | --- | --- |
    | `joint_id` | 联合号 |
    | `opened_utc` / `closed_utc` | 开启与收口时刻（没收口就是 `None`） |
    | `state` | `closed` 或 `open` |
    | `interrupted` | `True` = 没有收口记录（进程异常退出，或此刻仍在进行） |
    | `reason` | 收口原因（有就写） |
    | `members[]` | 每一路：实例号、会话号、设备键、口、固件、接入时刻、断开时刻与原因、收发字节 |

    ⚠️ `interrupted=True` **不区分**"还在跑"与"被强杀"：那不是这份文件能回答的问题。
    要区分就看对应会话目录的 `manifest.json` 有没有 `closed_utc`（单路证据只追加，
    进程死掉时它一定缺）。
    """
    path = ledger_path(sessions_dir)
    if not path.is_file():
        return []
    joints: dict[str, dict[str, Any]] = {}
    order: list[str] = []
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            record = json.loads(line)
        except json.JSONDecodeError:
            continue  # 半行（进程在写的时候被杀）—— 丢掉这一行，其余照读
        if not isinstance(record, dict):
            continue
        joint_id = str(record.get("joint_id") or "")
        if not joint_id:
            continue
        row = joints.get(joint_id)
        if row is None:
            row = {
                "joint_id": joint_id,
                "schema": record.get("schema", SCHEMA),
                "opened_utc": "",
                "closed_utc": None,
                "state": "open",
                "interrupted": True,
                "reason": "",
                "members": [],
            }
            joints[joint_id] = row
            order.append(joint_id)
        kind = str(record.get("kind") or "")
        if kind in (KIND_OPENED, KIND_MEMBER_OPENED):
            member = _member_row(record.get("member"))
            if member:
                row["members"].append(member)
                if kind == KIND_OPENED:
                    row["opened_utc"] = str(record.get("utc") or "")
        elif kind == KIND_MEMBER_CLOSED:
            _apply_member_closed(row, record)
        elif kind == KIND_CLOSED:
            row["state"] = "closed"
            row["interrupted"] = False
            row["closed_utc"] = str(record.get("utc") or "")
            row["reason"] = str(record.get("reason") or "")
    out = [joints[joint_id] for joint_id in order]
    out.sort(key=lambda item: (item.get("opened_utc") or "", item["joint_id"]))
    return out


def _member_row(raw: Any) -> dict[str, Any]:
    if not isinstance(raw, dict):
        return {}
    row: dict[str, Any] = {}
    for key in MEMBER_FIELDS:
        value = raw.get(key)
        row[key] = str(value) if isinstance(value, str) and value else ""
    row["closed_utc"] = None
    row["reason"] = ""
    row["rx_bytes"] = None
    row["tx_bytes"] = None
    return row if row.get("instance_id") or row.get("session_id") else {}


def _apply_member_closed(row: dict[str, Any], record: dict[str, Any]) -> None:
    member = _member_row(record.get("member"))
    wanted = member.get("instance_id") or member.get("session_id")
    for existing in row["members"]:
        # 同一实例中断后可能在同一联合观察中开启新会话，按会话号匹配收口。
        same = (existing.get("session_id") == member["session_id"] if member.get("session_id")
                else existing.get("instance_id") == member.get("instance_id") and bool(wanted))
        if not same:
            continue
        existing["closed_utc"] = str(record.get("utc") or "")
        existing["reason"] = str(record.get("reason") or "")
        existing["rx_bytes"] = record.get("rx_bytes")
        existing["tx_bytes"] = record.get("tx_bytes")
        return
    if wanted:  # 没见过这个成员（账本被裁过）：如实补一条**只剩收口事实**的行
        row["members"].append(
            {
                **member,
                "closed_utc": str(record.get("utc") or ""),
                "reason": str(record.get("reason") or ""),
                "rx_bytes": record.get("rx_bytes"),
                "tx_bytes": record.get("tx_bytes"),
            }
        )


def read_joint(sessions_dir: Path, joint_id: str) -> dict[str, Any] | None:
    """读一份联合清单（找不到就是 `None` —— 不编一张空表）。"""
    wanted = str(joint_id or "")
    for row in read_joints(sessions_dir):
        if str(row.get("joint_id")) == wanted:
            return row
    return None


def member_evidence_facts(sessions_dir: Path, session_id: str) -> dict[str, Any]:
    """单路证据目录能回答的两个事实：目录在不在、会话有没有收口。

    ⚠️ **只有这两件**。会话正在写时 `closed_utc` 也一定缺 —— 单看文件分不出
    “还在进行”与“进程被强杀”。要分得问服务进程（谁还在写这一路会话），
    那条事实在 `ObserveCenter.joint_detail()` 里补，不写进账本（会过期）。
    """
    directory = Path(sessions_dir) / str(session_id or "")
    manifest_path = directory / "manifest.json"
    if not session_id or not manifest_path.is_file():
        return {"session_exists": False, "session_closed": False, "end_reason": ""}
    try:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return {"session_exists": True, "session_closed": False, "end_reason": ""}
    closed = str((manifest or {}).get("closed_utc") or "")
    return {
        "session_exists": True,
        "session_closed": bool(closed),
        "end_reason": str((manifest or {}).get("end_reason") or ""),
    }


#: 一份**没有收口记录**的联合观察，可以怎么解释（MULTIOBS 需求 §2「异常退出后标明中断」）。
#:
#: - `none`：账本有收口记录，这次联合观察是正常结束的；
#: - `running`：账本没收口，但服务进程**还在写**其中某一路 ⇒ 此刻正在进行；
#: - `crashed_after_seal`：账本没收口、所有成员会话都已收口 ⇒ 收尾前进程死了；
#: - `crashed`：账本没收口，还有成员会话没封口 ⇒ 被强杀（现场留在磁盘上）。
INTERRUPTION_KINDS = ("none", "running", "crashed_after_seal", "crashed")


def interruption_kind(row: dict[str, Any], live_session_ids: Iterable[str] = ()) -> str:
    """一次联合观察该怎么说（纯函数；`live_session_ids` 由服务进程给）。"""
    if str(row.get("state") or "") == "closed":
        return "none"
    live = {str(item) for item in live_session_ids if item}
    members = [member for member in (row.get("members") or []) if isinstance(member, dict)]
    if any(str(member.get("session_id") or "") in live for member in members):
        return "running"
    known = [member for member in members if member.get("session_exists")]
    if known and all(bool(member.get("session_closed")) for member in known):
        return "crashed_after_seal"
    return "crashed"


__all__ = [
    "INTERRUPTION_KINDS",
    "KIND_CLOSED",
    "KIND_MEMBER_CLOSED",
    "KIND_MEMBER_OPENED",
    "KIND_OPENED",
    "LEDGER_NAME",
    "MIN_MEMBERS",
    "MEMBER_FIELDS",
    "SCHEMA",
    "JointLedger",
    "interruption_kind",
    "ledger_path",
    "member_evidence_facts",
    "new_joint_id",
    "read_joint",
    "read_joints",
]
