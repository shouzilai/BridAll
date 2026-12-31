"""多目标实时观察的**路由**（**core**，W5 / 2026-09-28）。

页面上的"实时观察"以前只有一条路：参考目标（ESP32）那一套。R4 之后服务同时登记三份
固件（ESP32 示例项目、STM32 裸机、STM32 RT-Thread），它们**各自的设备登记、字典、解码器、
身份规则、能力表都不一样**，所以"观察哪一个"必须是一个**显式选择**，而不是平台替用户猜。

这个模块做的事只有一件：**按 firmware 把 `ObserveSession` 分派出去**。

```text
ObserveCenter
  ├─ sessions[firmware_id]   ← 装配处给的 N 份会话（各带自己的 registry / plugins）
  ├─ select(firmware_id)     ← 页面切目标（**一次只能有一个在握串口**，否则 409）
  ├─ connect/…/identity      ← 全部转给"当前选中的那一份"
  ├─ port_conflict(port)     ← 自动验证的闸门：**逐份**问，不只看当前选中的
  └─ snapshot()              ← 选中那一份的快照 + firmware_id + targets[]
```

四条规矩（每一条都有宿主回归钉着）：

1. **一次连接一个设备，一个中心可以同时挂多路。** 2026-11-15（MULTIOBS-001 / M1）起，
   每一路连接是**该固件会话的一份独立实例**（`ObserveSession.clone()`），最多 `MAX_INSTANCES` 路；
   选择、发送、断开、重连都**显式指定实例**。不带实例号的调用在只有一路连接时照旧可用，
   多路同时连着时如实拒绝并列出候选 —— 平台不替使用者挑一路（否则 A 的命令会发到 B 上）。
   不变的是：**同一个物理口只能有一个 owner**。
2. **不许借用别的固件的字典/解析器。** 每条会话拿到的是**它自己**的插件束；
   center 只做分派，从不把 A 的 registry 交给 B，也从不把 A 的能力表当成 B 的。
   于是 RT-Thread 那一路的 `decode` 如实是 `unsupported`（项目包没给字典），
   页面上显示的是"没装配"，而不是"用裸机的字典解出看着合理的内容"。
3. **闸门必须盖住所有装配。** 每份 `Pipeline` 都拿这个 center 当自己的 `observe`，
   于是"串口被实时观察占着"这条 409 判据对三份固件**同时**成立（以前只有参考那一份有）。
4. **快照向后兼容。** 页面已经在读的键（`state` / `options` / `capabilities` /
   `identity` / `decode` / `commands` / `terminal` …）原样保留 —— 选中的那一份自己产生，
   center 只外加 `firmware_id` 与 `targets[]` 两个键。
"""

from __future__ import annotations

from dataclasses import dataclass, field
from functools import wraps
import threading
import time
from typing import Any, Iterable, Mapping

try:  # 包内 import（`python -m webconsole.server`）
    from .observe import ObserveError, ObserveSession
    from .observe_store import record_connection_failure
    from . import disk_guard
    from . import joint_session
except ImportError:  # 直接跑脚本/测试时的回退
    from observe import ObserveError, ObserveSession  # type: ignore[no-redef]
    from observe_store import record_connection_failure
    import disk_guard  # type: ignore[no-redef]
    import joint_session  # type: ignore[no-redef]

#: 观察目标一行的 JSON 形状版本（页面与 E2E 都读它）。
SCHEMA = 1

#: 同时连接的设备上限（MULTIOBS-001 需求 §3：最多六路）。
#: 服务端**强制**：超限明确拒绝，不隐式挤掉已在跑的那几路。
MAX_INSTANCES = 6

#: 实例号的形状（页面、接口与证据都用它认路）。
INSTANCE_PREFIX = "inst-"


@dataclass(frozen=True)
class ObserveTarget:
    """页面上"实时观察哪一个"的那一行（一个 firmware 一份会话）。

    `capabilities` 是这一路的**会话能力**（`send` / `identity` / `decode` / `evidence`），
    由那一份会话从**它自己的设备登记**投影出来 —— 页面据此逐路禁用按钮，
    而不是拿参考目标的能力去套所有板子。
    """

    firmware_id: str
    label: str
    target_id: str
    device_key: str
    platform: str
    project: str
    note: str = ""
    #: 这一路的能力表（装配处给的能力声明对象；`None` = 没说）。
    capability_table: Any = field(default=None, repr=False, compare=False)


def _lifecycle_action(method):
    @wraps(method)
    def run(self, *args, **kwargs):
        with self._lifecycle_lock:
            return method(self, *args, **kwargs)
    return run


class ObserveCenter:
    """N 份会话 + 一个"当前选中"（core；不 import 任何目标/项目模块）。"""

    def __init__(
        self,
        sessions: Mapping[str, ObserveSession],
        *,
        targets: Iterable[ObserveTarget] = (),
        primary: str = "",
        disk_probe: disk_guard.Probe | None = None,
        clock: Any = None,
        lifecycle_lock: Any = None,
    ) -> None:
        rows = {str(row.firmware_id): row for row in targets}
        table = {str(key): value for key, value in dict(sessions).items()}
        if not table:
            raise ValueError("实时观察至少要登记一份会话（否则页面没有可选项）")
        self._sessions = table
        self._order = tuple(key for key in table)
        self._primary = str(primary or self._order[0])
        if self._primary not in table:
            raise ValueError(
                f"主装配 {self._primary!r} 不在观察会话里；有 {sorted(table)}"
            )
        # 没给 target 行的会话补一行：**用会话自己的事实**填，不编内容
        # （label 退到 firmware_id，能力表退到那一份会话的登记）。
        self._targets: dict[str, ObserveTarget] = {}
        for key, session in table.items():
            row = rows.get(key)
            self._targets[key] = row or ObserveTarget(
                firmware_id=key,
                label=key,
                target_id="",
                device_key="",
                platform=str(getattr(session.plugins, "platform", "") or ""),
                project=str(getattr(session.plugins, "project", "") or ""),
            )
        self._selected = self._primary
        self._lock = threading.RLock()
        self._lifecycle_lock = lifecycle_lock if lifecycle_lock is not None else threading.RLock()
        # ---- 设备实例（MULTIOBS-001 / M1）-------------------------------------
        #: 一次连接 = 一个实例。键是实例号（`inst-1` …），值是**这一路自己的会话**。
        self._instances: dict[str, ObserveSession] = {}
        self._instance_firmware: dict[str, str] = {}
        self._instance_device: dict[str, str] = {}
        self._instance_transparent: dict[str, bool] = {}
        self._instance_seq = 0
        #: 不带实例号的调用默认作用在哪一路（最近一次连接/重连成功的那一路）。
        self._request_view = threading.local()
        self._last_instance = ""
        # ---- 联合清单（MULTIOBS-001 / M2）------------------------------------
        #: 两路以上同时观察时开一份联合清单（只追加的 `joints.jsonl`）。
        self._joints = joint_session.JointLedger(self.sessions_dir)
        self._joint_id = ""
        self._joint_seq = 0
        self._joint_members: list[str] = []
        # ---- 磁盘保护线（需求 §8 D2 v1）------------------------------------
        #: 探针可注入（回归直接喂“剩余多少字节”），默认问真实卷。
        self._clock = clock or time.monotonic
        self._disk = disk_guard.DiskGuard(self.sessions_dir, probe=disk_probe)
        #: 上一次的“停止全部采集”原因（页面要看得见为什么停了）。
        self._disk_stop_reason = ""
        #: 被拒绝的连接尝试（六路上限 / 端口被占 / 磁盘保护线）—— 需求 §8 D1 v1。
        self._rejects: list[dict[str, Any]] = []
        # 连接时身份**没有**唯一匹配 ⇒ 这一条会话按「原始串口模式」工作（用户口径 2026-10-13）。
        # 它只影响**页面怎么说**（“身份未识别，已进入原始串口模式” + 解码/受控用例说“不适用”）：
        # 串口本身照常收字节（raw.bin / io_events.jsonl 都落盘），会话连上之后照样去问身份。
        self._transparent = False

    # ----------------------------------------------------- 连接段（D1 v1）
    def _reject(self, device_key: str, host: str, port: str, reason: str, *, how: str = "connect") -> None:
        """把一次**没走到打开串口**的拒绝也记成连接段（需求 §8 D1 v1）。

        六路上限 / 端口被占 / 磁盘保护线这三类拒绝，都不经过会话的 `_open`，
        而“事后想知道那次为什么没连上”恰恰最需要它们 —— 只留在页面上一秒是不够的。
        """
        self._rejects.append({
            "at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "how": how,
            "device": str(device_key or ""),
            "target": str(host or ""),
            "port": str(port or ""),
            "ok": False,
            "reason": str(reason or ""),
        })
        del self._rejects[:-8]
        self._rejects[-1]["reason"] += record_connection_failure(self.sessions_dir, self._rejects[-1])

    def rejects(self) -> list[dict[str, Any]]:
        """最近几次**被拒绝的连接尝试**（最新的在后）。"""
        with self._lock:
            return [dict(row) for row in self._rejects]

    # ------------------------------------------------------------- 只读属性
    def set_request_view(self, instance_id: str) -> None:
        self._request_view.instance = instance_id

    @property
    def _default_instance(self) -> str:
        wanted = getattr(self._request_view, "instance", "")
        return wanted if wanted in self._instances else self._last_instance

    @_default_instance.setter
    def _default_instance(self, value: str) -> None:
        self._last_instance = value
        self._request_view.instance = value

    @property
    def primary(self) -> str:
        return self._primary

    @property
    def firmware_ids(self) -> tuple[str, ...]:
        return self._order

    @property
    def selected(self) -> str:
        """当前选中的 firmware（页面切目标改的就是它）。"""
        with self._lock:
            return self._selected

    @property
    def transparent(self) -> bool:
        """默认那一路是不是「身份未识别、按原始串口工作」（连接时定的，用户口径 2026-10-13）。"""
        with self._lock:
            instance = self._default_instance
            if instance in self._instances:
                return bool(self._instance_transparent.get(instance, False))
            return bool(self._transparent)

    def session(self, firmware_id: str | None = None) -> ObserveSession:
        """取某一份会话（不给就是当前选中的那一份）。"""
        key = str(firmware_id or "") or self.selected
        try:
            return self._sessions[key]
        except KeyError:
            raise ObserveError(
                f"未登记的观察目标 {key!r}：可用的是 {sorted(self._sessions)}"
            ) from None

    @property
    def sessions_dir(self):
        return self.session().sessions_dir

    @property
    def imports_dir(self):
        return self.session().imports_dir

    @property
    def plugins(self):
        """当前选中那一份的插件束（页面/自述的兜底读法，与以前同名）。"""
        return self.session().plugins

    def capabilities(self) -> dict[str, bool]:
        """当前选中那一份的会话能力（**不**跨固件合并）。"""
        return self.session().capabilities()

    def active_session_id(self) -> str | None:
        """正在写的那一个观察会话号（会话清单用它标出"这一条还在跑"）。

        多路并行时可能同时有多个；这里只取**第一路**的，逐路清单看 `instance_rows()`。
        """
        with self._lock:
            rows = list(self._instances.values())
        for session in rows:
            found = session.active_session_id()
            if found:
                return found
        for key in self._order:
            found = self._sessions[key].active_session_id()
            if found:
                return found
        return None

    # ------------------------------------------------------- 实例（多设备）
    @property
    def instance_ids(self) -> tuple[str, ...]:
        """现在登记着的实例号（含已断开但保留容器的那些）。"""
        with self._lock:
            return tuple(self._instances)

    def holding_instance_ids(self) -> tuple[str, ...]:
        """正握着串口的实例号（六路上限与“动作要指名”都只看这几路）。"""
        with self._lock:
            rows = list(self._instances.items())
        return tuple(
            instance_id
            for instance_id, session in rows
            if bool(session.snapshot().get("holding"))
        )

    def instance_rows(self) -> list[dict[str, Any]]:
        """每一路的现状（`/api/state.observe.instances[]`；页面据此逐路画容器）。

        行里只放**这一路自己的事实**：设备键、口、状态、会话号、计数、能力。
        不在行里替页面算结论（能力来自那一份会话自己，不共用一个表）。
        """
        with self._lock:
            rows = list(self._instances.items())
        out: list[dict[str, Any]] = []
        for instance_id, session in rows:
            snapshot = session.snapshot()
            device = snapshot.get("device") or {}
            part = snapshot.get("session") or {}
            out.append(
                {
                    "instance_id": instance_id,
                    "firmware_id": self._instance_firmware.get(instance_id, ""),
                    "device_key": str(device.get("key") or self._instance_device.get(instance_id, "")),
                    "label": str(device.get("label") or ""),
                    "port": snapshot.get("port"),
                    "state": snapshot.get("state"),
                    "state_label": snapshot.get("state_label"),
                    "detail": snapshot.get("detail"),
                    "holding": bool(snapshot.get("holding")),
                    "session_id": part.get("session_id"),
                    "transparent": bool(self._instance_transparent.get(instance_id, False)),
                    "capabilities": dict(snapshot.get("capabilities") or {}),
                    "rx_bytes": part.get("rx_bytes"),
                    "tx_bytes": part.get("tx_bytes"),
                    "opens": snapshot.get("opens"),
                }
            )
        return out

    def firmware_of(self, instance_id: str) -> str:
        """这一路实例属于哪一份固件（查不到就空串 —— 不猜）。"""
        with self._lock:
            return str(self._instance_firmware.get(str(instance_id or "").strip(), ""))

    def transparent_for(self, instance_id: str | None = None) -> bool:
        """指定那一路是不是「身份未识别、按原始串口工作」（不给就看默认那一路）。"""
        wanted = str(instance_id or "").strip()
        with self._lock:
            if wanted:
                return bool(self._instance_transparent.get(wanted, False))
        return self.transparent

    def resolve(self, instance_id: str | None = None) -> tuple[str, ObserveSession]:
        """一次动作要作用在哪一路（MULTIOBS §3：动作显式指定实例）。

        - 给了实例号：必须是这一路，否则如实拒绝（400）；
        - 没给：只有**一路正在连接**时就是它（旧调用照旧可用）；多路同时连着时
          如实拒绝并列出候选 —— 平台不替使用者挑一路；
        - 一路都未连接：退回“当前选中的那一份固件会话”（旧行为：断开幂等、发送 409）。
        """
        wanted = str(instance_id or "").strip()
        with self._lock:
            if wanted:
                session = self._instances.get(wanted)
                if session is None:
                    raise ObserveError(
                        f"没有实例 {wanted!r}：现在有 {sorted(self._instances) or '（一路都没有）'}",
                        status=400,
                    )
                return wanted, session
            holding = [
                instance_id
                for instance_id, session in self._instances.items()
                if bool(session.snapshot().get("holding"))
            ]
            if len(holding) == 1:
                return holding[0], self._instances[holding[0]]
            if len(holding) > 1:
                raise ObserveError(
                    "现在同时连着 %d 路：请说明要对哪一路操作（instance_id 可选 %s）"
                    % (len(holding), "、".join(holding)),
                    status=409,
                )
            default = self._default_instance
            if default in self._instances:
                return default, self._instances[default]
        return "", self.session()

    # ------------------------------------------------------------- 选择/分派
    def select(self, firmware_id: str) -> dict[str, Any]:
        """切“当前选中的那一份固件”（不带实例号的调用默认落在它的最新实例上）。

        ⚠️ 2026-11-15（MULTIOBS-001 / M1）起**不再**因为“别路握着串口”而拒绝：多路并行
        本身就是目标，切目标只是换个默认指向，一根串口都不动。仍然不变的是端口独占
        —— 同一个口要再连一次会被 `connect()` 拒掉。
        """
        key = str(firmware_id or "")
        if key not in self._sessions:
            raise ObserveError(
                f"未登记的观察目标 {key!r}：可用的是 {sorted(self._sessions)}"
            )
        with self._lock:
            self._selected = key
            # 默认实例跟“这一份固件最近连接的那一路”走；没有就连模板会话（旧行为）。
            mine = [
                instance_id
                for instance_id, firmware in self._instance_firmware.items()
                if firmware == key and instance_id in self._instances
            ]
            holding = [
                instance_id for instance_id in mine
                if bool(self._instances[instance_id].snapshot().get("holding"))
            ]
            self._default_instance = (holding or mine or [""])[-1]
        return self.snapshot()

    # ------------------------------------------------- 磁盘保护线（需求 §8 D2 v1）
    def _disk_session_ids(self) -> list[str]:
        """本次联合会话要看的那几份证据：**正在跑的那几路**的会话号。"""
        with self._lock:
            holding = [self._instances[iid] for iid in self._holding_ids_locked()
                       if iid in self._instances]
        ids: list[str] = []
        for session in holding:
            snapshot = session.snapshot()
            session_id = str((snapshot.get("session") or {}).get("session_id") or "")
            if session_id:
                ids.append(session_id)
        return ids

    def disk_state(self) -> dict[str, Any]:
        """卷剩余空间、证据占用与当前保护线（只读；探针失败就是 `unknown`）。"""
        state = self._disk.state(now=float(self._clock()), session_ids=self._disk_session_ids())
        state["stop_reason"] = self._disk_stop_reason
        return state

    def use_disk_probe(self, probe: disk_guard.Probe | None) -> None:
        """（测试/工具）换掉剩余空间的探针 —— 边界注入用，不改任何别的行为。

        需求 §8 D2 要求保护线能**通过边界注入验证**，而不是真把盘写满；这就是那道接口。
        """
        self._disk = disk_guard.DiskGuard(self.sessions_dir, probe=probe)

    def enforce_disk_guard(self) -> list[dict[str, Any]]:
        """低于停止线就**逐路优雅收尾**（写 `closed_utc`），并把原因留在快照里。

        ⚠️ 只停实时观察采集；已落盘的证据一个字不删（D2：本轮不做自动删除/轮转/压缩）。
        ⚠️ 停完不自动重开：之后的新连接会被 `connect()` 拒绝，直到人腾出空间。
        """
        state = self.disk_state()
        if state.get("level") != disk_guard.LEVEL_STOP:
            return []
        with self._lock:
            if not self._holding_ids_locked():
                return []
        reason = "磁盘剩余空间低于 1 GiB：已停止全部实时观察采集（证据保留）"
        sealed = self.disconnect_all(reason=reason)
        if sealed:
            self._disk_stop_reason = reason
        return sealed

    # ------------------------------------------------------- 逐路切看（M4）
    def focus(self, instance_id: str) -> dict[str, Any]:
        """页面改看哪一路（**只换默认指向**：不连、不断、不碰串口）。

        ⚠️ 只接受**已知**的实例号：凭空编一个号不能说"切成功了"。
        ⚠️ 这一路断没断开不影响切换 —— 断开的容器照样能被看（页面显示它的
        "未连接"与最后那份状态），切过去之后重连就作用于它，这正是逐设备面板要的行为。
        """
        wanted = str(instance_id or "")
        if not wanted:
            raise ObserveError("切看要指名是哪一路（instance_id）", status=400)
        with self._lock:
            if wanted not in self._instances:
                raise ObserveError(
                    f"没有这一路观察 {wanted!r}：现在有 {sorted(self._instances) or '（一路都没有）'}",
                    status=400,
                )
            self._default_instance = wanted
        return self.snapshot()

    @_lifecycle_action
    def connect(
        self,
        device_key: str,
        firmware_id: str | None = None,
        *,
        transparent: bool = False,
        serial: Mapping[str, Any] | None = None,
        identity_reference: Mapping[str, Any] | None = None,
    ) -> dict[str, Any]:
        """连接所选设备；给了 `firmware_id` 就先切到那一路（切换规则同上）。

        ⚠️ **用户口径（2026-10-13）：身份不是连接的前置条件**。
        实时观察只看“这个通信口存在、可用、没被占用”；身份未知 / 零匹配 / 多匹配一律
        照连（`transparent=True`）—— 连上之后会话自己会去问身份（`_start_identity_queries`），
        问不出来就按原始串口收字节（`raw.bin` / `io_events.jsonl` 照旧落盘）。
        要求“先匹配到固件才能连”会把一块**没跑已知固件**的板子变成连都连不上，
        而那时候人要看的就是它到底在吐什么。

        `transparent=True`：不从 `firmware_id` 选链，只按**设备键**挑一条承载这次连接的链
        （挑不出来就如实拒绝：一个设备键都没登记的口不该被连）。
        """
        if transparent:
            host = self._host_for_device(device_key)
            if not host:
                raise ObserveError(
                    f"设备 {device_key!r} 不在任何一条观察链的设备登记里："
                    f"可用的是 {sorted(self._sessions)}",
                    status=409,
                )
        else:
            host = str(firmware_id or "") or self.selected
            if host not in self._sessions:
                raise ObserveError(
                    f"未登记的观察目标 {host!r}：可用的是 {sorted(self._sessions)}"
                )
        key = str(device_key or "").strip().lower()
        # ① 同一设备已经在连着 ⇒ 幂等返回（重复勾选 / 重复点连接不许二次开口、二次发查询）。
        existing = self._holding_for(host, key)
        if existing:
            with self._lock:
                self._selected = host
                self._default_instance = existing
            return dict(self.snapshot())
        # ② 端口独占：任意一路（包括其它实例）握着这个口都不行。
        port = self._port_of(host, key)
        self._check_open(host, key, port)
        instance_id = self._new_instance(host, transparent=transparent, identity_reference=identity_reference)
        try:
            self._instances[instance_id].connect(key, serial=serial)
        except Exception:
            # 开不起来就撤掉：不留下一个空实例把“哪一路”变含糊（证据文件仍由会话自己留下）。
            self._forget_instance(instance_id)
            raise
        with self._lock:
            self._selected = host
            self._default_instance = instance_id
            self._instance_device[instance_id] = key
            # 兼容读法：没有实例时 `transparent` 属性读的是这一份。
            self._transparent = bool(transparent)
            # 第二路出现时开一份联合清单（第一路不算联合 —— 那是单设备观察）。
            self._note_joint_joined(instance_id)
        return dict(self.snapshot())

    def _host_for_device(self, device_key: str) -> str:
        """这个设备键能挂在哪一条链上（身份未知时用它挑“承载这次连接”的那一条）。

        同一个物理设备在**不同链**里用的是同一个键（同一块板的两份构建都登记成 `a`），
        所以“同一个键出现在多条链上”是正常的（它本来就是同一台设备）；
        这里只回答“哪一条链带得动它”：优先当前选中的那一条，否则按登记顺序取第一条。
        一个都答不出来就返回空串（调用方如实拒绝 —— 不猜）。
        """
        key = str(device_key or "").strip().lower()
        if not key:
            return ""
        hosts = [
            chain for chain in self._order
            if any(
                str(spec.key).strip().lower() == key
                for spec in self._sessions[chain].registry.specs()
            )
        ]
        if not hosts:
            return ""
        selected = self.selected
        return selected if selected in hosts else hosts[0]

    @_lifecycle_action
    def disconnect(
        self, *, reason: str = "用户断开", instance_id: str | None = None
    ) -> dict[str, Any]:
        """断开**指定那一路**（不给就在只有一路连接时作用于它；多路同时连着时如实拒绝）。"""
        resolved, session = self.resolve(instance_id)
        # 成员行要在断开**之前**取：断开之后会话快照里就没有设备与会话号了。
        row = self._member_row(resolved) if resolved else {}
        session.disconnect(reason=reason)
        if resolved:
            with self._lock:
                self._note_joint_left(resolved, row, reason=reason)
                # 收掉的正好是页面正在看的那一路、而**别的路还握着口** ⇒ 页面改看还在跑的
                # 那一路。否则屏幕上会写着「未连接」，而实际上另一台设备还在收数据。
                # ⚠️ 只有它一路时保持原样：页面照旧显示「未连接」，重连仍作用于这一份。
                if self._default_instance == resolved:
                    still = [
                        other
                        for other in self._instances
                        if other != resolved
                        and bool(self._instances[other].snapshot().get("holding"))
                    ]
                    if still:
                        self._default_instance = still[0]
        return self.snapshot()

    @_lifecycle_action
    def disconnect_all(self, *, reason: str = "停服") -> list[dict[str, Any]]:
        """把**每一路**都优雅收尾（写 `closed_utc` / `totals`），返回收尾的那几路。

        停服、退出前用它：多路并行时“拦腰砍断”比单路更容易发生，而证据一旦没有
        `closed_utc` 就只能是“中断”而不是“已收口”（需求 §2）。
        单路失败不影响其余几路（逐路 try）。
        """
        with self._lock:
            targets = [(iid, self._member_row(iid)) for iid in self._holding_ids_locked()]
        sealed: list[dict[str, Any]] = []
        for instance_id, row in targets:
            session = self._instances.get(instance_id)
            if session is None:
                continue
            try:
                session.disconnect(reason=reason)
            except ObserveError:  # 已经在断开/已断开：如实跳过，不动其它路
                continue
            with self._lock:
                self._note_joint_left(instance_id, row, reason=reason)
            sealed.append({**row, "reason": reason})
        return sealed

    @_lifecycle_action
    def reconnect(
        self,
        *,
        serial: Mapping[str, Any] | None = None,
        instance_id: str | None = None,
    ) -> dict[str, Any]:
        """重连**指定那一路**（沿用同一会话号，`opens` 递增）。"""
        _instance, session = self.resolve(instance_id)
        if _instance:
            host = self._instance_firmware[_instance]
            key = self._instance_device[_instance]
            port = self._port_of(host, key)
            self._check_open(host, key, port, exclude=_instance)
        session.reconnect(serial=serial)
        if _instance:
            with self._lock:
                self._note_joint_joined(_instance)
        return self.snapshot()

    def serial_settings(self, instance_id: str | None = None) -> dict[str, Any]:
        """那一路生效的串口参数（需求 §6.10；页面与快照都读它）。

        ⚠️ 这是一条**只读**问答：不带实例号时取"默认那一路"（最近连接的那一路），
        不因为多路并行而报歧义 —— 歧义拒绝只属于会动硬件的动作（发送 / 断开 / 重连）。
        """
        wanted = str(instance_id or "").strip()
        if not wanted:
            with self._lock:
                if self._default_instance in self._instances:
                    wanted = self._default_instance
                else:
                    holding = self._holding_ids_locked()
                    wanted = holding[0] if len(holding) == 1 else ""
        session = self._instances.get(wanted) if wanted else None
        if session is not None:
            return session.serial_settings()
        return self.session().serial_settings()

    def send(
        self,
        *,
        mode: str,
        text: str,
        line_ending: object = None,
        instance_id: str | None = None,
        expected_session: str | None = None,
        expected_opens: int | None = None,
    ) -> dict[str, Any]:
        """往**指定那一路**发一条（没有实例号时只在只有一路连接时成立）。"""
        _instance, session = self.resolve(instance_id)
        return session.send(mode=mode, text=text, line_ending=line_ending,
                            expected_session=expected_session, expected_opens=expected_opens)

    def send_keys(
        self, keys: object, backspace: object = None, *, instance_id: str | None = None,
        expected_session: str | None = None,
        expected_opens: int | None = None,
    ) -> dict[str, Any]:
        _instance, session = self.resolve(instance_id)
        return session.send_keys(keys, backspace, expected_session=expected_session, expected_opens=expected_opens)

    def query_identity(self, instance_id: str | None = None) -> dict[str, Any]:
        _instance, session = self.resolve(instance_id)
        return session.query_identity()

    # ----------------------------------------------------------------- 闸门
    def port_conflict(self, port: str) -> str | None:
        """自动验证的闸门：**任何一路**实时观察会话握着这个口都给理由。

        ⚠️ 必须逐路问（现在包含每一个实例），而不是只看默认那一路：别的一路仍可能
        握着同一个口，此时启动自动验证必须照样被拒绝 —— 否则两个 owner 会同时写
        同一个口（MULTIOBS / M1 把这条从“单路”扩到“每一路”）。
        """
        with self._lock:
            sessions = list(self._instances.values()) + [self._sessions[key] for key in self._order]
        for session in sessions:
            reason = session.port_conflict(port)
            if reason:
                return reason
        return None

    def held_ports(self) -> list[tuple[str, str]]:
        """谁握着哪个口（实例号 → 口；只读，页面与测试用它说清当前占用）。"""
        out: list[tuple[str, str]] = []
        with self._lock:
            rows = list(self._instances.items())
        for instance_id, session in rows:
            snapshot = session.snapshot()
            port = str(snapshot.get("port") or "")
            if snapshot.get("holding") and port:
                out.append((instance_id, port))
        if out:
            return out
        # 兼容：有人直接用会话对象连过（不是经由中心的 `connect()`）。
        for key in self._order:
            snapshot = self._sessions[key].snapshot()
            port = str(snapshot.get("port") or "")
            if snapshot.get("holding") and port:
                out.append((key, port))
        return out

    def held_snapshot(self, port: str) -> dict[str, Any] | None:
        """这个口已经被本中心某一路握着时，返回**那一路**的会话快照。"""
        wanted = str(port or "").strip().upper()
        with self._lock:
            sessions = list(self._instances.values()) + [self._sessions[key] for key in self._order]
        for session in sessions:
            snapshot = session.snapshot()
            if not snapshot.get("holding"):
                continue
            if str(snapshot.get("port") or "").strip().upper() == wanted:
                return snapshot
        return None

    # ----------------------------------------------------------------- 快照
    def targets(self) -> list[dict[str, Any]]:
        """页面上可选的那几路（每条链一行，**逐路**带自己的能力与设备）。

        `state` / `port` / `holding` 取**这一条链上最近连接的那一路实例**的事实；
        这一条链还没有实例时退回模板会话（= 未连接）。`instances` 列出这一条链
        现在的实例号，页面据此把"一条链多台同型号设备"逐台画出来。
        """
        out: list[dict[str, Any]] = []
        with self._lock:
            instances = list(self._instances.items())
        for key in self._order:
            row = self._targets[key]
            session = self._sessions[key]
            mine = [
                (instance_id, instance)
                for instance_id, instance in instances
                if self._instance_firmware.get(instance_id, "") == key
            ]
            chosen = next(
                (
                    instance
                    for _instance_id, instance in reversed(mine)
                    if bool(instance.snapshot().get("holding"))
                ),
                mine[-1][1] if mine else session,
            )
            snapshot = chosen.snapshot()
            out.append(
                {
                    "firmware_id": row.firmware_id,
                    "label": row.label,
                    "target_id": row.target_id,
                    "device_key": row.device_key,
                    "platform": row.platform,
                    "project": row.project,
                    "note": row.note,
                    "capabilities": session.capabilities(),
                    "state": snapshot.get("state"),
                    "holding": bool(snapshot.get("holding")),
                    "port": snapshot.get("port"),
                    "devices": list(snapshot.get("options") or []),
                    "instances": [instance_id for instance_id, _instance in mine],
                }
            )
        return out

    def snapshot(self) -> dict[str, Any]:
        """默认那一路的快照 + 选择信息（**所有旧键原样保留**，另加 `instances[]`）。

        只有一路时它与改造前逐字段相同（页面、Hook 与 E2E 不需要改）；
        多路时顶层仍是"默认那一路"，逐路事实在 `instances[]` 里。
        """
        with self._lock:
            key = self._selected
            instance = self._default_instance if self._default_instance in self._instances else ""
            legacy_transparent = bool(self._transparent)
        if instance:
            base = dict(self._instances[instance].snapshot())
            base["firmware_id"] = self._instance_firmware.get(instance, key)
            base["selected"] = key
            base["instance_id"] = instance
            # 「身份未识别、按原始串口工作」只在**真握着串口**时才算（断开之后那条连接不存在了）。
            base["transparent"] = bool(
                self._instance_transparent.get(instance, False) and base.get("holding")
            )
        else:
            base = dict(self.session(key).snapshot())
            base["firmware_id"] = key
            base["selected"] = key
            base["transparent"] = bool(legacy_transparent and base.get("holding"))
        base["schema"] = SCHEMA
        base["targets"] = self.targets()
        base["instances"] = self.instance_rows()
        base["disk"] = self.disk_state()
        # 连接段（需求 §8 D1 v1）：被拒绝的尝试也在里面，带原因。
        base["rejects"] = self.rejects()
        return base

    # ------------------------------------------------------- 实例的内部助手
    def _holding_ids_locked(self) -> list[str]:
        """（持锁调用）正握着串口的实例号。"""
        return [
            instance_id
            for instance_id, session in self._instances.items()
            if bool(session.snapshot().get("holding"))
        ]

    def _holding_for(self, firmware_id: str, device_key: str) -> str:
        """这个设备（在这一条链上）已经在连着的实例号（没有就空串）。"""
        wanted = str(device_key or "").strip().lower()
        with self._lock:
            rows = list(self._instances.items())
        for instance_id, session in rows:
            if self._instance_firmware.get(instance_id, "") != firmware_id:
                continue
            snapshot = session.snapshot()
            if snapshot.get("state") != "connected":
                continue
            device = snapshot.get("device") or {}
            if str(device.get("key") or "").strip().lower() == wanted:
                return instance_id
        return ""

    def _port_of(self, firmware_id: str, device_key: str) -> str:
        """这个设备在这一条链上登记的口（答不出来就空串 —— 不猜）。"""
        spec = self._sessions[firmware_id].registry.get(str(device_key or "").strip().lower())
        return str(getattr(spec, "port", "") or "").strip()

    def _check_open(self, host: str, key: str, port: str, *, exclude: str = "") -> None:
        """连接和重连共用的打开前检查，调用方持有生命周期锁。"""
        holding = [iid for iid in self.holding_instance_ids() if iid != exclude]
        reason = self._port_taken(port, exclude=exclude)
        if not reason and len(holding) >= MAX_INSTANCES:
            reason = (f"已经同时连着 {len(holding)} 路（上限 {MAX_INSTANCES}）："
                      f"先断开其中一路再连新的（当前：{'、'.join(holding)}）")
        if not reason and self.disk_state().get("level") == disk_guard.LEVEL_STOP:
            reason = "卷剩余空间低于 1 GiB：先腾出空间再连（已有证据一个字都不会动）"
        if reason:
            self._reject(key, host, port, reason, how="reconnect" if exclude else "connect")
            raise ObserveError(reason, status=409)

    def _port_taken(self, port: str, *, exclude: str = "") -> str:
        """这个口已经被哪一路占着（是则给一句点名理由；否则空串）。"""
        wanted = str(port or "").strip().upper()
        if not wanted:
            return ""
        for instance_id, held in self.held_ports():
            if instance_id == exclude or str(held or "").strip().upper() != wanted:
                continue
            session = self._instances.get(instance_id) or self._sessions.get(instance_id)
            snapshot = session.snapshot() if session is not None else {}
            device = snapshot.get("device") or {}
            label = str(device.get("label") or instance_id)
            return (
                f"{label}（{held}）已经被实时观察占着（{instance_id}）："
                "同一个串口不能有两个 owner，先断开那一路再连"
            )
        return ""

    def _new_instance(self, firmware_id: str, *, transparent: bool,
                      identity_reference: Mapping[str, Any] | None = None) -> str:
        """按这一条链的会话再造一份空实例。

        装不下时只腾**已经断开的空容器**（证据在磁盘上，不丢）；正在跑的那几路
        一个也不动 —— "超限拒绝、不隐式挤掉已有设备"（需求 §3）。
        """
        with self._lock:
            if len(self._instances) >= MAX_INSTANCES:
                stale = [
                    instance_id
                    for instance_id, session in self._instances.items()
                    if not bool(session.snapshot().get("holding"))
                ]
                if stale:
                    self._forget_instance_locked(stale[0])
            self._instance_seq += 1
            instance_id = f"{INSTANCE_PREFIX}{self._instance_seq}"
            self._instances[instance_id] = self._sessions[firmware_id].clone()
            # 事件带实例号（M2）：同一份固件的两台设备靠它分清楚“哪一路”。
            self._instances[instance_id].attach_instance(
                instance_id, identity_reference=identity_reference, on_interrupted=self._interrupted
            )
            self._instance_firmware[instance_id] = firmware_id
            self._instance_transparent[instance_id] = bool(transparent)
            self._instance_device[instance_id] = ""
        return instance_id

    def _forget_instance_locked(self, instance_id: str) -> None:
        self._instances.pop(instance_id, None)
        self._instance_firmware.pop(instance_id, None)
        self._instance_device.pop(instance_id, None)
        self._instance_transparent.pop(instance_id, None)
        if self._default_instance == instance_id:
            self._default_instance = ""

    def _forget_instance(self, instance_id: str) -> None:
        with self._lock:
            self._forget_instance_locked(instance_id)

    # ------------------------------------------------- 联合清单（M2）
    def joint_sessions(self) -> list[dict[str, Any]]:
        """读回联合清单（只读；`GET /api/observe/joints` 与回看都用它）。

        `interrupted=True` = 这次联合观察**没有收口记录**（进程异常退出，或此刻还在进行）。
        """
        rows = [{**row, "origin": origin}
                for root, origin in ((self.sessions_dir, "local"), (self.imports_dir, "import"))
                if root is not None for row in joint_session.read_joints(root)]
        return sorted(rows, key=lambda row: (row["opened_utc"], row["joint_id"]))

    def joint_detail(self, joint_id: str) -> dict[str, Any] | None:
        """一份联合观察的详情：成员 + 每路证据状态 + **这次到底该怎么解释**。

        ⚠️ “还在进行”与“被强杀”在磁盘上长得一样（正在写的会话也缺 `closed_utc`）——
        只有**本进程**知道自己还在写哪一路。所以这一条事实从实例表拿，
        不写进账本：写进去就会过期，而“过期的事实”比没有更糟。
        """
        row = next((item for item in self.joint_sessions() if item["joint_id"] == joint_id), None)
        if row is None:
            return None
        root = self.imports_dir if row["origin"] == "import" else self.sessions_dir
        with self._lock:
            sessions = list(self._instances.values())
        # ⚠️ “正在写”只看**真握着串口**的那几路：`active_session_id()` 断开之后仍返回
        # 最后那个号（会话清单靠它标"这一条还在跑"），拿它当“活着”会把已收口的
        # 会话说成进行中。
        live: set[str] = set()
        for session in sessions:
            snapshot = session.snapshot()
            if not snapshot.get("holding"):
                continue
            session_id = str((snapshot.get("session") or {}).get("session_id") or "")
            if session_id:
                live.add(session_id)
        members = []
        for member in row.get("members") or []:
            if not isinstance(member, dict):
                continue
            facts = joint_session.member_evidence_facts(
                root, str(member.get("session_id") or "")
            )
            members.append({**member, **facts, "live": str(member.get("session_id") or "") in live})
        detail = {**row, "members": members}
        detail["interruption_kind"] = joint_session.interruption_kind(row, live)
        return detail

    def _member_row(self, instance_id: str) -> dict[str, Any]:
        """这一路进清单的那一行（实例号 / 会话号 / 设备 / 口 / 固件 / 收发字节）。"""
        session = self._instances.get(str(instance_id or ""))
        if session is None:
            return {}
        snapshot = session.snapshot()
        device = snapshot.get("device") or {}
        part = snapshot.get("session") or {}
        return {
            "instance_id": str(instance_id),
            "session_id": str(part.get("session_id") or ""),
            "device_key": str(
                device.get("key") or self._instance_device.get(instance_id, "")
            ),
            "port": str(snapshot.get("port") or ""),
            "firmware_id": self._instance_firmware.get(instance_id, ""),
            "label": str(device.get("label") or ""),
            "opened_utc": str(part.get("started_utc") or ""),
            "rx_bytes": part.get("rx_bytes"),
            "tx_bytes": part.get("tx_bytes"),
        }

    def _note_joint_joined(self, instance_id: str) -> None:
        """（持锁调用）把这一路记进联合清单；第二路出现时才开一份新的。"""
        if instance_id not in self._holding_ids_locked():
            return
        if self._joint_id:
            if instance_id in self._joint_members:
                return
            self._joint_members.append(instance_id)
            self._joints.member_opened(self._joint_id, self._member_row(instance_id))
            return
        holding = self._holding_ids_locked()
        if len(holding) < joint_session.MIN_MEMBERS:
            return
        # 先开清单（第一路当“开启者”），再把其余几路和你这一路补进去 —— 读的人看到的是
        # “这一次联合观察从谁开始、后来又接了谁”。
        others = [iid for iid in holding if iid != instance_id]
        self._joint_seq += 1
        self._joint_id = joint_session.new_joint_id(seq=self._joint_seq)
        self._joint_members = [others[0]]
        self._joints.opened(self._joint_id, self._member_row(others[0]))
        for iid in others[1:]:
            self._joint_members.append(iid)
            self._joints.member_opened(self._joint_id, self._member_row(iid))
        self._joint_members.append(instance_id)
        self._joints.member_opened(self._joint_id, self._member_row(instance_id))

    def _interrupted(self, instance_id: str, last: dict[str, Any], reason: str) -> None:
        """读取线程自行结束时，这一路的后续重连属于新会话。"""
        with self._lock:
            self._note_joint_left(instance_id, {
                "instance_id": instance_id, "session_id": last.get("session_id"),
                "rx_bytes": last.get("rx_bytes"), "tx_bytes": last.get("tx_bytes"),
            }, reason=reason)

    def _note_joint_left(
        self, instance_id: str, row: dict[str, Any], *, reason: str
    ) -> None:
        """（持锁调用）这一路离开联合清单；剩不到两路就收口。"""
        if not self._joint_id or instance_id not in self._joint_members:
            return
        self._joint_members.remove(instance_id)
        self._joints.member_closed(
            self._joint_id, row or self._member_row(instance_id), reason=reason
        )
        if len(self._holding_ids_locked()) >= joint_session.MIN_MEMBERS:
            return
        self._joints.closed(self._joint_id, reason=reason, members=len(self._joint_members))
        self._joint_id = ""
        self._joint_members = []


__all__ = [
    "INSTANCE_PREFIX",
    "MAX_INSTANCES",
    "SCHEMA",
    "ObserveCenter",
    "ObserveTarget",
]
