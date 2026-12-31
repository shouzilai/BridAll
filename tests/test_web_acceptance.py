#!/usr/bin/env python3
"""Web 验收（无硬件、无 pyserial）：首页 / 静态资源 / 三模式 / 历史回放 / 嗅探 / 连接生命周期。

需求 §6.8 / §6.9 / §6.10 / §6.11 的**自动化**那一半：

| 这一条测试盖住 | 怎么盖的 |
| --- | --- |
| 按公开 README 启动后页面能开 | 真起 `ConsoleServer`（随机端口），GET `/`、`/doctor`、`/static/*` |
| 三种模式都在 | 首页 HTML 里三个入口 + 三个工作区都在 |
| 无硬件演示不读仓库外文档 | 演示装配跑的是仓库自带的 `demo/` 合成证据（历史回放那两条） |
| `POST /api/sniff` 有结论 | 候选口为空 ⇒ 202 + 空卡片 + **可操作的说明**（不是 503） |
| 选择 → 连接 → 断开 → 重连 | 卡片引用路径全走一遍（与页面同一条路） |
| 身份未知设备也能先连接 | 静默设备：连上后 `transparent`，理由说得出 |
| 已连接的口不被嗅探抢占 | 连接状态下再嗅探：那个口**没有重开、没有写字节** |
| 只读目标不许跑自动验证 | `/api/run` 被拒，理由点名“策略不允许” |
| 多设备并行（每路一份会话实例） | 同一条链上两路同时连、指名发送只到那一路、六路上限与断开不连坐 |
| 联合清单与停服收尾 | 事件带实例号、成员变化可回放、没有收口记录=中断、停服逐路写 `closed_utc` |

⚠️ 传输是**注入的假串口**（`FakePort` 系）：这台机器上没有硬件、也没有 pyserial，
所以"能连上"这件事必须靠一个可控的内存串口来证明 —— 而**页面与 API 那条路一个字没改**。
"""

from __future__ import annotations

import json
from pathlib import Path
import re
import socket
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
import io
import zipfile

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
CONSOLE_DIR = ROOT / "tools" / "webconsole"
TARGETS_DIR = ROOT / "targets"
for _directory in (str(CONSOLE_DIR), str(ROOT / "tools"), str(TARGETS_DIR)):
    if _directory not in sys.path:
        sys.path.insert(0, _directory)

import bench_config  # noqa: E402
import bench_setup  # noqa: E402
import bench_target  # noqa: E402
import device_registry  # noqa: E402
import fake_target  # noqa: E402
import joint_session  # noqa: E402
import server as console_server  # noqa: E402
import sniff_service  # noqa: E402
import stm32_target  # noqa: E402

FAILURES: list[str] = []


def check(name: str, condition: bool, detail: str = "") -> bool:
    mark = "PASS" if condition else "FAIL"
    print(f"{mark} {name}" + (f"：{detail}" if detail and not condition else ""))
    if not condition:
        FAILURES.append(name)
    return bool(condition)


# --------------------------------------------------------------------- 假传输
IDENTITY_LINE = b"@PWINFO project=stm32f103-demo build_id=0x1234abcd\r\n"
PORT_ANSWERS = "socket://127.0.0.1:8775"
PORT_SILENT = "socket://127.0.0.1:8776"
#: **系统枚举到、台架里没点名**的口 —— 走“通用串口”那条路（需求 §6.11/§6.12）。
PORT_GENERIC = "socket://127.0.0.1:8799"


class RespondingPort(fake_target.FakePort):
    """会（或不会）答身份的内存串口：`write` 出去的查询拿回一行 `@PWINFO`。"""

    def __init__(self, name: str, baud: int, reply: bytes = b"") -> None:
        super().__init__(name, baud)
        self._reply = bytes(reply)
        self.writes: list[bytes] = []

    def write(self, data) -> int:
        payload = bytes(data)
        self.writes.append(payload)
        count = super().write(payload)
        if self._reply and b"@PWINFO" in payload:
            self.feed(self._reply)
        return count


class FakeTransport:
    """四件传输实现（打开 / 占用探测 / 受控一问一答 / **系统串口枚举**），全部在内存里。"""

    def __init__(self, answers: dict[str, bytes], *, enumerated: tuple[str, ...] = ()) -> None:
        self.answers = dict(answers)
        self.enumerated = tuple(enumerated)
        self.opened: list[str] = []
        self.handles: dict[str, RespondingPort] = {}
        self.probes: list[str] = []
        self.exchanges: list[str] = []

    def port_factory(self, name: str, baud: int):
        self.opened.append(str(name))
        handle = RespondingPort(str(name), int(baud), self.answers.get(str(name), b""))
        self.handles[str(name)] = handle
        return handle

    def port_probe(self, name: str) -> str:
        self.probes.append(str(name))
        # 枚举得到的口都当“空闲”：这是替身的声明，不是对真机的断言。
        if str(name) in self.answers or str(name) in self.enumerated:
            return device_registry.ACCESS_FREE
        return device_registry.ACCESS_UNKNOWN

    def exchange(self, name, baud, payload, max_bytes, wait_s) -> bytes:
        del baud, payload, max_bytes, wait_s
        self.exchanges.append(str(name))
        return self.answers.get(str(name), b"")

    def list_ports(self) -> tuple[tuple[str, str], ...]:
        return tuple((port, f"假串口 {index}") for index, port in enumerate(self.enumerated))

    def as_transport(self) -> bench_target.Transport:
        return bench_target.Transport(
            port_factory=self.port_factory,
            port_probe=self.port_probe,
            exchange=self.exchange,
            list_ports=self.list_ports,
            note="注入的假串口（无硬件验收）",
            label="测试假串口",
        )


# --------------------------------------------------------------------- 服务
class Running:
    """把服务跑在随机端口上，并给一个**绕开本机代理**的 HTTP 客户端。"""

    def __init__(self, assembled) -> None:
        self.server = console_server.ConsoleServer(
            ("127.0.0.1", 0),
            console_server.ConsoleHandler,
            assembled.runners,
            assembled.observe,
            platform=assembled.platform_facts,
            catalog=assembled.catalog,
            sniff=assembled.sniff,
            assembly=assembled,
        )
        self.port = int(self.server.server_address[1])
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

    def close(self) -> None:
        try:
            self.server.shutdown()
        except Exception:  # noqa: BLE001 - 关不掉不影响结论（进程会结束）
            pass
        try:
            self.server.server_close()
        except Exception:  # noqa: BLE001
            pass

    def call(self, method: str, path: str, body: dict | None = None) -> tuple[int, dict]:
        request = urllib.request.Request(
            f"http://127.0.0.1:{self.port}{path}",
            data=None if body is None else json.dumps(body).encode("utf-8"),
            method=method,
            headers={"Content-Type": "application/json"},
        )
        try:
            with self.opener.open(request, timeout=30) as response:
                raw = response.read().decode("utf-8", "replace")
                return response.status, (json.loads(raw) if raw.strip().startswith(("{", "[")) else {"text": raw})
        except urllib.error.HTTPError as error:
            raw = error.read().decode("utf-8", "replace")
            try:
                return error.code, json.loads(raw or "{}")
            except json.JSONDecodeError:
                return error.code, {"error": raw[:200]}

    def text(self, path: str) -> tuple[int, str]:
        status, payload = self.call("GET", path)
        return status, str(payload.get("text") or "")


def wait_for(predicate, *, seconds: float = 8.0) -> bool:
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(0.2)
    return False


# --------------------------------------------------------------------- 用例
def check_demo_pages() -> None:
    """演示装配：页面 / 静态资源 / 三模式 / 历史回放（需求 §6.8、§6.9）。"""
    print("\n[1] 演示装配：页面、静态资源、三种模式、历史回放")
    console_server.use_demo_data(True)
    assembled = console_server.build_demo_assembly()
    running = Running(assembled)
    try:
        check("装配自检为空", not assembled.problems(), str(assembled.problems()))
        status, payload = running.call("GET", "/api/state")
        check("GET /api/state = 200", status == 200, str(status))
        check("状态里有装配", bool(payload.get("assemblies")), json.dumps(payload.get("assemblies"), ensure_ascii=False)[:120])

        status, html = running.text("/")
        check("GET / = 200", status == 200, str(status))
        for name in ("自动验证", "实时观察", "离线诊断"):
            check(f"首页有「{name}」入口", name in html)
        for pane in ("logWorkspace", "autoPanel", "offlinePanel"):
            check(f"首页有 {pane} 工作区", pane in html)

        for asset in ("/static/app.js", "/static/style.css", "/static/index.html"):
            status, text = running.text(asset)
            check(f"GET {asset} = 200 且有内容", status == 200 and len(text) > 100, f"{status}/{len(text)}")

        status, doctor = running.text("/doctor")
        check("GET /doctor = 200", status == 200 and "体检" in doctor, str(status))

        status, payload = running.call("GET", "/api/runs")
        runs = payload.get("runs") or payload.get("items") or []
        ids = [str(row.get("run_id") or row.get("id") or "") for row in runs] if isinstance(runs, list) else []
        check("历史 run 列表里有演示 run", any("20260101-120000-demo-demo" in rid for rid in ids), str(ids)[:200])
        demo_id = next((rid for rid in ids if "20260101-120000-demo-demo" in rid), "")
        if demo_id:
            status, detail = running.call("GET", f"/api/runs/{demo_id}")
            check("演示 run 详情可读", status == 200, str(status))
        status, sessions = running.call("GET", "/api/observe/sessions")
        rows = sessions.get("sessions") or []
        check(
            "会话列表里有演示会话",
            any("20260101-120500-live-fake" in str(row.get("session_id") or "") for row in rows),
            str(rows)[:200],
        )
    finally:
        running.close()
    console_server.use_demo_data(False)


def live_route(observe):
    return {"instance_id": observe["instance_id"], "view_mode": "live",
            "session_id": observe["session"]["session_id"], "opens": observe["session"]["opens"]}


def check_serial_fault_recovery() -> None:
    """模拟长时间持有后的静默、驱动读失败、释放失败与显式恢复。"""
    from unittest.mock import patch
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        bench_setup.install_from(root=root, environ={})
        fake = FakeTransport({}, enumerated=(PORT_GENERIC,))
        assembly = console_server.build_live_assembly(
            root / "runs", sessions_dir=root / "ses", imports_dir=root / "imp",
            transport=fake.as_transport(), sniff_dir=root / "sniff",
        )
        running = Running(assembly)
        def post(action, body):
            return running.call("POST", "/api/observe/" + action, body)
        def sniff():
            return running.call("POST", "/api/sniff", {})[1]["sniff"]["cards"][0]
        try:
            card = sniff()
            connect = {"device": {"port": card["port"], "scan_seq": card["scan_seq"]}}
            obs = post("connect", connect)[1]["observe"]
            iid = obs["instance_id"]
            route = {"instance_id": iid}
            session = assembly.observe.resolve(iid)[1]
            handle = fake.handles[PORT_GENERIC]
            path = root / "ses" / obs["session"]["session_id"]
            count = len(fake.exchanges)
            held = sniff()
            record = held["observation"]
            check("已持有的静默口不报空闲、未探不报无响应",
                  record["access"] == "busy" and record["held_by_observe"] and record["outcome"] == "skipped"
                  and held["available"] and not record["tx_hex"] and len(fake.exchanges) == count)
            handle.feed(bytes([0, 255, 0]))
            check("二进制到达不导致主动重开或额外发包",
                  wait_for(lambda: (path / "raw.bin").stat().st_size == 3)
                  and not handle.writes and handle.opened == 1)
            error = PermissionError(13, "GetOverlappedResult failed", None, 5)
            with patch.object(handle, "read", side_effect=error):
                check("读取异常后释放，关闭会话并保留原始错误",
                      wait_for(lambda: session.snapshot()["state"] != "connected" and (path / "manifest.json").exists()
                               and session.snapshot()["last"] is not None)
                      and session.snapshot()["state"] == "read_failed" and handle.closed == 1
                      and not assembly.observe.held_ports())
            events = [json.loads(l) for l in (path / "io_events.jsonl").read_text("utf8").splitlines()]
            manifest = json.loads((path / "manifest.json").read_text("utf8"))
            check("磁盘证据能区分驱动读取异常与实际拔线",
                  "GetOverlappedResult" in str(manifest.get("end_reason"))
                  and any(e["kind"] == "read_failed" and e["error_type"] == "PermissionError"
                          and e.get("winerror") == getattr(error, "winerror", None)
                          and e["opens"] == 1 and e["port"] == PORT_GENERIC for e in events))
            recovered = post("reconnect", route)[1]["observe"]
            check("手工恢复开启独立会话", recovered["session"]["session_id"] != obs["session"]["session_id"])
            current = fake.handles[PORT_GENERIC]
            with patch.object(current, "close", side_effect=OSError("close failed")):
                status, _ = post("disconnect", route)
                check("关闭失败保留所有权和自动验证互斥", status == 503 and session.snapshot()["holding"]
                      and session.snapshot()["state"] == "release_failed"
                      and assembly.observe.port_conflict(PORT_GENERIC))
                check("未确认释放不发送也不重开", post("send", {**live_route(recovered), "text": "x"})[0] == 409
                      and post("reconnect", route)[0] == 409 and fake.handles[PORT_GENERIC] is current)
            check("重试断开后才释放", post("disconnect", route)[0] == 200
                  and current.closed == 1 and not assembly.observe.port_conflict(PORT_GENERIC))
            status, reply = post("reconnect", route)
            handle = fake.handles[PORT_GENERIC]
            handle.is_open = True
            with patch.object(handle, "read", side_effect=PermissionError("read error")):
                check("读取与关闭连续失败时仍保留句柄", status == 202
                      and wait_for(lambda: session.snapshot()["state"] == "release_failed")
                      and assembly.observe.port_conflict(PORT_GENERIC))
            handle.is_open = False
            check("显式重试后结束故障会话", post("disconnect", route)[0] == 200
                  and not assembly.observe.held_ports())
            with patch.object(RespondingPort, "open", side_effect=PermissionError("cannot open")):
                failed = post("reconnect", route)[1]["observe"]
            ledger = root / "ses" / "connection_failures.jsonl"
            check("未能打开也能按端口追溯失败，不创建成功会话",
                  failed["state"] == "open_failed" and not failed["session"]
                  and ledger.exists() and "cannot open" in ledger.read_text("utf8"))
        finally:
            assembly.observe.disconnect_all()
            running.close()


def check_live_without_bench() -> None:
    """**零配置路径**（没有 `bench.local.json`、没有任何 Adapter）：系统枚举到的口就能用（需求 §6.10/§6.11）。"""
    print("\n[2] 零配置：只靠系统串口枚举也能选、连、收发")
    # ⚠️ `environ={}`：这一条测的是"这台机器**什么都没配**"。台架层取值梯子的第二级是
    #    环境变量，而它**不受台架文件影响** —— 不把它固定成空的话，一台按文档配好的机器
    #    （例如设了 `PW_*`）会把真实串口漏进来，于是下面的「台架一格都没填」变红。
    #    `environ=` 就是台架层为这件事留的口子（传了就只认那一份）。
    bench_setup.install_from(root=Path(tempfile.mkdtemp()), environ={})
    work = Path(tempfile.mkdtemp())
    fake = FakeTransport({}, enumerated=(PORT_GENERIC,))
    assembled = console_server.build_live_assembly(
        work / "runs",
        sessions_dir=work / "ses",
        imports_dir=work / "imp",
        transport=fake.as_transport(),
        sniff_dir=work / "sniff",
    )
    running = Running(assembled)
    try:
        check("装配自检为空", not assembled.problems(), str(assembled.problems()))
        status, payload = running.call("GET", "/api/state")
        check("GET /api/state = 200", status == 200, str(status))
        ports = [str(spec.port) for row in assembled.assemblies for spec in row.pipeline.devices.specs()]
        # ⚠️ 条数 = **随仓库发布的参考观察链**各一条（stm32 / esp32 / telink）。
        #    这是一条金丝雀：加了参考目标就必须跟着改这里，免得"多了一条链"没人发现。
        check("台架一格都没填", ports == ["", "", ""], str(ports))

        status, payload = running.call("POST", "/api/sniff", {})
        check("POST /api/sniff = 202（不是 503）", status == 202, str(status))
        sniff = payload.get("sniff") or {}
        cards = list(sniff.get("cards") or [])
        check("系统枚举到的口出现在卡片里", [str(card.get("port")) for card in cards] == [PORT_GENERIC],
              json.dumps([card.get("port") for card in cards], ensure_ascii=False))
        notes = " ".join(str(item) for item in (sniff.get("notes") or ()))
        check("说明里讲了候选口来自哪儿（系统枚举 + 台架）",
              "系统串口枚举" in notes and "台架" in notes, notes[:200])

        # 未适配、身份未知的串口 ⇒ 通用设备：能连、能发、能收（需求 §6.12）。
        card = cards[0] if cards else {}
        reference = {"scan_seq": card.get("scan_seq"), "port": card.get("port")}
        status, payload = running.call("POST", "/api/observe/connect", {"device": reference})
        check("通用串口能连上（无需 Adapter）", status == 202, f"{status} {payload}")
        observe = payload.get("observe") or {}
        check("连上且保持通用串口模式",
              str(observe.get("state")) == "connected" and bool(observe.get("transparent")),
              json.dumps({k: observe.get(k) for k in ("state", "transparent")}, ensure_ascii=False))
        check("身份查询失败不阻止连接", bool(str(observe.get("transparent_reason") or "")),
              str(observe.get("transparent_reason")))

        status, payload = running.call("POST", "/api/observe/send",
                                       {**live_route(observe), "mode": "text", "text": "hello", "line_ending": "crlf"})
        check("能往通用串口发（202/200）", status in (200, 202), f"{status} {payload}")
        handle = fake.handles.get(PORT_GENERIC)
        check("发出去的字节真的到了那个口",
              bool(handle) and any(b"hello" in chunk for chunk in handle.writes),
              str(getattr(handle, "writes", None)))

        # 快捷命令必须绑定当前连接段，既不能走默认实例，也不能改变手输 HEX 语义。
        sid = observe["session"]["session_id"]
        quick = {"mode": "quick", "session_id": sid, "instance_id": observe["instance_id"],
                 "view_mode": "live", "opens": observe["session"]["opens"],
                 "command": {"name": "测试", "mode": "text", "content": "测", "line_ending": "none"}}
        endpoint = "/api/observe/send"
        before = len(handle.writes)
        bad_requests = [dict(quick, **patch) for patch in (
            {"session_id": "stale"}, {"opens": True}, {"instance_id": " "},
            {"view_mode": "offline"}, {"instance_id": ""}, {"command": None})]
        bad_requests.extend({k: v for k, v in quick.items() if k != key} for key in quick)
        bad_requests.extend(dict(quick, command=dict(quick["command"], **patch)) for patch in (
            {"name": " "}, {"mode": "unknown"}, {"line_ending": "auto"}, {"content": "a\nb"},
            {"content": "F", "mode": "hex"}, {"content": "GG", "mode": "hex"}, {"extra": 4}))
        statuses = [running.call("POST", endpoint, data)[0] for data in bad_requests]
        check("无效快捷请求整条拒绝", all(s in (400, 409) for s in statuses)
              and len(handle.writes) == before, str(statuses))
        for mode, content, body in [("text", " 测 ", " 测 ".encode()), ("hex", "0x55 AA 00 0D", b"\x55\xaa\0\r")]:
            for ending, suffix in [("none", b""), ("cr", b"\r"), ("lf", b"\n"), ("crlf", b"\r\n")]:
                cmd = dict(quick["command"], mode=mode, content=content, line_ending=ending)
                status, reply = running.call("POST", endpoint, dict(quick, command=cmd))
                check(f"快捷 {mode}/{ending} 实际字节", status == 202 and handle.writes[-1] == body + suffix,
                      str(reply)[:180])
        timeline = work / "ses" / sid / "io_events.jsonl"
        events = [json.loads(line) for line in timeline.read_text(encoding="utf-8").splitlines()]
        tx = [e for e in events if e.get("source") == "quick_command"]
        check("快捷发送保留实际字节与当时名称", len(tx) == 8 and tx[-1]["quick"] == {
            "name": "测试", "mode": "hex", "line_ending": "crlf"} and
            [bytes.fromhex(e["bytes_hex"]) for e in tx] == handle.writes[before:], str(tx[-1:]))
        from unittest.mock import patch
        session = assembled.observe.resolve(quick["instance_id"])[1]
        context = {k: quick[k] for k in ("instance_id", "view_mode", "session_id", "opens")}
        inputs = [(endpoint, dict(context, mode="hex", text="41 42 43")),
                  (endpoint, dict(context, mode="text", text="ABC", line_ending="lf")),
                  ("/api/observe/keys", dict(context, keys=[{"key": "A"}, {"key": "B"}]))]
        for path, body in inputs:
            for invalid in (None, False, 0, "1"):
                bad = dict(body, opens=invalid)
                if invalid is None:
                    del bad["opens"]
                with patch.object(handle, "write") as writer:
                    check("缺少连接次数或无效不得写入", running.call("POST", path, bad)[0] == 409
                          and not writer.called)
            with patch.object(handle, "write", return_value=1):
                status, _ = running.call("POST", path, body)
                last = json.loads(timeline.read_text(encoding="utf8").splitlines()[-1])
                check("手输短写只记录前缀", status == 502 and last["length"] == 1
                      and last["bytes_hex"] == "41")
            with patch.object(handle, "write", return_value=0):
                size = timeline.stat().st_size
                check("零写入不能产生发送记录", running.call("POST", path, body)[0] == 502
                      and timeline.stat().st_size == size)
            with patch.object(session._store, "write_tx", side_effect=OSError("disk")):
                status, reply = running.call("POST", path, body)
                check("手输证据失败必须明确已写入", status == 502 and "已写入" in reply.get("error", ""))
        with patch.object(handle, "flush", side_effect=OSError("flush")):
            status, reply = running.call("POST", endpoint, inputs[0][1])
            last = json.loads(timeline.read_text(encoding="utf8").splitlines()[-1])
            check("驱动已写入而刷新失败，保留写入事实并报告未知", status == 502
                  and "未知" in reply["error"] and last["bytes_hex"] == "41 42 43")
        count = len(handle.writes)
        with patch.object(handle, "write", return_value=1):
            status, _ = running.call("POST", endpoint, quick)
            last = [json.loads(line) for line in timeline.read_text(encoding="utf8").splitlines()
                    if '"quick_command"' in line][-1]
            check("部分写入仅记录实际部分，返回失败", status == 502 and last["length"] == 1
                  and last["bytes_hex"] == "E6" and last["quick"]["requested_length"] == 3)
        with patch.object(session._store, "write_tx", side_effect=OSError("disk")):
            status, reply = running.call("POST", endpoint, quick)
            check("写入后证据失败不伪报成功", status == 502 and "证据" in reply.get("error", "")
                  and len(handle.writes) == count + 1)
        running.call("POST", "/api/observe/reconnect", {"instance_id": quick["instance_id"]})
        status, _ = running.call("POST", endpoint, quick)
        check("同一会话重连后拒绝旧连接段", status == 409, str(status))
        reopened = fake.handles[PORT_GENERIC]
        for path, body in inputs:
            with patch.object(reopened, "write") as writer:
                check("旧手输请求不能跨重连", running.call("POST", path, body)[0] == 409 and not writer.called)
        with patch.object(session, "_emit") as emit:
            with patch.object(session._store, "write_rx", side_effect=OSError("disk")):
                session._on_rx(reopened, b"lost\n")
            session._on_rx(reopened, b"later\n")
            check("落盘失败停止本路，不再发布无证据行", not session.snapshot()["holding"]
                  and "证据" in session.snapshot()["detail"]
                  and not any(c.args[0] in ("term", "raw") for c in emit.call_args_list))
        status, reply = running.call("POST", "/api/observe/reconnect", {"instance_id": quick["instance_id"]})
        check("证据中断后手动重连新建会话", status == 202 and reply["observe"]["session"]["session_id"] != sid)

        status, payload = running.call("POST", "/api/observe/disconnect", {})
        check("通用串口能断开", status == 200, str(status))
        status, payload = running.call("POST", "/api/observe/reconnect", {})
        check("通用串口能重连",
              status == 202 and str((payload.get("observe") or {}).get("state")) == "connected",
              str((payload.get("observe") or {}).get("state")))
        # 需求 §8 D1 v1：重连是**新的一段**，段里标明是重连（断开重连会新开会话，
        # 所以这里只核 `how` 与成功/失败，不要求会话号不变）。
        again = (payload.get("observe") or {}).get("segments") or []
        check(
            "连接段：重连记成新的一段（how=reconnect）",
            len(again) >= 2
            and again[-1].get("ok") is True
            and again[-1].get("how") == "reconnect",
            json.dumps(again[-1:], ensure_ascii=False)[:200],
        )
    finally:
        running.close()


def check_partial_utf8() -> None:
    """跨空读的未完成字符不得被提前消费；无效字节和最终截断仍可见。"""
    from observe import ObserveSession
    from pipeline import _LineCollector

    for name, chunks, expected in (
        ("跨段中文", [b"\xe8\xb0", b"\x83\xe8", b"\xaf\x95\n"], [("调", False), ("试", True)]),
        ("四字节", [b"a\xf0", b"\x9f", b"\x8c", b"\x8d\n"], [("a", False), ("🌍", True)]),
        ("非法字节", [b"\xff\xe8", b"x\n"], [("�", False), ("�x", True)]),
        ("换行截断", [b"\xe8\xb0", b"\n"], [("�", False)]),
        ("断开截断", [b"a\xe8\xb0"], [("a", False), ("�", True)]),
    ):
        live, run, decoded = [], [], []

        def emit(kind, **event):
            if kind == "raw":
                live.append((event["line"], event["continuation"]))

        session = ObserveSession(emit=emit)
        port = session._port = object()
        collector = _LineCollector(lambda line, continuation: run.append((line, continuation)),
                                   lambda _: None, lambda line: decoded.append(line) or line)
        for chunk in chunks:
            session._on_rx(port, chunk)
            collector.feed(chunk)
            session._last_rx_mono = collector._last_rx_mono = time.monotonic() - 1
            for _ in range(2):
                session._flush_idle_tail(port)
                collector.idle_flush()
        session._flush_lines()
        collector.flush()
        check(f"半行 UTF-8 · {name}", live == run == expected and decoded == [b"".join(chunks)],
              f"{live=} {run=} {decoded=}" if live != expected or run != expected else "")


def check_interactive_idle() -> None:
    """按输入、普通接收、换路和慢串口分别推进空读，不依赖系统调度速度。"""
    from unittest.mock import patch
    from observe import OBSERVE_CONNECTED, ObserveSession

    def sample(action, *, elapsed=0.005, baud=115200, idle=0.012):
        seen = []
        def emit(kind, **event):
            if kind == "raw":
                seen.append(event["line"])

        port = fake_target.FakePort("memory", baud)
        session = ObserveSession(emit=emit, baud=baud)
        session._port, session._state = port, OBSERVE_CONNECTED
        with patch("observe.time.monotonic", return_value=10.0) as clock:
            if action == "keys":
                session.send_keys([{"key": "Enter"}])
            elif action == "text":
                session.send(mode="text", text="help")
            elif action == "test":
                session._write_tx(b"test", source="live_test", display="test")
            elif action == "reset":
                session.send_keys([{"key": "Enter"}])
                session._flush_lines()
            clock.return_value = 10.0 + elapsed
            session._on_rx(port, b"prompt")
            clock.return_value += idle
            session._flush_idle_tail(port)
            session._flush_idle_tail(port)
        return seen

    check("终端和命令框的短回应一次空读后可见且不重复",
          sample("keys") == sample("text") == ["prompt"])
    check("普通日志、受控命令、过期输入及新连接沿用普通等待",
          sample(None) == sample("test") == sample("keys", elapsed=1) == sample("reset") == []
          and sample(None, idle=0.035) == ["prompt"])
    check("短等待不早于读周期，慢串口保留字符传输时间",
          sample("keys", idle=0.005) == sample("keys", baud=1200, idle=0.04) == []
          and sample("keys", baud=1200, idle=0.18) == ["prompt"])


def check_live_lifecycle() -> None:
    """普通模式（配了候选口）：嗅探 → 连接 → 身份 → 断开 → 重连 + 不抢占。"""
    print("\n[3] 普通模式（有候选口）：嗅探 / 连接 / 身份 / 断开 / 重连 / 不抢占")
    work = Path(tempfile.mkdtemp())
    bench_file = work / "bench.local.json"
    bench_file.write_text(
        json.dumps(
            {
                "schema": 1,
                "tools": {},
                "projects": {},
                "devices": {
                    "stm32a": {"port": PORT_ANSWERS},
                    "esp32a": {"port": PORT_SILENT},
                },
            }
        ),
        encoding="utf-8",
    )
    # ⚠️ `environ={}`：同 [2] —— 台架层取值梯子里环境变量**不受台架文件影响**，
    #    不固定的话开发机上的 `PW_*`（真实串口）会漏进这些合成台架里。
    bench_setup.install_from(cli_path=str(bench_file), environ={})
    fake = FakeTransport(
        {PORT_ANSWERS: IDENTITY_LINE, PORT_SILENT: b""},
        # 第三个口**台架没点名**、只在系统枚举里 —— 走“通用串口”那条路（需求 §6.11）。
        enumerated=(PORT_GENERIC,),
    )
    assembled = console_server.build_live_assembly(
        work / "runs",
        sessions_dir=work / "ses",
        imports_dir=work / "imp",
        transport=fake.as_transport(),
        sniff_dir=work / "sniff",
    )
    running = Running(assembled)
    try:
        check("装配自检为空", not assembled.problems(), str(assembled.problems()))

        # ---- 嗅探：台架两个口 + 系统枚举到的第三个口
        status, payload = running.call("POST", "/api/sniff", {})
        check("POST /api/sniff = 202", status == 202, str(status))
        cards = (payload.get("sniff") or {}).get("cards") or []
        found = [str(card.get("port")) for card in cards]
        check("候选口 = 台架两个 + 系统枚举一个（合并去重）",
              sorted(found) == sorted([PORT_ANSWERS, PORT_SILENT, PORT_GENERIC]), json.dumps(found, ensure_ascii=False))
        by_port = {str(card.get("port")): card for card in cards}
        answered = by_port.get(PORT_ANSWERS) or {}
        silent = by_port.get(PORT_SILENT) or {}
        check("会答身份的那张卡：身份已确认", str(answered.get("identity_state")) == "confirmed",
              str(answered.get("identity_state")))
        fields = ((answered.get("observation") or {}).get("identity_fields")) or {}
        check("卡片上写出了设备自报的身份",
              fields.get("project") == "stm32f103-demo" and fields.get("build_id") == "0x1234abcd",
              json.dumps(fields, ensure_ascii=False))
        check("只读嗅探只发了一条查询",
              str((answered.get("observation") or {}).get("tx_hex") or "").startswith("40 50 57 49 4E 46 4F"),
              str((answered.get("observation") or {}).get("tx_hex")))
        check("静默那张卡：没问到身份但仍在册", str(silent.get("identity_state")) == "unknown",
              str(silent.get("identity_state")))
        check("嗅探只碰候选口", sorted(set(fake.exchanges)) == sorted([PORT_ANSWERS, PORT_SILENT, PORT_GENERIC]),
              str(fake.exchanges))

        ref_answered = {"scan_seq": answered.get("scan_seq"), "port": PORT_ANSWERS}
        ref_silent = {"scan_seq": silent.get("scan_seq"), "port": PORT_SILENT}

        # ---- 身份未知的设备：**先连接**（不被拒）
        status, payload = running.call("POST", "/api/observe/connect", {"device": ref_silent})
        check("连接静默设备 = 202（身份未知也放行）", status == 202, str(status))
        observe = payload.get("observe") or {}
        check("静默设备连上了", str(observe.get("state")) == "connected", str(observe.get("state")))
        check("静默设备走原始串口模式并说得出理由",
              bool(observe.get("transparent")) and bool(observe.get("transparent_reason")),
              json.dumps({k: observe.get(k) for k in ("transparent", "transparent_reason")}, ensure_ascii=False))
        status, payload = running.call("POST", "/api/observe/disconnect", {"reason": "测试：换设备"})
        check("断开 = 200", status == 200, str(status))

        # ---- 已连接的口：嗅探**不抢占**
        status, payload = running.call("POST", "/api/observe/connect", {"device": ref_answered})
        check("连接会答身份的卡片 = 202", status == 202, str(status))
        answered_status = payload.get("observe") or {}
        check("连上了", str(answered_status.get("state")) == "connected", str(answered_status.get("state")))

        fake.exchanges.clear()
        status, payload = running.call("POST", "/api/sniff", {})
        held = next(
            (card for card in ((payload.get("sniff") or {}).get("cards") or [])
             if str(card.get("port")) == PORT_ANSWERS),
            None,
        )
        reason = str(((held or {}).get("observation") or {}).get("reason") or "")
        tx = str(((held or {}).get("observation") or {}).get("tx_hex") or "")
        check("嗅探没有重开已连接的口", held is not None and "未重复打开" in reason, reason)
        check("嗅探没有向已连接的口写字节", tx == "", tx)
        # ⚠️ 只要求**被占着的那个口**没被重新问过：另一个口（没被占）本来就该照常嗅。
        check("嗅探没有重新打开被占着的口", PORT_ANSWERS not in fake.exchanges, str(fake.exchanges))

        # ---- 身份：**连上之后**会话自己去问
        got_identity = wait_for(
            lambda: str(
                ((running.call("GET", "/api/state")[1].get("observe") or {}).get("identity") or {}).get("state")
            ) == "ok"
        )
        state = running.call("GET", "/api/state")[1].get("observe") or {}
        check("连上后身份查询拿到结果", got_identity, str((state.get("identity") or {}).get("state")))
        check("身份字段解析正确",
              ((state.get("identity") or {}).get("fields") or {}).get("project") == "stm32f103-demo",
              json.dumps((state.get("identity") or {}).get("fields"), ensure_ascii=False))

        # ---- 断开 / 重连
        status, payload = running.call("POST", "/api/observe/disconnect", {})
        check("断开 = 200 且回到未连接", status == 200 and str((payload.get("observe") or {}).get("state")) != "connected",
              str((payload.get("observe") or {}).get("state")))
        status, payload = running.call("POST", "/api/observe/reconnect", {})
        check("重连 = 202 且又连上了",
              status == 202 and str((payload.get("observe") or {}).get("state")) == "connected",
              str((payload.get("observe") or {}).get("state")))

        # ---- 只读目标不许跑自动验证
        status, payload = running.call(
            "POST", "/api/run", {"target": "stm32f103", "firmware": "stm32f103/default", "suite": ""}
        )
        check("只读目标上 /api/run 被拒", status >= 400, f"{status} {payload}")
        check("拒绝理由说得清", "策略" in json.dumps(payload, ensure_ascii=False)
              or "未登记" in json.dumps(payload, ensure_ascii=False)
              or "套件" in json.dumps(payload, ensure_ascii=False),
              json.dumps(payload, ensure_ascii=False)[:200])
    finally:
        running.close()


def check_multi_device_instances(*, recovery=False) -> None:
    """MULTIOBS-001 / M1：多设备并行 = 每一路一份会话实例。

    盖住的几条（对应任务 M1 的完成定义）：
    - 同一份固件（同型号）的两台设备可以同时连，各自开自己的会话与证据目录；
    - 动作**显式指名实例**；两路同时连着时不带实例号就如实拒绝并列出候选；
    - 重复连接同一台是幂等的（不二次开口）；
    - 六路是服务端强制的上限，超限拒绝且不挤掉已在跑的那几路；
    - 断开一路不连坐；每一路握着的口都进自动验证的闸门。
    """
    print("\n[3.1] 多设备并行：实例、六路上限、端口互斥与显式寻址")
    work = Path(tempfile.mkdtemp())
    bench_file = work / "bench.local.json"
    bench_file.write_text(
        json.dumps(
            {
                "schema": 1,
                "tools": {},
                "projects": {},
                "devices": {"stm32a": {"port": PORT_ANSWERS}},
            }
        ),
        encoding="utf-8",
    )
    bench_setup.install_from(cli_path=str(bench_file), environ={})
    # 六个“台架没点名、系统枚举到”的口：它们会登记成同一条链上的通用设备
    # ⇒ 正好是“同一份固件的两台（六台）设备并行”那个场景。
    generics = tuple(f"socket://127.0.0.1:878{index}" for index in range(6))
    # ⚠️ 六个通用口都**会答身份**：静默口每条要等 3 次 × 4 s 重试，七个口一起嗅会把
    #    这一步拖到几十秒（本轮实测撞到 30 s 超时）。身份能不能问到不是这条用例的主题。
    answers = {port: IDENTITY_LINE for port in (*generics, PORT_ANSWERS)}
    fake = FakeTransport(answers, enumerated=generics)
    assembled = console_server.build_live_assembly(
        work / "runs",
        sessions_dir=work / "ses",
        imports_dir=work / "imp",
        transport=fake.as_transport(),
        sniff_dir=work / "sniff",
    )
    running = Running(assembled)
    center = assembled.observe
    cards: dict[str, dict] = {}

    def ref(port: str) -> dict:
        return {"scan_seq": (cards.get(port) or {}).get("scan_seq"), "port": port}

    def observe() -> dict:
        return running.call("GET", "/api/state")[1].get("observe") or {}

    try:
        check("装配自检为空", not assembled.problems(), str(assembled.problems()))
        status, payload = running.call("POST", "/api/sniff", {})
        check("嗅探 = 202", status == 202, str(status))
        cards = {
            str(card.get("port")): card
            for card in ((payload.get("sniff") or {}).get("cards") or [])
        }
        check("候选口 = 台架一个 + 系统枚举六个", len(cards) == 7, str(sorted(cards)))

        # ---- 同一份固件的两台设备（通用口 ⇒ 都挂在同一条链上）
        status, first = running.call("POST", "/api/observe/connect", {"device": ref(generics[0])})
        first_id = str((first.get("observe") or {}).get("instance_id") or "")
        check("第一路连接 = 202 且拿到实例号", status == 202 and bool(first_id), f"{status} {first_id}")
        first_segments = list(observe().get("segments") or [])
        check(
            "连接段：连上之后留了一段（时间/口/参数/成功）",
            bool(first_segments)
            and first_segments[-1].get("ok") is True
            and first_segments[-1].get("how") == "connect"
            and first_segments[-1].get("port") == generics[0]
            and int(first_segments[-1].get("baud") or 0) > 0,
            json.dumps(first_segments[-1:], ensure_ascii=False)[:200],
        )

        status, second = running.call("POST", "/api/observe/connect", {"device": ref(generics[1])})
        second_observe = second.get("observe") or {}
        second_id = str(second_observe.get("instance_id") or "")
        rows = list(second_observe.get("instances") or [])
        check(
            "第二路连接 = 202 且是另一个实例",
            status == 202 and bool(second_id) and second_id != first_id,
            f"{status} {first_id}/{second_id}",
        )
        check(
            "两路都在 instances 里且都在收（同型号并行）",
            len(rows) == 2 and all(bool(row.get("holding")) for row in rows),
            json.dumps(
                [(r.get("instance_id"), r.get("port"), r.get("holding")) for r in rows],
                ensure_ascii=False,
            ),
        )
        check(
            "两路各自的会话号（各一份证据目录）",
            len({str(row.get("session_id")) for row in rows}) == 2,
            json.dumps([row.get("session_id") for row in rows], ensure_ascii=False),
        )
        check(
            "/api/state 里也有逐路清单",
            len(list(observe().get("instances") or [])) == 2,
            json.dumps(observe().get("instances"), ensure_ascii=False)[:200],
        )

        if recovery:
            live = running.call("GET", "/api/observe/sessions")[1]["sessions"]
            check("同时采集的两路历史都标实时", sum(bool(r["live"]) for r in live) == 2)
            running.call("POST", "/api/observe/disconnect", {"instance_id": first_id})
            status, _ = running.call("POST", "/api/observe/reconnect", {"instance_id": first_id})
            joints = running.call("GET", "/api/observe/joints")[1]["joints"]
            check("重连后有一份进行中的联合记录", status == 202 and sum(r["state"] == "open" for r in joints) == 1)
            running.call("POST", "/api/observe/disconnect", {"instance_id": first_id})
            _, replacement = running.call("POST", "/api/observe/connect", {"device": ref(generics[0])})
            old_id, first_id = first_id, replacement["observe"]["instance_id"]
            status, _ = running.call("POST", "/api/observe/reconnect", {"instance_id": old_id})
            check("旧实例不能抢回已重新连接的端口", status == 409 and len(center.held_ports()) == 2)
            running.call("POST", "/api/observe/focus", {"instance_id": second_id})
            from unittest.mock import patch
            failed = center.resolve(first_id)[1]
            old_sid = failed.active_session_id()
            raw = failed._store._raw
            with patch.object(raw, "write", return_value=0):
                failed._on_rx(failed._port, b"unrecorded\n")
            closed = running.call("GET", "/api/observe/joints")[1]["joints"][-1]
            check("原始文件短写只结束故障路，联合记录收口",
                  raw.closed and not failed.active_session_id() and closed["closed_utc"]
                  and "证据" in closed["reason"] and center.holding_instance_ids() == (second_id,))
            status, _ = running.call("POST", "/api/observe/reconnect", {"instance_id": first_id})
            latest = running.call("GET", "/api/observe/joints")[1]["joints"][-1]
            check("重连后联合观察只记录新的会话号", status == 202 and failed.active_session_id() != old_sid
                  and failed.active_session_id() in {m["session_id"] for m in latest["members"]})
            return

        # ---- 动作必须指名
        first_session = next(r["session_id"] for r in rows if r["instance_id"] == first_id)
        for backspace, expected in (("bs", b"\x08"), ("del", b"\x7f")):
            status, _ = running.call("POST", "/api/observe/keys", {
                **live_route(first["observe"]),
                "keys": [{"key": "Backspace"}], "backspace": backspace,
            })
            check(f"实时会话退格 {backspace} 经过服务和中心层写入指定字节",
                  status == 202 and fake.handles[generics[0]].writes[-1] == expected, str(status))
        for action, data in (("send", {"text": "blocked"}), ("keys", {"keys": [{"key": "x"}]})):
            for view, sid in (("offline", first_session), ("auto", first_session), ("live", "expired"), ("live", "")):
                before = list(fake.handles[generics[0]].writes)
                status, _ = running.call("POST", "/api/observe/" + action, {
                    **data, **live_route(first["observe"]), "view_mode": view, "session_id": sid,
                })
                check(f"{action} 拒绝非实时视图或过期会话 {view}/{sid}",
                      status == 409 and before == fake.handles[generics[0]].writes, str(status))
        status, payload = running.call("POST", "/api/observe/send", {"mode": "text", "text": "x"})
        check("两路同时连着时不带实例号发送 = 409", status == 409, str(status))
        blob = json.dumps(payload, ensure_ascii=False)
        check("拒绝理由列出候选实例", first_id in blob and second_id in blob, blob[:200])

        status, payload = running.call(
            "POST",
            "/api/observe/send",
            {"mode": "text", "text": "to-first", "line_ending": "crlf", **live_route(first["observe"])},
        )
        check("指名发送 = 202", status == 202, str(status))
        handle_first = fake.handles.get(generics[0])
        handle_second = fake.handles.get(generics[1])
        check(
            "字节只到了第一路那个口",
            any(b"to-first" in chunk for chunk in (getattr(handle_first, "writes", []) or []))
            and not any(b"to-first" in chunk for chunk in (getattr(handle_second, "writes", []) or [])),
            f"{getattr(handle_first, 'writes', None)} / {getattr(handle_second, 'writes', None)}",
        )

        # ---- 重复连接同一台：幂等
        opened_before = list(fake.opened).count(generics[0])
        status, payload = running.call("POST", "/api/observe/connect", {"device": ref(generics[0])})
        again = payload.get("observe") or {}
        check(
            "重复连接同一台 = 202、仍是那一个实例、不新增实例",
            status == 202
            and str(again.get("instance_id")) == first_id
            and len(list(again.get("instances") or [])) == 2,
            f"{status} {again.get('instance_id')}",
        )
        check(
            "重复连接没有再次打开那个口",
            list(fake.opened).count(generics[0]) == opened_before,
            f"{opened_before} → {list(fake.opened).count(generics[0])}",
        )

        # ---- 端口互斥：每一路握着的口都在闸门里
        check(
            "闸门认出第一路的口",
            bool(center.port_conflict(generics[0])),
            str(center.port_conflict(generics[0])),
        )
        check(
            "闸门也认出第二路的口（不是只看一路）",
            bool(center.port_conflict(generics[1])),
            str(center.port_conflict(generics[1])),
        )
        check(
            "没被占的口不拦",
            not center.port_conflict("socket://127.0.0.1:8798"),
            str(center.port_conflict("socket://127.0.0.1:8798")),
        )

        # ---- 端口互斥（台架把两台设备写到一个口上的情形）：第二路必须被拒
        first_firmware = center.firmware_of(first_id)
        other_chain = next(
            (chain for chain in center.firmware_ids if chain != first_firmware), ""
        )
        shared_key = ""
        if other_chain:
            shared_spec = bench_target.generic_spec_for_port(generics[0])
            shared_key = str(shared_spec.key)
            other_session = center.session(other_chain)
            if other_session.registry.get(shared_key) is None:
                other_session.registry.register(shared_spec)
        refused = ""
        if other_chain and shared_key:
            try:
                center.connect(shared_key, firmware_id=other_chain)
            except Exception as error:  # noqa: BLE001 - 这条只看“被拒且说得清”
                refused = str(error)
        check(
            "同一个口要连第二路（换一条链）被拒",
            bool(refused) and "owner" in refused,
            refused or "没有被拒（同一个口出现了两个 owner）",
        )

        # ---- 六路上限
        for index, port in enumerate(generics[2:], start=3):
            status, payload = running.call("POST", "/api/observe/connect", {"device": ref(port)})
            check(f"连第 {index} 路 = 202", status == 202, f"{status} {payload}")
        check("六路都连上了", len(list(center.holding_instance_ids())) == 6,
              str(center.holding_instance_ids()))
        status, payload = running.call("POST", "/api/observe/connect", {"device": ref(PORT_ANSWERS)})
        check("第七路被拒（六路上限，服务端强制）", status == 409, str(status))
        failed = list(observe().get("rejects") or [])[-1:]
        check(
            "连接段：被拒的那一次也留了一段，并带着原因",
            bool(failed)
            and failed[-1].get("ok") is False
            and "上限" in str(failed[-1].get("reason") or ""),
            json.dumps(failed, ensure_ascii=False)[:200],
        )
        check(
            "超限拒绝没有挤掉已在跑的那几路",
            len(list(center.holding_instance_ids())) == 6,
            str(center.holding_instance_ids()),
        )

        # ---- 断开一路不连坐
        status, payload = running.call(
            "POST", "/api/observe/disconnect", {"instance_id": first_id, "reason": "只停第一路"}
        )
        after = payload.get("observe") or {}
        rows_after = list(after.get("instances") or [])
        by_id = {str(row.get("instance_id")): row for row in rows_after}
        check("断开第一路 = 200", status == 200, str(status))
        check(
            "被断开的那一路不再握着口，其它路照旧",
            not bool(by_id.get(first_id, {}).get("holding"))
            and bool(by_id.get(second_id, {}).get("holding")),
            json.dumps(rows_after, ensure_ascii=False)[:240],
        )
        status, payload = running.call("POST", "/api/observe/connect", {"device": ref(PORT_ANSWERS)})
        check("空出来的位置可以再连一台", status == 202, str(status))

        # ---- 默认实例回退：收掉的正好是页面正在看的那一路时，
        # 页面要改看**还在握着口**的那一路；否则屏幕上写着“未连接”，另一台其实还在收数据。
        shown_before = str(observe().get("instance_id") or "")
        status, payload = running.call(
            "POST", "/api/observe/disconnect",
            {"instance_id": shown_before, "reason": "收掉页面正在看的那一路"},
        )
        shown_after = payload.get("observe") or {}
        rows_now = {str(row.get("instance_id")): row for row in (shown_after.get("instances") or [])}
        fallback = str(shown_after.get("instance_id") or "")
        check("收掉默认那一路 = 200", status == 200, str(status))
        check(
            "页面改看还握着口的那一路（不留在“未连接”）",
            bool(fallback) and fallback != shown_before and bool(rows_now.get(fallback, {}).get("holding")),
            f"before={shown_before} after={fallback}",
        )

        # ---- 逐路切看（M4）：只换页面默认指向，不连、不断、不碰串口
        holding_ids = [
            str(row.get("instance_id"))
            for row in (observe().get("instances") or [])
            if row.get("holding")
        ]
        check("切看前至少两路在跑", len(holding_ids) >= 2, str(holding_ids))
        target_id = next(
            (iid for iid in holding_ids if iid != str(observe().get("instance_id") or "")), ""
        )
        status, payload = running.call("POST", "/api/observe/focus", {"instance_id": target_id})
        shown = payload.get("observe") or {}
        check("切看另一路 = 200", status == 200, str(status))
        check(
            "页面默认跟到那一路（顶层 instance_id 换成它）",
            str(shown.get("instance_id") or "") == target_id,
            f"target={target_id} shown={shown.get('instance_id')}",
        )
        still_holding = [
            str(row.get("instance_id"))
            for row in (shown.get("instances") or [])
            if row.get("holding")
        ]
        check(
            "切看不动任何一路的串口（在跑的那几路照旧握着）",
            sorted(still_holding) == sorted(holding_ids),
            f"{holding_ids} -> {still_holding}",
        )
        status, _ = running.call("POST", "/api/observe/focus", {"instance_id": "inst-404"})
        check("切看没有的那一路 = 400", status == 400, str(status))
        status, _ = running.call("POST", "/api/observe/focus", {})
        check("切看没指名 = 400", status == 400, str(status))

        # ---- 未知实例号
        status, payload = running.call(
            "POST", "/api/observe/send", {"mode": "text", "text": "x", "instance_id": "inst-404"}
        )
        check("未知实例号 = 400", status == 400, f"{status} {payload}")

        # ---- 页面按实例号寻址（MULTIOBS-001 / M3）：会动硬件的观察动作都要指名哪一路
        static_root = CONSOLE_DIR / "static"
        page_text = "\n".join(
            (static_root / name).read_text(encoding="utf-8")
            for name in (
                "app.js",
                "js/features/command-input.js",
                "js/features/live-test-panel.js",
            )
        )
        model_text = (static_root / "js/model/observe.js").read_text(encoding="utf-8")
        check(
            "实例号只有一个读法（模型里的纯函数）",
            "function instanceId(observe)" in model_text and "instanceId," in model_text,
            "",
        )
        addressed = page_text.count("instance_id: instanceId(app.observe)")
        check(
            "断开 / 重连 / 发送 / 快捷连接段 / 按键 / 受控测试共 8 处都带实例号",
            addressed == 8,
            str(addressed),
        )
        posts = re.findall(
            r'postJson\(\s*"(/api/observe/(?:send|keys|tests/start|tests/cancel))"([\s\S]{0,400})',
            page_text,
        )
        missing = [url for url, tail in posts if "instance_id" not in tail]
        check(
            "没有漏掉实例号的发送 / 受控请求",
            bool(posts) and not missing,
            f"{len(posts)} 处，缺：{missing}",
        )

        # ---- 逐设备可见（MULTIOBS-001 / M4 第一步）：两路以上才出现，一台设备时整块隐藏
        screen_text = (static_root / "js/features/observe-screen.js").read_text(encoding="utf-8")
        html_text = (static_root / "index.html").read_text(encoding="utf-8")
        panel_text = (static_root / "js/features/live-test-panel.js").read_text(encoding="utf-8")
        check(
            "逐设备清单由模型里的纯函数归一（不另写一套取字段）",
            "function instanceList(observe)" in model_text and "instanceList," in model_text,
            "",
        )
        check(
            "清单只在两路以上显示，一台设备时隐藏且清空",
            "rows.length < 2" in screen_text
            and "host.hidden = true" in screen_text
            and "host.replaceChildren();" in screen_text,
            "",
        )
        check(
            "清单只列正在跑的那几路（断开再重连不多出同名行）",
            "if (!row.holding) continue;" in model_text,
            "",
        )
        check(
            "状态区里有清单容器，默认 hidden（单设备高度不变）",
            'id="observeInstances"' in html_text
            and 'id="observeInstances" role="tablist"' in html_text
            and "hidden></div>" in html_text,
            "",
        )
        check(
            "每轮观察渲染都刷新清单",
            "renderInstanceList(observe);" in panel_text and "observeScreen.renderInstanceList" in panel_text,
            "",
        )
        # ⚠️ 实测踩过：纯函数写好了、`observe-screen` 也解构了，但 `app.js` 没把它放进
        #    `models`，页面于是每 2 s 抛一次 `instanceList is not a function`。
        app_text = (static_root / "app.js").read_text(encoding="utf-8")
        check(
            "清单函数真的接进了页面的模型表（不是只在模型文件里）",
            app_text.count("instanceList") >= 2,
            str(app_text.count("instanceList")),
        )
        check(
            "清单行是 tab（aria-selected + roving tabindex），✕ 不属于 tab",
            'document.createElement("button")' in screen_text
            and 'setAttribute("aria-selected"' in screen_text
            and 'setAttribute("role", "tab")' in screen_text
            and "line.tabIndex = current ? 0 : -1;" in screen_text
            and "wireInstanceList(host);" in screen_text,
            "",
        )
        check(
            "方向键 / Home / End 能切看那一路（键盘不用鼠标）",
            '"ArrowLeft", "ArrowRight", "Home", "End"' in screen_text
            and "host.addEventListener(\"keydown\"" in screen_text,
            "",
        )
        check(
            "切看走页面唯一的传输出口",
            'postJson("/api/observe/focus", { instance_id: wanted })' in screen_text,
            "",
        )
        check(
            "清单行自带“只断开这一路”（✕ 按钮 + 带 aria-label）",
            ".observe-instance-stop" in screen_text
            and "stopInstance(wanted)" in screen_text
            and 'setAttribute("aria-label"' in screen_text,
            "",
        )
        check(
            "单路断开也走唯一传输出口，且带实例号",
            'postJson("/api/observe/disconnect", {' in screen_text
            and "instance_id: wanted," in screen_text,
            "",
        )
    finally:
        running.close()


def check_joint_sessions_and_graceful_stop() -> None:
    """MULTIOBS-001 / M2：事件带实例号、联合清单（含中断）、停服收尾全部会话。

    对应任务 M2 的完成定义：
    - 每一帧实时事件都说得清“属于哪一路”（实例号 + 会话号）；
    - 两路以上同时观察时有一份联合清单，成员中途变化、断开与收口都有记录；
    - **没有收口记录就是中断**（进程异常退出时只剩这条可依据）；
    - 正常停服把**每一路**都收口（`closed_utc` / `totals` 写进各自的 manifest）；
    - 旧证据目录（没有联合清单）读出来是空表，不报错、不改写。
    """
    print("\n[3.2] 联合清单与停服收尾：实例号、成员与中断、逐路收口")
    work = Path(tempfile.mkdtemp())
    bench_file = work / "bench.local.json"
    bench_file.write_text(
        json.dumps(
            {
                "schema": 1,
                "tools": {},
                "projects": {},
                "devices": {"stm32a": {"port": PORT_ANSWERS}},
            }
        ),
        encoding="utf-8",
    )
    bench_setup.install_from(cli_path=str(bench_file), environ={})
    generics = tuple(f"socket://127.0.0.1:877{index}" for index in range(3))
    answers = {port: IDENTITY_LINE for port in (*generics, PORT_ANSWERS)}
    bus = console_server.EventBus()
    fake = FakeTransport(answers, enumerated=generics)
    assembled = console_server.build_live_assembly(
        work / "runs",
        bus=bus,
        sessions_dir=work / "ses",
        imports_dir=work / "imp",
        transport=fake.as_transport(),
        sniff_dir=work / "sniff",
    )
    running = Running(assembled)
    cards: dict[str, dict] = {}

    def ref(port: str) -> dict:
        return {"scan_seq": (cards.get(port) or {}).get("scan_seq"), "port": port}

    def joints() -> list[dict]:
        return list(running.call("GET", "/api/observe/joints")[1].get("joints") or [])

    try:
        status, payload = running.call("POST", "/api/sniff", {})
        cards = {
            str(card.get("port")): card
            for card in ((payload.get("sniff") or {}).get("cards") or [])
        }
        check("嗅探 = 202 且候选口齐全", status == 202 and len(cards) == 4, str(sorted(cards)))

        # ---- 只有一路：不算联合观察
        status, first = running.call("POST", "/api/observe/connect", {"device": ref(generics[0])})
        first_id = str((first.get("observe") or {}).get("instance_id") or "")
        check("第一路连接 = 202", status == 202, str(status))
        check("只有一路时没有联合清单", joints() == [], json.dumps(joints(), ensure_ascii=False)[:200])

        # ---- 第二路：开一份联合清单
        status, second = running.call("POST", "/api/observe/connect", {"device": ref(generics[1])})
        second_id = str((second.get("observe") or {}).get("instance_id") or "")
        rows = joints()
        members = list((rows[0].get("members") if rows else []) or [])
        check(
            "两路时开了一份联合清单（进行中）",
            len(rows) == 1 and rows[0].get("state") == "open",
            json.dumps(rows, ensure_ascii=False)[:200],
        )
        check(
            "清单里有两路，各有自己的会话号",
            len(members) == 2 and len({m.get("session_id") for m in members}) == 2,
            json.dumps(members, ensure_ascii=False)[:240],
        )
        check(
            "清单记下了每路的口与固件",
            {m.get("port") for m in members} == {generics[0], generics[1]}
            and all(m.get("firmware_id") for m in members),
            json.dumps(members, ensure_ascii=False)[:240],
        )

        # ---- 实时事件带实例号
        running.call(
            "POST",
            "/api/observe/send",
            {"mode": "text", "text": "probe", "line_ending": "crlf", **live_route(second["observe"])},
        )
        tool_events = [event for event in bus.since(0) if str(event.get("kind")) == "tool"]
        check(
            "实时事件带实例号与会话号",
            any(str(event.get("instance_id")) == second_id for event in tool_events)
            and bool(tool_events)
            and all(event.get("session_id") for event in tool_events),
            str([(e.get("kind"), e.get("instance_id")) for e in tool_events][-3:]),
        )

        # ---- 联合清单详情：进行中 / 已收口 该怎么说
        joint_id = str(rows[0].get("joint_id") if rows else "")
        status, detail_payload = running.call(
            "GET", f"/api/observe/joints/{joint_id}"
        )
        detail = detail_payload.get("joint") or {}
        check(
            "进行中的联合观察被说成 running（不是中断）",
            status == 200 and detail.get("interruption_kind") == "running",
            f"{status} {detail.get('interruption_kind')}",
        )
        detail_members = list(detail.get("members") or [])
        check(
            "详情里每一路都标明“还在写”与证据是否收口",
            len(detail_members) == 2
            and all(member.get("live") is True and member.get("session_exists") for member in detail_members),
            json.dumps(detail_members, ensure_ascii=False)[:240],
        )

        # ---- 断开一路：成员收口；降到一路时联合收口
        running.call(
            "POST", "/api/observe/disconnect", {"instance_id": second_id, "reason": "收工"}
        )
        rows = joints()
        joint = rows[0] if rows else {}
        left = next(
            (m for m in (joint.get("members") or []) if m.get("instance_id") == second_id), {}
        )
        check(
            "离开的那一路在清单里有收口时刻与原因",
            bool(left.get("closed_utc")) and left.get("reason") == "收工",
            json.dumps(left, ensure_ascii=False)[:200],
        )
        check(
            "降到一路时联合清单收口（interrupted=False）",
            joint.get("state") == "closed" and joint.get("interrupted") is False,
            json.dumps({k: joint.get(k) for k in ("state", "interrupted")}, ensure_ascii=False),
        )
        status, closed_payload = running.call("GET", f"/api/observe/joints/{joint_id}")
        closed_detail = closed_payload.get("joint") or {}
        check(
            "已收口的联合观察被说成 none（不是中断）",
            status == 200 and closed_detail.get("interruption_kind") == "none",
            f"{status} {closed_detail.get('interruption_kind')}",
        )

        # ---- 再开一路：新的一份，不复用旧的
        first_joint = joint.get("joint_id")
        status, third = running.call("POST", "/api/observe/connect", {"device": ref(generics[2])})
        third_id = str((third.get("observe") or {}).get("instance_id") or "")
        rows = joints()
        check(
            "再开到两路时新开一份联合清单",
            len(rows) == 2 and all(row.get("joint_id") != first_joint for row in rows[1:]),
            json.dumps([row.get("joint_id") for row in rows], ensure_ascii=False),
        )

        # ---- 一路刷屏不影响另一路；字节各归各的证据文件
        def instance_rows() -> dict[str, dict]:
            payload = running.call("GET", "/api/state")[1].get("observe") or {}
            return {str(row.get("instance_id")): row for row in payload.get("instances") or []}

        def raw_path(instance_id: str) -> Path:
            session_id = str((instance_rows().get(instance_id) or {}).get("session_id") or "")
            return work / "ses" / session_id / "raw.bin"

        path_a = raw_path(first_id)
        path_b = raw_path(third_id)
        check(
            "两路各有自己的 raw.bin",
            path_a.is_file() and path_b.is_file() and path_a != path_b,
            f"{path_a} / {path_b}",
        )
        size_a_before = path_a.stat().st_size if path_a.is_file() else -1
        size_b_before = path_b.stat().st_size if path_b.is_file() else -1

        flood = b"".join(b"flood %04d\r\n" % index for index in range(200))
        handle_a = fake.handles.get(generics[0])
        check("拿到了第一路的假串口", handle_a is not None, str(sorted(fake.handles)))
        if handle_a is not None:
            handle_a.feed(flood)
        landed = wait_for(
            lambda: path_a.is_file() and path_a.stat().st_size >= size_a_before + len(flood),
            seconds=10.0,
        )
        size_a_after = path_a.stat().st_size if path_a.is_file() else -1
        size_b_after = path_b.stat().st_size if path_b.is_file() else -1
        check(
            "往一路灌的字节只落在它自己的证据里",
            landed and size_b_after == size_b_before,
            f"a {size_a_before}→{size_a_after} / b {size_b_before}→{size_b_after}",
        )

        # ---- 断开另一路，这一路照旧继续收
        running.call(
            "POST", "/api/observe/disconnect", {"instance_id": third_id, "reason": "收工 · 另一路"}
        )
        if handle_a is not None:
            handle_a.feed(b"still-alive\r\n")
        still = wait_for(
            lambda: path_a.is_file() and path_a.stat().st_size >= size_a_after + len(b"still-alive\r\n"),
            seconds=10.0,
        )
        rows_after = instance_rows()
        check(
            "断开另一路后这一路仍在收（计数与文件都在涨）",
            still
            and bool(rows_after.get(first_id, {}).get("holding"))
            and not bool(rows_after.get(third_id, {}).get("holding")),
            json.dumps(
                {k: rows_after.get(k, {}).get("holding") for k in (first_id, third_id)},
                ensure_ascii=False,
            ),
        )
    finally:
        running.close()

    # ---- 中断与旧证据（纯函数，不碰服务）
    ledger_dir = Path(tempfile.mkdtemp())
    joint_session.JointLedger(ledger_dir).opened(
        "20260101-000000-joint",
        {
            "instance_id": "inst-1",
            "session_id": "20260101-000000-live-a",
            "device_key": "a",
            "port": "PORT-X",
            "firmware_id": "demo/default",
        },
    )
    rows = joint_session.read_joints(ledger_dir)
    check(
        "没有收口记录的联合清单被如实标成中断",
        len(rows) == 1 and rows[0]["interrupted"] is True and rows[0]["state"] == "open",
        json.dumps(rows, ensure_ascii=False)[:200],
    )
    check(
        "没有联合清单的旧证据目录读出来是空表",
        joint_session.read_joints(Path(tempfile.mkdtemp())) == [],
        "",
    )
    # 中断的四种解释（读账本 + 问“谁还在写”）
    sealed_open = {
        "state": "open",
        "members": [{"session_id": "s-a", "session_exists": True, "session_closed": False}],
    }
    check(
        "还在写 ⇒ running",
        joint_session.interruption_kind(sealed_open, {"s-a"}) == "running",
        joint_session.interruption_kind(sealed_open, {"s-a"}),
    )
    check(
        "没人写了、成员没封口 ⇒ crashed",
        joint_session.interruption_kind(sealed_open, set()) == "crashed",
        joint_session.interruption_kind(sealed_open, set()),
    )
    all_sealed = {
        "state": "open",
        "members": [{"session_id": "s-a", "session_exists": True, "session_closed": True}],
    }
    check(
        "没人写了、成员都封口 ⇒ crashed_after_seal",
        joint_session.interruption_kind(all_sealed, set()) == "crashed_after_seal",
        joint_session.interruption_kind(all_sealed, set()),
    )
    check(
        "有收口记录 ⇒ none",
        joint_session.interruption_kind({**sealed_open, "state": "closed"}, {"s-a"}) == "none",
        "",
    )

    # ---- 停服：逐路收口（另起一份装配，停掉它不影响上面的用例）
    stop_work = Path(tempfile.mkdtemp())
    stop_bench = stop_work / "bench.local.json"
    stop_bench.write_text(
        json.dumps({"schema": 1, "tools": {}, "projects": {}, "devices": {}}),
        encoding="utf-8",
    )
    bench_setup.install_from(cli_path=str(stop_bench), environ={})
    stop_fake = FakeTransport({port: IDENTITY_LINE for port in generics}, enumerated=generics)
    stop_assembled = console_server.build_live_assembly(
        stop_work / "runs",
        sessions_dir=stop_work / "ses",
        imports_dir=stop_work / "imp",
        transport=stop_fake.as_transport(),
        sniff_dir=stop_work / "sniff",
    )
    stopping = Running(stop_assembled)
    try:
        status, payload = stopping.call("POST", "/api/sniff", {})
        stop_cards = {
            str(card.get("port")): card
            for card in ((payload.get("sniff") or {}).get("cards") or [])
        }
        for index, port in enumerate(generics[:2]):
            status, _payload = stopping.call(
                "POST",
                "/api/observe/connect",
                {"device": {"scan_seq": (stop_cards.get(port) or {}).get("scan_seq"), "port": port}},
            )
            check(f"停服前连第 {index + 1} 路 = 202", status == 202, str(status))
        status, payload = stopping.call("POST", "/api/stop", {"reason": "测试停服"})
        sealed = list(payload.get("sealed") or [])
        check(
            "停服 = 202 且列出收尾的两路",
            status == 202 and len(sealed) == 2,
            f"{status} {json.dumps(payload, ensure_ascii=False)[:200]}",
        )
        manifests = []
        for row in sealed:
            path = stop_work / "ses" / str(row.get("session_id")) / "manifest.json"
            manifests.append(json.loads(path.read_text(encoding="utf-8")) if path.is_file() else {})
        check(
            "两路的 manifest 都写了 closed_utc 与 totals",
            len(manifests) == 2 and all(m.get("closed_utc") and m.get("totals") for m in manifests),
            json.dumps(
                [{k: m.get(k) for k in ("closed_utc", "end_reason")} for m in manifests],
                ensure_ascii=False,
            )[:240],
        )
        joint_rows = joint_session.read_joints(stop_work / "ses")
        check(
            "停服后联合清单已收口",
            len(joint_rows) == 1
            and joint_rows[0]["state"] == "closed"
            and joint_rows[0]["interrupted"] is False,
            json.dumps(joint_rows, ensure_ascii=False)[:200],
        )

        # ---- 联合回看接进页面（MULTIOBS / M5 界面）：读口用已有的两条只读路由，不自造数据
        static_root = CONSOLE_DIR / "static"
        page_text = "\n".join(
            (static_root / name).read_text(encoding="utf-8")
            for name in ("app.js", "js/features/offline-diagnosis.js")
        )
        screen_text = (static_root / "js/features/offline-diagnosis.js").read_text(encoding="utf-8")
        html_text = (static_root / "index.html").read_text(encoding="utf-8")
        check(
            "联合回看读的就是那两条只读路由（清单 + 单次详情）",
            'getJson("/api/observe/joints")' in screen_text
            and "getJson(`/api/observe/joints/${encodeURIComponent(" in screen_text,
            "",
        )
        kinds = ("none", "running", "crashed_after_seal", "crashed")
        check(
            "服务端给的四种结论都有人话（页面不自己判断中断）",
            all(f"{kind}:" in screen_text for kind in kinds) and "interruption_kind" in screen_text,
            "",
        )
        check(
            "一次联合都没有时整块隐藏（单设备看不到空面板）",
            'id="jointLine" hidden' in html_text and "if (!rows.length)" in screen_text,
            "",
        )
        check(
            "进离线屏与「刷新清单」都会重读联合清单",
            'refreshJoints(true);' in page_text
            and 'button.dataset.mode === "offline"' in page_text,
            "",
        )
    finally:
        stopping.close()


def check_disk_guard_lines() -> None:
    """需求 §8 D2 v1：2 GiB 提醒、1 GiB 停止全部实时观察采集、探针失败不当成“充足”。

    保护线必须能**通过边界注入**验证（需求原文），所以这里不真去写满一块盘：
    把剩余字节的探针换成返回值，剩下的全是产品自己的路径。
    """
    print("\n[3.3] 磁盘保护线：2 GiB 提醒 / 1 GiB 停止全部采集 / 读不到不等于充足")
    from webconsole import disk_guard  # noqa: PLC0415 - 与其它段落一致：用时才取

    gib = disk_guard.GIB
    for label, free, expected in (
        ("1 GiB - 1 字节", disk_guard.STOP_BYTES - 1, "stop"),
        ("正好 1 GiB", disk_guard.STOP_BYTES, "warn"),
        ("2 GiB - 1 字节", disk_guard.WARN_BYTES - 1, "warn"),
        ("正好 2 GiB", disk_guard.WARN_BYTES, "ok"),
        ("10 GiB", 10 * gib, "ok"),
    ):
        got = disk_guard.guard_level(free)
        check(f"剩余空间 {label} ⇒ {expected}", got == expected, got)
    check("读不到剩余空间 ⇒ unknown（不是 ok）", disk_guard.guard_level(None) == "unknown", "")
    check("负数 ⇒ unknown", disk_guard.guard_level(-1) == "unknown", "")

    work = Path(tempfile.mkdtemp())
    bench_file = work / "bench.local.json"
    bench_file.write_text(
        json.dumps({"schema": 1, "tools": {}, "projects": {}, "devices": {}}), encoding="utf-8"
    )
    bench_setup.install_from(cli_path=str(bench_file), environ={})
    ports = tuple(f"socket://127.0.0.1:876{index}" for index in range(2))
    fake = FakeTransport({port: IDENTITY_LINE for port in ports}, enumerated=ports)
    assembled = console_server.build_live_assembly(
        work / "runs",
        sessions_dir=work / "ses",
        imports_dir=work / "imp",
        transport=fake.as_transport(),
        sniff_dir=work / "sniff",
    )
    running = Running(assembled)
    center = assembled.observe
    cards: dict[str, dict] = {}

    def ref(port: str) -> dict:
        return {"scan_seq": (cards.get(port) or {}).get("scan_seq"), "port": port}

    def disk() -> dict:
        return (running.call("GET", "/api/state")[1].get("observe") or {}).get("disk") or {}

    try:
        check("装配自检为空", not assembled.problems(), str(assembled.problems()))
        status, payload = running.call("POST", "/api/sniff", {})
        cards = {
            str(card.get("port")): card
            for card in ((payload.get("sniff") or {}).get("cards") or [])
        }
        check("嗅探拿到两个候选口", len(cards) == 2, str(sorted(cards)))

        # ---- 提醒线：能连，但状态里写着 warn
        center.use_disk_probe(lambda _root: disk_guard.WARN_BYTES - 1)
        status, _payload = running.call("POST", "/api/observe/connect", {"device": ref(ports[0])})
        check("2 GiB 以下仍能开始采集（只是提醒）", status == 202, str(status))
        state = disk()
        check("快照里的保护线 = warn，并带着两条线的字节数",
              state.get("level") == "warn"
              and state.get("warn_bytes") == disk_guard.WARN_BYTES
              and state.get("stop_bytes") == disk_guard.STOP_BYTES,
              json.dumps(state, ensure_ascii=False)[:200])
        check("证据占用是算出来的非负数",
              isinstance(state.get("used_bytes"), int) and state.get("used_bytes") >= 0,
              str(state.get("used_bytes")))

        # ---- 停止线：状态轮询先逐路收尾，再把事实写进快照
        center.use_disk_probe(lambda _root: disk_guard.STOP_BYTES - 1)
        state = disk()
        instances = [row for row in (running.call("GET", "/api/state")[1].get("observe") or {}).get("instances") or []
                     if row.get("holding")]
        check("低于 1 GiB：正在跑的那几路被收尾了（不再握着口）", not instances,
              json.dumps(instances, ensure_ascii=False)[:160])
        check("低于 1 GiB：快照里 level = stop 且写清原因",
              state.get("level") == "stop" and "1 GiB" in str(state.get("stop_reason") or ""),
              json.dumps(state, ensure_ascii=False)[:200])
        status, payload = running.call("POST", "/api/observe/connect", {"device": ref(ports[1])})
        check("低于 1 GiB：新的连接被拒（409）并说明是磁盘",
              status == 409 and "1 GiB" in str(payload.get("error") or ""),
              f"{status} {payload.get('error')}")

        # ---- 探针失败：写“读不到”，不是“充足”，也不停掉正在跑的
        def boom(_root: Path) -> int:
            raise OSError("probe boom")

        center.use_disk_probe(boom)
        status, _payload = running.call("POST", "/api/observe/connect", {"device": ref(ports[1])})
        check("读不到剩余空间时仍允许连接（不知道 ≠ 不足）", status == 202, str(status))
        state = disk()
        check("读不到剩余空间：level = unknown 且 free_bytes 是空",
              state.get("level") == "unknown" and state.get("free_bytes") is None,
              json.dumps(state, ensure_ascii=False)[:200])

        # ---- 页面：那一行真的读快照，并把三种状态分开写
        static_root = CONSOLE_DIR / "static"
        html_text = (static_root / "index.html").read_text(encoding="utf-8")
        screen_text = (static_root / "js/features/observe-screen.js").read_text(encoding="utf-8")
        panel_text = (static_root / "js/features/live-test-panel.js").read_text(encoding="utf-8")
        check("状态区里有磁盘行且默认隐藏", 'id="diskLine" hidden' in html_text, "")
        check("磁盘行读的是 observe.disk（不自己猜）",
              "observe && observe.disk" in screen_text and "renderDiskLine(observe);" in panel_text, "")
        check("读不到剩余空间时页面写“读不到”（不写充足）",
              'disk.free_bytes === null' in screen_text and '读不到' in screen_text, "")
        # 连接段（需求 §8 D1 v1）：页面上只占一行，逐条细节在悬停里；一段都没有时隐藏。
        check("状态区里有连接段行且默认隐藏", 'id="segmentLine" hidden' in html_text, "")
        check("连接段读的是 observe.segments，并逐条写进悬停",
              "observe && observe.segments" in screen_text
              and "没连上：" in screen_text
              and "renderSegmentLine(observe);" in screen_text, "")
    finally:
        running.close()


def check_serial_settings() -> None:
    """需求 §6.10：基础串口参数（波特率 / 数据位 / 校验位 / 停止位）能设、能生效、非法值当场拒。"""
    print("\n[4] 基础串口参数（设置 → 打开前应用 → 非法值拒绝）")
    work = Path(tempfile.mkdtemp())
    bench_setup.install_from(root=work, environ={})   # environ={}：同 [2]，别让开发机的 PW_* 漏进来
    fake = FakeTransport({PORT_GENERIC: b""}, enumerated=(PORT_GENERIC,))
    assembled = console_server.build_live_assembly(
        work / "runs", sessions_dir=work / "ses", imports_dir=work / "imp",
        transport=fake.as_transport(), sniff_dir=work / "sniff",
    )
    running = Running(assembled)
    try:
        running.call("POST", "/api/sniff", {})
        cards = (running.call("GET", "/api/state")[1].get("sniff") or {}).get("last") or {}
        reference = {
            "scan_seq": (cards.get("cards") or [{}])[0].get("scan_seq"),
            "port": PORT_GENERIC,
        }
        status, payload = running.call(
            "POST", "/api/observe/connect",
            {"device": reference,
             "serial": {"baud": 9600, "bytesize": 7, "parity": "E", "stopbits": 2}},
        )
        check("带串口参数连接 = 202", status == 202, f"{status} {payload}")
        serial = (payload.get("observe") or {}).get("serial") or {}
        terminal = (payload.get("observe") or {}).get("terminal") or {}
        check("会话快照给了 terminal.projection（默认 false：不拿串口去猜终端）",
              isinstance(terminal.get("projection"), bool) and terminal.get("projection") is False,
              json.dumps(terminal, ensure_ascii=False)[:200])
        from webconsole import device_registry, target_profile  # noqa: PLC0415

        check("设备登记与传输声明都能写 terminal_console（默认不声明）",
              device_registry.DeviceSpec.__dataclass_fields__["terminal_console"].default is False
              and target_profile.TransportSpec.__dataclass_fields__["terminal_console"].default is False,
              "")
        check("服务端把这一套参数当成生效值",
              str((serial.get("effective") or {}).get("baud")) == "9600",
              json.dumps(serial.get("effective"), ensure_ascii=False))
        check("四个参数都有下落（设上的或如实拒绍的）",
              {"baud", "bytesize", "parity", "stopbits"}
              <= set(serial.get("applied") or {}) | set(serial.get("refused") or {}),
              json.dumps({"applied": serial.get("applied"), "refused": serial.get("refused")}, ensure_ascii=False))
        check("可选值由服务端给（页面不自己编）",
              sorted((serial.get("choices") or {}).keys()) == ["baud", "bytesize", "parity", "stopbits"],
              json.dumps(serial.get("choices"), ensure_ascii=False)[:160])
        status, payload = running.call("POST", "/api/observe/disconnect", {})
        if status == 200:
            pass
        status, payload = running.call(
            "POST", "/api/observe/connect", {"device": reference, "serial": {"baud": 123}}
        )
        check("非法波特率当场 400（不静默用默认值）", status == 400, f"{status} {payload}")
        status, payload = running.call(
            "POST", "/api/observe/connect", {"device": reference, "serial": {"nonsense": 1}}
        )
        check("不认识的参数名当场 400", status == 400, f"{status} {payload}")
    finally:
        running.close()


def check_sniff_transport_and_failure_modes() -> None:
    """嗅探的**传输来源**与**失败面**。

    这一路的处理原则是：通用口（系统枚举到、台架没点名）**不属于 STM32/ESP32 任一装配**，
    所以“拿什么去问这个口”必须来自**平台级传输实现**，不能靠“在装配清单里找到这个口”。
    这一节把那条断言钉住，并证明四种“实现坏了”的情形**都不会**变成 HTTP 500：

    | 坏在哪儿 | 期望 |
    | --- | --- |
    | 占用探测抛异常 | 202；卡片在；理由点名那句异常 |
    | 一问一答抛非约定异常 | 202；卡片在；`open_failed` + 异常类型 |
    | 资源闸门抛异常 | 202；卡片在；**没有打开那个口**（保守） |
    | 证据写不进去 | 202；卡片在；notes 里说“没能落盘” |
    """
    print("\n[5] 嗅探的传输来源与失败面（公共 Transport / 不许 500）")
    work = Path(tempfile.mkdtemp())
    bench_setup.install_from(root=work, environ={})   # environ={}：同 [2]，别让开发机的 PW_* 漏进来

    # ---- 真实系统枚举的**形状**（不注入、不打开任何口）：零配置路径的基础候选源
    real = bench_target.system_ports()
    check("system_ports() 给的是 (口名, 描述) 的序列",
          isinstance(real, tuple)
          and all(isinstance(row, tuple) and len(row) == 2 and isinstance(row[0], str)
                  for row in real),
          str(real)[:160])
    # ⚠️ 合并用例用**中性名字**（不写 COM<n> 这类字面串口名）：这个函数只是字符串
    #    去重与保序，而写死的口名会被“本机事实”扫描当成“本机结构泄露”。
    merged, note = bench_target.merge_candidates(["serial-A"], ["serial-a", "serial-B", ""])
    check("合并：去空、忽略大小写去重、台架点名的在前",
          merged == ("serial-A", "serial-B") and "台架" in note, f"{merged} / {note}")

    # ---- 接线本身：装配清单为空（通用口不属于任一装配）也要拿得到公共传输实现
    fake = FakeTransport({PORT_GENERIC: IDENTITY_LINE}, enumerated=(PORT_GENERIC,))
    transport = fake.as_transport()
    check("占用探测来自公共传输实现（装配清单为空也算）",
          console_server._sniff_access((), transport) == fake.port_probe, "")
    check("一问一答来自公共传输实现（装配清单为空也算）",
          console_server._sniff_exchange((), transport) == fake.exchange, "")
    check("完全没有传输实现时，占用探测如实回 unknown",
          console_server._sniff_access((), None)(PORT_GENERIC)
          == device_registry.ACCESS_UNKNOWN, "")
    refusal = ""
    try:
        console_server._sniff_exchange((), None)(PORT_GENERIC, 115200, b"", 8, 0.1)
    except sniff_service.ExchangeError as error:
        refusal = str(error)
    check("完全没有传输实现时，一问一答如实抛 ExchangeError", bool(refusal), refusal)

    def assemble(with_transport):
        assembled = console_server.build_live_assembly(
            work / "runs", sessions_dir=work / "ses", imports_dir=work / "imp",
            transport=with_transport, sniff_dir=work / "sniff",
        )
        return assembled

    assembled = assemble(transport)
    check("执行器用的是公共传输实现那一份",
          assembled.sniff._exchange == transport.exchange, "")
    running = Running(assembled)
    try:
        status, payload = running.call("POST", "/api/sniff", {})
        check("通用口的嗅探 = 202", status == 202, str(status))
        cards = (payload.get("sniff") or {}).get("cards") or []
        check("通用口出了一张卡片",
              [str(card.get("port")) for card in cards] == [PORT_GENERIC],
              json.dumps([card.get("port") for card in cards], ensure_ascii=False))
        check("问这个口走的就是公共传输实现", fake.exchanges == [PORT_GENERIC], str(fake.exchanges))
        check("证据落在指定的临时目录里（不往随发布的树里写）",
              any((work / "sniff").glob("*-sniff/result.json")), str(work / "sniff"))

        # ---- 身份匹配到适配链、而口是**系统枚举到的通用口**：必须也能连
        #      浏览器 E2E 抓到过：这条路上从前直接 409（“这个口不在这一路的设备登记里”），
        #      于是“身份问到了反而连不上、问不到反而连得上”。
        reference = {
            "scan_seq": (cards[0] if cards else {}).get("scan_seq"),
            "port": PORT_GENERIC,
        }
        status, payload = running.call("POST", "/api/observe/connect", {"device": reference})
        observe = payload.get("observe") or {}
        check("身份匹配到适配链的通用口也能连（不再 409）", status == 202,
              f"{status} {json.dumps(payload, ensure_ascii=False)[:200]}")
        check("连上之后走适配链（不是原始串口模式）",
              str(observe.get("state")) == "connected" and not observe.get("transparent"),
              json.dumps({k: observe.get(k) for k in ("state", "transparent")}, ensure_ascii=False))
        status, payload = running.call("POST", "/api/observe/disconnect", {})
        check("通用口（身份已确认）能断开", status == 200, str(status))
    finally:
        running.close()

    # ---- 坏实现之一：占用探测抛异常
    class ProbeBoom(FakeTransport):
        def port_probe(self, name: str) -> str:
            raise RuntimeError("占用探测自己坏了")

    probe_boom = ProbeBoom({PORT_GENERIC: IDENTITY_LINE}, enumerated=(PORT_GENERIC,))
    running = Running(assemble(probe_boom.as_transport()))
    try:
        status, payload = running.call("POST", "/api/sniff", {})
        cards = (payload.get("sniff") or {}).get("cards") or []
        reason = str(((cards[0] if cards else {}).get("observation") or {}).get("reason") or "")
        check("占用探测抛异常：仍然 202（不是 500）", status == 202, str(status))
        check("占用探测抛异常：卡片还在，理由点名那句异常",
              bool(cards) and "RuntimeError" in reason, reason[:200])
    finally:
        running.close()

    # ---- 坏实现之二：一问一答抛**非约定**异常（ValueError 不是 ExchangeError/OSError）
    class ExchangeBoom(FakeTransport):
        def exchange(self, name, baud, payload, max_bytes, wait_s) -> bytes:
            raise ValueError("传输实现自己坏了")

    exchange_boom = ExchangeBoom({}, enumerated=(PORT_GENERIC,))
    running = Running(assemble(exchange_boom.as_transport()))
    try:
        status, payload = running.call("POST", "/api/sniff", {})
        cards = (payload.get("sniff") or {}).get("cards") or []
        observation = (cards[0] if cards else {}).get("observation") or {}
        reason = str(observation.get("reason") or "")
        check("一问一答抛非约定异常：仍然 202（不是 500）", status == 202, str(status))
        check("一问一答抛非约定异常：结论是 open_failed",
              str(observation.get("outcome")) == "open_failed", str(observation.get("outcome")))
        check("一问一答抛非约定异常：理由里有异常类型", "ValueError" in reason, reason[:200])
    finally:
        running.close()

    # ---- 坏实现之三：资源闸门抛异常（保守：宁可少问一个口，也不撞上正在跑的会话）
    gate = FakeTransport({PORT_GENERIC: IDENTITY_LINE}, enumerated=(PORT_GENERIC,))
    broken = assemble(gate.as_transport())

    def gate_boom(port: str) -> str:
        raise RuntimeError("闸门坏了")

    broken.sniff._conflict = gate_boom
    running = Running(broken)
    try:
        status, payload = running.call("POST", "/api/sniff", {})
        cards = (payload.get("sniff") or {}).get("cards") or []
        observation = (cards[0] if cards else {}).get("observation") or {}
        check("资源闸门抛异常：仍然 202（不是 500）", status == 202, str(status))
        check("资源闸门抛异常：如实回“没有打开”", "资源闸门出错" in str(observation.get("reason") or ""),
              str(observation.get("reason"))[:200])
        check("资源闸门抛异常：真的一个字节都没发", gate.exchanges == [], str(gate.exchanges))
    finally:
        running.close()

    # ---- 坏实现之四：证据目录写不进去（路径上恰好是个文件）
    blocked = work / "blocked"
    blocked.write_text("我是一个文件，不是目录", encoding="utf-8")
    blocked_fake = FakeTransport({PORT_GENERIC: IDENTITY_LINE}, enumerated=(PORT_GENERIC,))
    blocked_assembly = console_server.build_live_assembly(
        work / "runs", sessions_dir=work / "ses", imports_dir=work / "imp",
        transport=blocked_fake.as_transport(), sniff_dir=blocked,
    )
    running = Running(blocked_assembly)
    try:
        status, payload = running.call("POST", "/api/sniff", {})
        sniff = payload.get("sniff") or {}
        cards = sniff.get("cards") or []
        notes = " ".join(str(item) for item in (sniff.get("notes") or ()))
        check("证据写不进去：仍然 202（不是 500）", status == 202, str(status))
        check("证据写不进去：卡片与结论照旧", bool(cards), json.dumps(sniff, ensure_ascii=False)[:200])
        check("证据写不进去：缺失写在 notes 里（不静默）", "没能落盘" in notes, notes[:200])
    finally:
        running.close()


def check_sniff_progress_and_the_concurrency_gate() -> None:
    """需求 §12.2：逐通信口进度快照 + 服务端并发闸门（真 HTTP + 真执行器）。

    这一节的每一条都对着"最容易假装做过"的地方：

    | 判据 | 怎么盖的 |
    | --- | --- |
    | 进度协议 | 与**两仓共用**的夹具 `fixtures/sniff_progress.json` 对字段、状态与派生百分比 |
    | 读状态零硬件动作 | 轮询 `/api/state` 期间传输替身的 `probes` / `exchanges` **一条都不涨** |
    | 并发第二轮 | 第二个 `POST /api/sniff` = **409**，且本轮没有被重开（`started_utc` 一字不变） |
    | 逐口出卡片 | 两个口、第二个被闸门停住 ⇒ 中间那一份状态里**已问完的口已有卡片**、剩下的排成占位 |
    | 收口 | 放开闸门后本轮 `completed`、`percent=100`，第一轮照旧 202 + 卡片 |
    | 页面结构 | 进度只写在按钮旁那行提示（`role=status` + `aria-live`）；不再有单独的进度行 |

    ⚠️ 页面那一行的**文案**由浏览器套件（`tests/browser_e2e.js`）按**同一份夹具**核对
    —— 这里只钉服务端契约与静态结构（无浏览器的环境也跑）。
    """
    print("\n[6] 嗅探进度与并发闸门（需求 §12.2）")
    fixture = json.loads(
        (CONSOLE_DIR / "fixtures" / "sniff_progress.json").read_text(encoding="utf-8")
    )
    check("进度夹具的字段与状态和 core 一一对应",
          tuple(fixture["fields"]) == sniff_service.PROGRESS_FIELDS
          and tuple(fixture["states"]) == sniff_service.SNIFF_STATES,
          f"{fixture['fields']} / {fixture['states']}")
    check("percent 只由计数派生（零候选口不除零、超过总数不越 100）",
          all(sniff_service.derived_percent(row["completed_ports"], row["total_ports"])
              == row["percent"] for row in fixture["percent"]),
          json.dumps(fixture["percent"], ensure_ascii=False)[:200])
    check("快照带的就是夹具声明的那几个字段",
          sorted(sniff_service.SniffProgress().to_json()) == sorted(fixture["fields"]),
          str(sorted(sniff_service.SniffProgress().to_json())))

    index_html = (CONSOLE_DIR / "static" / "index.html").read_text(encoding="utf-8")
    style_css = (CONSOLE_DIR / "static" / "style.css").read_text(encoding="utf-8")
    app_js = (CONSOLE_DIR / "static" / "app.js").read_text(encoding="utf-8")
    check("进度不再单占一行：按钮旁那行提示就是状态区（读屏器照旧会念）",
          # 用户口径（2026-11-08）：原来那条独立进度行与提示、toast 说的是同一件事 ⇒ 删掉那一条，
          # 时间戳留在提示里。
          'id="sniffProgress"' not in index_html
          and re.search(r'id="sniffHint"[^>]*role="status"[^>]*aria-live="polite"', index_html) is not None,
          "")
    check("那行提示不换行、过长只省略（一换行就把卡片行与四窗推下去）",
          re.search(r"#sniffHint\s*\{[^}]*white-space:\s*nowrap", style_css) is not None
          and re.search(r"#sniffHint\s*\{[^}]*text-overflow:\s*ellipsis", style_css) is not None
          and re.search(r"#sniffHint\s*\{[^}]*overflow:\s*hidden", style_css) is not None
          # 这张“夹在中间的行”的清单已随阅读偏好搬进功能域 ⇒ 在拥有它的文件里查。
          and '"sniffProgress"' not in re.search(
              r"const PANE_GAP_NODES = \[([^\]]*)\]",
              (CONSOLE_DIR / "static" / "js" / "features" / "reading-prefs.js").read_text(
                  encoding="utf-8")).group(1),
          "")
    devices_js = (CONSOLE_DIR / "static" / "js" / "features" / "devices.js").read_text(encoding="utf-8")
    check("还没轮到的口有占位卡（看得见这一轮还剩几个、卡在谁身上）",
          'sniff-card pending' in devices_js
          and re.search(r"\.sniff-card\.pending\s*\{", style_css) is not None,
          "")

    observe_js = (CONSOLE_DIR / "static" / "js" / "model" / "observe.js").read_text(encoding="utf-8")
    check("页面只从状态快照读进度（不读上一轮结果）",
          "function sniffProgressModel(sniff, busy)" in observe_js
          and "function sniffProgressModel(sniff, busy)" not in app_js
          and "sniff.last" not in observe_js.split("function sniffProgressModel(sniff, busy)", 1)[1].split("\n  }\n", 1)[0],
          "")

    work = Path(tempfile.mkdtemp())
    #: 第二个口：拿来证明「问完一个口就先把它的卡片交出来、剩下的口排成占位」。
    #: 它会在 `exchange` 里被闸门停住，于是我们有机会读到**这一轮中间**那一份状态。
    port_second = "socket://127.0.0.1:8798"
    fake = FakeTransport(
        {PORT_GENERIC: IDENTITY_LINE, port_second: IDENTITY_LINE},
        enumerated=(port_second, PORT_GENERIC),
    )
    assembled = console_server.build_live_assembly(
        work / "runs", sessions_dir=work / "ses", imports_dir=work / "imp",
        transport=fake.as_transport(), sniff_dir=work / "sniff",
    )
    entered = threading.Event()
    release = threading.Event()
    # ⚠️ 计数**只包住嗅探执行器自己的三个注入口**：`/api/state` 里的设备卡那一段
    #    本来就会探一次口（既有行为，与进度无关）—— 拿传输替身的总计数当判据会把
    #    “设备卡在读口”错算成“进度在读口”。这里量的就是“进度这条路有没有碰硬件”。
    sniff_calls = {"access": 0, "conflict": 0, "exchange": 0}
    real_access = assembled.sniff._access
    real_conflict = assembled.sniff._conflict
    real_exchange = assembled.sniff._exchange

    def counted_access(port: str) -> str:
        sniff_calls["access"] += 1
        return real_access(port)

    def counted_conflict(port: str) -> str:
        sniff_calls["conflict"] += 1
        return real_conflict(port)

    def gated(port, *args, **kwargs):
        # 只把**第二个口**停住：第一个口照常答完，于是"问完的口已经有卡片"这件事
        # 能在这一轮中间被抓到（整轮跑完之后再看就什么都证明不了）。
        sniff_calls["exchange"] += 1
        if str(port) == port_second:
            entered.set()
            release.wait(5)
        return real_exchange(port, *args, **kwargs)

    assembled.sniff._access = counted_access
    assembled.sniff._conflict = counted_conflict
    assembled.sniff._exchange = gated
    running = Running(assembled)
    box: dict = {}

    def first_round() -> None:
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        request = urllib.request.Request(
            f"http://127.0.0.1:{running.port}/api/sniff", data=b"{}", method="POST",
            headers={"Content-Type": "application/json"},
        )
        try:
            with opener.open(request, timeout=30) as response:
                box["status"] = response.status
                box["payload"] = json.loads(response.read().decode("utf-8"))
        except urllib.error.HTTPError as error:
            box["status"] = error.code
            box["payload"] = json.loads(error.read().decode("utf-8") or "{}")
        except BaseException as error:  # noqa: BLE001 - 夹具：记下来再判
            box["error"] = f"{type(error).__name__}: {error}"

    worker = threading.Thread(target=first_round, daemon=True)
    worker.start()
    try:
        check("第一轮真的走进了第二个口（第一个口已问完，正卡在第二个）",
              entered.wait(10), str(fake.exchanges))
        row: dict = {}
        partial: dict = {}
        for _ in range(20):
            _, state = running.call("GET", "/api/state")
            block = state.get("sniff") or {}
            row = block.get("progress") or {}
            partial = block.get("partial") or {}
            if row.get("state") == "running" and row.get("completed_ports") == 1:
                break
            time.sleep(0.02)
        check("进度是 running：第一个口已完成、正指着第二个口",
              row.get("state") == "running" and row.get("current_port") == port_second
              and row.get("total_ports") == 2 and row.get("completed_ports") == 1
              and row.get("percent") == 50,
              json.dumps(row, ensure_ascii=False))
        check("问完的口当场就有卡片、还没轮到的口排成占位（不用等整轮跑完）",
              [card.get("port") for card in (partial.get("cards") or [])] == [PORT_GENERIC]
              and list(partial.get("pending") or []) == [port_second],
              json.dumps(partial, ensure_ascii=False)[:240])
        before = dict(sniff_calls)
        for _ in range(3):
            running.call("GET", "/api/state")
        check("反复读 /api/state 不产生任何端口动作（进度读的只是内存快照）",
              sniff_calls == before,
              f"嗅探自己的调用 {before} → {dict(sniff_calls)}")
        started = str(row.get("started_utc") or "")
        status, payload = running.call("POST", "/api/sniff", {})
        check("并发的第二轮 = 409（code=sniff_busy）",
              status == 409 and payload.get("code") == "sniff_busy"
              and "只允许一轮" in str(payload.get("error")),
              f"{status} {json.dumps(payload, ensure_ascii=False)[:160]}")
        check("被拒的第二轮没有开第二轮（端口访问没涨）",
              sniff_calls == before,
              f"嗅探自己的调用 {before} → {dict(sniff_calls)}")
        early = partial["cards"][0]
        status, reply = running.call("POST", "/api/observe/connect",
                                     {"device": {"scan_seq": early["scan_seq"], "port": early["port"]}})
        check("首个候选仍在等待时，后面的设备已允许连接", status == 202 and
              reply.get("observe", {}).get("holding") and not release.is_set())
        iid = reply.get("observe", {}).get("instance_id", "")
        status, _ = running.call("POST", "/api/observe/send",
                                 {**live_route(reply["observe"]), "mode": "text", "text": "early", "line_ending": "lf"})
        check("本轮尚未结束就能向已确认的设备发送", status == 202 and not release.is_set())
        release.set()
        worker.join(timeout=15)
        row = {}
        for _ in range(60):
            _, state = running.call("GET", "/api/state")
            row = ((state.get("sniff") or {}).get("progress")) or {}
            if row.get("state") != "running":
                break
            time.sleep(0.05)
        check("放开闸门后收口成 completed：计数到位、百分比 100、本轮没被重开",
              row.get("state") == "completed" and row.get("completed_ports") == 2
              and row.get("percent") == 100 and str(row.get("started_utc") or "") == started,
              json.dumps(row, ensure_ascii=False))
        check("第一轮照旧 202 + 卡片（进度收口不影响结论）",
              box.get("status") == 202
              and [(card.get("num"), card.get("port"))
                   for card in ((box.get("payload") or {}).get("sniff") or {}).get("cards") or []]
              == [(1, PORT_GENERIC), (2, port_second)],
              json.dumps(box, ensure_ascii=False)[:200])
    finally:
        release.set()
        worker.join(timeout=10)
        running.close()


def check_case_surface_and_run_state_follow_the_truth() -> None:
    """用户实测（2026-10-17）的三条：

    ① 自动验证里**不该**列出只能在实时观察屏启动的用例（`system.identity_verify` 那种零参数
       宿主用例）：勾了它要等**烧录之后**才在 observe 步报“主机场景必须声明且只声明一个文件参数”。
       现在页面不列、服务端在**启动前**就拒。
    ② 跑完那一刻 `/api/state` 以前会跳回**第一条注册的链**（空闲快照）⇒ 六个阶段永远“等待”、
       结果行停在开跑前的占位、PASS/FAIL 都没提示。现在按“在跑 / 最近跑过”的那条链给。
    ③ 服务重启后总线序号从头开始，页面手里的旧**大**号把之后每一条事件都丢掉 ⇒ 同样静默。
       现在两条判据（进程换戳 / 水位回退）任一成立就复位游标并重连。
    """
    print("\n[7] 用例入口归属 / 状态跟着最近一次 run / 重启后事件流自恢复")
    from webconsole import runner_registry, web_catalog
    from webconsole.embedded_test_model import (ParameterSpec, TestCase, TestCatalog)
    from webconsole.project_package import ProjectPackage

    app_js = (CONSOLE_DIR / "static" / "app.js").read_text(encoding="utf-8")
    runs_js = (CONSOLE_DIR / "static" / "js" / "features" / "runs.js").read_text(encoding="utf-8")
    layout_js = (CONSOLE_DIR / "static" / "js" / "features" / "layout-forms.js").read_text(
        encoding="utf-8")
    reading_js = (CONSOLE_DIR / "static" / "js" / "features" / "reading-prefs.js").read_text(
        encoding="utf-8")
    stream_js = (CONSOLE_DIR / "static" / "js" / "features" / "live-stream.js").read_text(
        encoding="utf-8")
    # 布局、阅读偏好、实时流都已搬进功能域：「不许再出现」的口径继续查组合根，
    # 而「手势与几何还在」要查**拥有它的那个文件**。
    # 服务端状态回读（游标复位、重连、进度行）搬进 `server-state.js` ⇒ 也算“页面”的一部分。
    server_state_js = (CONSOLE_DIR / "static" / "js" / "features" / "server-state.js").read_text(
        encoding="utf-8")
    page_js = app_js + layout_js + reading_js + stream_js + server_state_js

    check("页面不列只能在实时观察跑的用例，且与服务端同一条判据",
          "function autotestCaseRunsHere(testCase)" in runs_js
          and ".filter((row) => autotestCaseRunsHere(row))" in runs_js
          and "autotestCaseRunsHere" not in app_js
          and "def autotest_can_run_here(case: Any) -> bool:" in
          (CONSOLE_DIR / "web_catalog.py").read_text(encoding="utf-8"),
          "")

    device_case = TestCase("demo.device", 1, "设备自主", "smoke", "device", 5.0)
    session_host = TestCase("system.identity_verify", 1, "硬件身份验证", "smoke",
                            "host_scenario", 11.0)
    image_host = TestCase("demo.image", 1, "镜像往返", "smoke", "host_scenario", 60.0,
                          parameters={"artifact": ParameterSpec("file", required=True)})
    check("设备用例与带文件参数的主机场景仍然可跑；零参数宿主用例不可跑",
          web_catalog.autotest_can_run_here(device_case)
          and web_catalog.autotest_can_run_here(image_host)
          and not web_catalog.autotest_can_run_here(session_host),
          "")

    package = ProjectPackage(
        key="demo", label="（验收自带的合成项目包）", suites=("smoke",),
        test_catalog=TestCatalog((device_case, session_host), ()),
    )

    class _Target:
        target_id = "demo-board"
        platform = "demo"
        firmware_label = "演示固件"
        device_key = "a"
        pipeline_allowed = True
        required_protocols = ()
        absent_protocols = ()
        first_flash_allowed = False
        requires_flasher_binding = False
        capabilities = None
        suites = ("smoke",)
        project = "demo"

        def to_json(self) -> dict:
            return {"target_id": self.target_id, "label": self.target_id, "platform": "demo",
                    "pipeline_allowed": True, "firmware_ids": []}

    class _Firmware:
        implemented = True
        test_regions: tuple = ()
        target_id = "demo-board"
        stack = "demo"
        firmware_id = "demo/default"
        project = "demo"
        label = "demo/default"
        identity_hint = ""

    catalog = web_catalog.WebCatalog((_Target(),), (package,), (_Firmware(),))
    selection = catalog.selection("demo-board", "demo/default", "smoke")
    refusal = ""
    try:
        catalog.prepare_tests(selection, [{"case_id": "system.identity_verify", "version": 1,
                                          "parameters": {}, "confirm_destructive": False}])
    except web_catalog.CatalogError as error:
        refusal = str(error)
    check("选它会在启动前被拒（不是烧录之后才报错）",
          "只能在实时观察屏启动" in refusal and "格式错误" not in refusal, refusal[:80])

    class _Pipeline:
        def __init__(self, name: str, store, bus) -> None:
            self.name = name
            self.store = store
            self.event_bus = bus
            self.run: dict | None = None

        def snapshot(self) -> dict:
            running = bool(self.run and self.run.get("state") == "running")
            return {"steps": [{"name": "owner", "status": self.name}], "busy": running,
                    "active_run": self.run if running else None, "last_run": self.run,
                    "devices": []}

        def active_run_port(self):
            return {"run_id": self.run["run_id"]} if self.run and self.run.get("state") == "running" else None

    class _Bus:
        pass

    store = type("S", (), {"runs_dir": Path("runs-shared")})()
    bus = _Bus()
    first, second = _Pipeline("first-chain", store, bus), _Pipeline("second-chain", store, bus)
    registry = runner_registry.RunnerRegistry(
        (runner_registry.Runner("a/first", first), runner_registry.Runner("b/second", second)),
        primary="a/first",
    )
    chosen = lambda: registry.snapshot()["steps"][0]["status"]  # noqa: E731
    empty_choice = chosen()
    second.run = {"run_id": "r-2", "state": "finished", "result": "PASS",
                  "started_utc": "2026-10-17T02:52:43.000Z",
                  "finished_utc": "2026-10-17T02:53:20.000Z"}
    finished_choice = chosen()
    second.run = {"run_id": "r-2", "state": "running", "result": None,
                  "started_utc": "2026-10-17T02:52:43.000Z", "finished_utc": None}
    running_choice = chosen()
    check("跑完之后状态仍跟着那条链（不跳回第一条的空闲快照）",
          empty_choice == "first-chain" and finished_choice == "second-chain"
          and running_choice == "second-chain",
          f"{empty_choice}/{finished_choice}/{running_choice}")

    check("服务重启后页面自己复位事件游标并重连",
          "function rebaseEventCursor()" in stream_js
          and 'if (buildMovedReason === "restart" || requestedSeq > watermarkSeq) rebaseEventCursor();'
          in page_js
          and "const liveRun = state.active_run || state.last_run || null;" in page_js,
          "")

    refresh = server_state_js.split("async function refreshState() {", 1)[1].split("\nasync function ", 1)[0]
    check("HTTP状态在途时SSE前进不会误判总线回退",
          refresh.index("const requestedSeq = app.lastSeq;") < refresh.index('await getJson("/api/state")')
          and "requestedSeq > watermarkSeq" in refresh
          and "app.lastSeq > watermarkSeq" not in refresh,
          "请求时100、快照101、响应时SSE102：不得从0重放")

    # ⚠️ 用户实测（2026-10-17）：1～5 窗在窄一点的窗口上会**换行**（≤1044 px 的 2×2+1、
    #    ≤640 px 的单列），而「阅读位」只按一个窗格算高度 ⇒ 整块工作区变成 2～3 屏、
    #    第一行以外全被挤到屏幕外，提示却写"已对齐"；单行时底边还会掉出视口 17 px。
    align = reading_js.split("function alignReadingPosition()", 1)[1].split("\nfunction alignHint", 1)[0]
    check("阅读位按行数决定要不要伸高度，并按网格底边校正",
          "function paneRowCount()" in page_js
          and "const rows = paneRowCount();" in page_js
          and "rows," in align
          and "grid.getBoundingClientRect().bottom" in align
          and "for (let pass = 0; pass < 3; pass += 1) {" in page_js
          and "窗口排成 ${plan.rows} 行，一屏装不下" in page_js
          and page_js.count("setProperty(READING_HEIGHT_VAR") == 1,
          "多行：只对齐顶部（正文高度不动）；单行：写一次高度再按网格底边校正；高度只有一个写入口")

    # ⚠️ 用户口径（2026-10-17）：「阅读位」旁边的「分栏」按钮、它的弹出菜单、栏数徽标全部删掉 ——
    #    它看上去像能决定“硬件按几个窗口跑”，实际只改页面的排法，留着就是让人误会。
    #    收/展一个窗口现在只剩两条手势：双击窗口头、把分隔条拖到最窄。
    index_html = (CONSOLE_DIR / "static" / "index.html").read_text(encoding="utf-8")
    check("「分栏」按钮与它的菜单已删掉，收/展只剩手势",
          "splitToggle" not in index_html and "splitPop" not in index_html
          and "split-count" not in index_html and 'class="split-col' not in index_html
          and "splitToggle" not in page_js and "splitCount" not in page_js
          and "function wireSplitMenu(" not in page_js
          and "function setSplitColumns(" not in page_js
          # 手势与几何都还在：4 根分隔条、flex 分宽度
          and index_html.count('class="split-bar"') == 4
          and "function paneView(" in (CONSOLE_DIR / "static" / "js" / "model" / "log-store.js").read_text(encoding="utf-8")
          and "function applyRowLayout(" in layout_js,
          "")

    # ⚠️ 用户实测（2026-10-17）：点「阅读位」四个窗口都对上了；接着把某个窗口收成标签，
    #    工作区立刻矮回去，而阅读位**没人再对一次** —— 看上去就是“一折叠，阅读位就失效”。
    check("折叠/展开之后阅读位自动重算（不用点第二遍）",
          "function reapplyReadingPosition()" in reading_js
          and "if (!app.readingEngaged) return false;" in reading_js
          and "app.readingEngaged = true;" in reading_js
          and "app.readingEngaged = false;" in reading_js
          # `applyLayout` 已搬进布局形态域 ⇒ 在**拥有它的文件**里看这两个调用点
          and "reapplyReadingPosition();" in layout_js.split("function applyLayout(store)", 1)[1].split(
              "\nfunction setFocus", 1)[0]
          # 还开着时不许先清高度：清了再算中间会闪一帧（实测底边 716→700→716）
          and "if (!(app && app.readingEngaged)) clearReadingHeight();" in layout_js,
          "")

    # ⚠️ 用户实测（2026-10-17）：底边对上了，但**每个窗格最底下那一行只剩半行** ——
    #    高度一变 `scrollTop` 不会自己跟到底（实测 maxScroll 567、scrollTop 558）。
    align_body = reading_js.split("function alignReadingPosition()", 1)[1].split("\nfunction alignHint", 1)[0]
    check("阅读位之后把跟在尾部的窗格重新贴到底（最后一行不许只剩半行）",
          "function settlePaneTails(" in page_js
          and "if (!el || !source.followTail) continue;" in page_js
          and "if (over > 0) el.scrollTop = Math.max(0, el.scrollTop - over);" in page_js
          and "settlePaneTails();" in align_body
          and "requestAnimationFrame(() => settlePaneTails());" in align_body,
          "")

    # ⚠️ `server` 那一块说的是这台服务（进程 / 工作区锁 / 证据目录），不该跟着选中的链走。
    registry_source = (CONSOLE_DIR / "runner_registry.py").read_text(encoding="utf-8")
    check("状态里的 server 块来自主链（工作区锁不会因为跑过另一条链就消失）",
          'result["server"] = dict(snapshots[list(self._runners).index(self.primary_id)].get("server") or {})'
          in registry_source,
          "")


def check_window_source_isolation_contract() -> None:
    """五窗来源隔离（需求 §8.2）：一条事件的正文只属于一个窗口。

    结构上不再靠 `switch` 的 `default` 兜底：先过一张显式映射表，认不得的 kind 计数 +
    说一次原因，一个窗口都进不去。这里还守一条漂移：`applyEvent` 新加的 `case` 必须在表里登记。
    """
    print("\n[9] 五窗来源隔离：事件→窗口的映射与串窗自检")
    app_js = (CONSOLE_DIR / "static" / "app.js").read_text(encoding="utf-8")
    # `applyEvent` 与它的路由已经搬进实时流域（`live-stream.js`）⇒ 涉及实现的那几条查它。
    stream_js = (CONSOLE_DIR / "static" / "js" / "features" / "live-stream.js").read_text(
        encoding="utf-8")
    isolation_js = (CONSOLE_DIR / "static" / "js" / "features" / "source-isolation.js").read_text(
        encoding="utf-8")
    page_js = app_js + stream_js + isolation_js
    # 映射表与 eventToSource 住在纯模型里（`static/js/model/event-route.js`），
    # 组合根只解构使用 —— 判据跟着模型走，同时盯住 app.js 不再长出第二份。
    event_route_js = (CONSOLE_DIR / "static" / "js" / "model" / "event-route.js").read_text(encoding="utf-8")
    check(
        "事件→窗口的映射是一张显式表，未分类的不进任何窗",
        "const EVENT_WINDOW_BY_KIND = Object.freeze({" in event_route_js
        and "function eventToSource(event)" in event_route_js
        and "function eventToSource(event)" not in page_js
        and "routed.source === null" in page_js
        and "noteUnclassified(event, routed.reason)" in page_js,
        "",
    )
    check(
        "未分类事件有计数与原因（不是静默丢弃）",
        "unclassified: { count: 0, reasons: new Map() }" in page_js
        and "function noteUnclassified(event, reason)" in page_js
        and "它们不进任何窗口" in page_js,
        "",
    )
    check(
        "同一事件号进了两个窗口能被抓出来",
        "function noteRenderedEvent(event, source)" in page_js
        and "renderLedger: new Map()" in page_js
        and 'if (routed.source !== "control") noteRenderedEvent(event, routed.source);' in page_js
        and "function windowSourceViolations(store, ledger = app.renderLedger)" in page_js,
        "",
    )
    table_match = re.search(
        r"const EVENT_WINDOW_BY_KIND = Object\.freeze\(\{(.*?)\n\s*\}\);", event_route_js, re.S
    )
    mapped = set(re.findall(r'^\s*"?([a-z_.]+)"?:\s*"[a-z]+"', table_match.group(1), re.M)) if table_match else set()
    body = page_js.split("function applyEvent(event, touched) {", 1)
    handled = set(re.findall(r'case "([a-z_.]+)":', body[1].split("\n}\n", 1)[0])) if len(body) > 1 else set()
    missing = sorted(handled - mapped)
    check(
        "每个能被处理的事件 kind 都在映射表里（新增 case 必须同时登记）",
        bool(table_match) and bool(handled) and not missing,
        f"未登记：{missing}",
    )


def check_history_list_reads_names_without_hashing() -> None:
    """历史列表只读「有哪些工件」，不为展示计算内容哈希（需求 §8.2）。

    验收方式不是“看代码里有没有 iterdir”，而是：把 `sha256_file` 换成一个**一调用就报错**
    的替身，再跑 `summaries()` —— 列表这一步只要碰了内容哈希就会当场失败；
    `artifacts()` 仍然能拿到 sha256（按需的证据索引没有被删掉）。
    """
    print("\n[8] 历史列表：只读工件名，不算内容哈希")
    import runstore

    with tempfile.TemporaryDirectory(prefix="pw-runs-") as scratch:
        runs_dir = Path(scratch)
        for index in range(3):
            run = runs_dir / f"2026010{index + 1}-000000-list"
            run.mkdir()
            for name in runstore.MANDATORY_ARTIFACTS:
                (run / name).write_bytes(b"x")
            (run / "tool.log").write_text("ok\n", encoding="utf-8")
        store = runstore.RunStore(runs_dir)
        expected = {row["run_id"]: row["artifact_names"] for row in store.summaries()}

        original = runstore.sha256_file

        def _refuse(path):
            raise AssertionError(f"历史列表不该计算哈希：{path}")

        runstore.sha256_file = _refuse
        try:
            rows = store.summaries()
            raised = ""
        except AssertionError as error:
            rows, raised = [], str(error)
        finally:
            runstore.sha256_file = original

        check("列一遍历史不碰内容哈希", len(rows) == 3 and not raised, raised or f"rows={len(rows)}")
        check(
            "列表里的工件名与按需索引逐条相同（名字、顺序都不变）",
            all(row["artifact_names"] == expected.get(row["run_id"]) for row in rows),
            str([(row["run_id"], row["artifact_names"]) for row in rows])[:200],
        )
        indexed = store.artifacts(sorted(expected)[0])
        check(
            "需要哈希时仍能从按需索引里拿到",
            bool(indexed) and all("sha256" in row for row in indexed.values()),
            str(indexed)[:160],
        )


def check_warm_log_surfaces_are_light() -> None:
    """暖色工作台的五窗、阶段卡与输入区用浅暖表面（需求 §8.2），不再是大面积近黑。"""
    print("\n[10] 暖色日志表面：五窗不是近黑工作区")
    style_css = (CONSOLE_DIR / "static" / "style.css").read_text(encoding="utf-8")
    check(
        "暖色日志表面令牌齐全",
        "--log-surface: #f7eee1" in style_css
        and "--log-text: #3b2b1e" in style_css
        and "--log-mark-bg: #ffe7ad" in style_css
        and "--stage-line: #dcc9b0" in style_css,
        "",
    )
    check(
        "五窗正文、当前行、命中与阶段卡都消费令牌",
        ":root[data-theme=\"warm\"] .log-pane { background: var(--log-surface); }" in style_css
        and ":root[data-theme=\"warm\"] .log-lines { color: var(--log-text); }" in style_css
        and ':root[data-theme="warm"] .log-line[data-current="1"] { background: var(--log-row-hover); }' in style_css
        and "background: var(--log-surface-3)" in style_css,
        "",
    )
    check(
        "没有人再把暖色日志窗涂回深色",
        re.search(r':root\[data-theme="warm"\] \.log-pane\s*\{[^}]*background:\s*#1', style_css) is None,
        "",
    )


def check_raw_terminal_view() -> None:
    """原始串口的终端视图（O14B）：按字节重放回车/退格/光标，只换显示不改证据。"""
    print("\n[11] 原始串口终端视图：按字节重放光标、回车与退格")
    app_js_raw = (CONSOLE_DIR / "static" / "app.js").read_text(encoding="utf-8")
    terminal_view_js = (CONSOLE_DIR / "static" / "js" / "features" / "terminal-view.js").read_text(
        encoding="utf-8")
    live_test_panel_js = (
        CONSOLE_DIR / "static" / "js" / "features" / "live-test-panel.js").read_text(
        encoding="utf-8")
    raw_results_js = (
        CONSOLE_DIR / "static" / "js" / "features" / "raw-results.js").read_text(
        encoding="utf-8")
    search_filter_js = (
        CONSOLE_DIR / "static" / "js" / "features" / "search-filter.js").read_text(
        encoding="utf-8")
    stream_js = (CONSOLE_DIR / "static" / "js" / "features" / "live-stream.js").read_text(
        encoding="utf-8")
    store_dom_js = (
        CONSOLE_DIR / "static" / "js" / "features" / "store-dom.js").read_text(encoding="utf-8")
    pane_controls_js = (
        CONSOLE_DIR / "static" / "js" / "features" / "pane-controls.js").read_text(encoding="utf-8")
    # 终端视图已搬进功能域：这一组的静态判据在**九个文件**里找实现（谁拥有就查谁）
    # 本机偏好域（键别名 / 读写封装 / 开箱那一份）也在这条链上。
    prefs_js = (CONSOLE_DIR / "static" / "js" / "features" / "prefs.js").read_text(
        encoding="utf-8")
    app_js = (app_js_raw + terminal_view_js + live_test_panel_js + raw_results_js + search_filter_js
              + stream_js + store_dom_js + pane_controls_js + prefs_js)
    terminal_js = (CONSOLE_DIR / "static" / "js" / "model" / "terminal.js").read_text(encoding="utf-8")
    index_html = (CONSOLE_DIR / "static" / "index.html").read_text(encoding="utf-8")
    observe_py = (CONSOLE_DIR / "observe.py").read_text(encoding="utf-8")
    style_css = (CONSOLE_DIR / "static" / "style.css").read_text(encoding="utf-8")
    check(
        "终端吃实时字节块（行事件不再带 bytes_hex，只留截断标记）",
        # 终端吃的是**实时字节块**（`term/rx`）；行事件不再带 bytes_hex（两个源会抢状态机）。
        'dir="rx", bytes_hex=chunk.hex(),' in observe_py
        and 'fields["bytes_hex"] = keep.hex()' not in observe_py
        and 'fields["bytes_truncated"] = True' in observe_py
        and "RAW_BYTES_HEX_MAX = 8192" in observe_py,
        "",
    )
    check(
        "页面有终端视图容器与开关，默认仍按行显示",
        'id="termLines"' in index_html
        and 'id="terminal-raw"' in index_html
        and '.log-pane[data-source="raw"][data-terminal="1"] > .log-lines { display: none; }'
        in style_css,
        "",
    )
    check(
        "回车/换行/退格/制表按字节处理，未知序列吞掉不崩（实现在 model/terminal.js）",
        "if (byte === 0x0d)" in terminal_js
        and "if (byte === 0x0a)" in terminal_js
        and "if (byte === 0x08 || byte === 0x7f) {" in terminal_js
        and "if (byte === 0x09)" in terminal_js
        and "termCsi(state, params, String.fromCharCode(feed[at]));" in terminal_js
        and "if (byte === 0x0d)" not in app_js
        and "termCsi(state, params, String.fromCharCode(feed[at]));" not in app_js,
        "",
    )
    check(
        "分块 UTF-8 与 CSI 跨块的残尾留在状态里等下一段（不是丢掉）",
        "state.partial = feed.slice(index);" in terminal_js
        and "state.partial.length" in terminal_js
        and "new TextDecoder(\"utf-8\", { fatal: false })" in terminal_js,
        "",
    )
    check(
        "BS(0x08) 与 DEL(0x7F) 都按退格处理（只认一个就是“删了字还在”）",
        "if (byte === 0x08 || byte === 0x7f) {" in terminal_js
        and "byte < 0x20 || byte === 0x7f" not in terminal_js,
        "",
    )
    check(
        "终端只是显示层：行模型与证据一字未改",
        "termFeedEvent(event, store);" in app_js
        and "const source = store?.sources.raw || rawSource();" in app_js
        and 'add("raw", feed(store, "raw", event.line, event.ts, { defer, lineNo: event.line_no }));' in app_js,
        "",
    )
    check(
        "筛选与搜索直接作用在终端正文（与行视图同一套模型）",
        "if (filtering && hidden(text)) continue;" in terminal_js
        and "if (dedupe && previousText === text && repeatRow) {" in terminal_js
        and "const ranges = rangesOf(text) || [];" in terminal_js
        and "hidden: (text) => hiddenReason(view, text)," in app_js
        and "ranges: (text) => (re ? matchRanges(re, text) : [])," in app_js
        and "updateTerminalHits(plan.hits, plan.currentSlot, Boolean(view && view.query));" in app_js
        and '.term-row[data-repeat]::after { content: " ×" attr(data-repeat);' in
        (CONSOLE_DIR / "static" / "style.css").read_text(encoding="utf-8"),
        "",
    )
    check(
        "终端投影下「复制」复制的是屏幕可见文本（不是被遮住的行视图）",
        "function terminalVisibleText()" in app_js
        and 'if (id === "raw" && terminalOn()) {' in app_js
        and 'const host = $("termLines");' in app_js
        and 'host.querySelectorAll(".term-row")' in app_js
        and "return terminalCopyText(" in app_js
        and "function terminalCopyText(rowTexts) {" in terminal_js
        and "已复制终端" in app_js
        and 'trimeEnds' not in app_js,
        "",
    )
    check(
        "终端排版下有搜索命中清单（容器 + 逐行结构）",
        'id="result-raw"' in index_html
        and 'id="resultRows-raw"' in index_html
        and 'id="resultClear-raw"' in index_html
        and 'id="resultTitle-raw"' in index_html
        and 'id="resultNote-raw"' in index_html,
        "",
    )
    check(
        "结果层由模型算、由页面画（条件/签名/文案不在页面里）",
        "function renderRawResults()" in app_js
        and "const result = rawResultRows(source, view);" in app_js
        and "if (host.dataset.signature === signature) return;" in app_js
        and "renderRawResults();" in app_js
        and "function resultCriteria(view) {" in
        (CONSOLE_DIR / "static" / "js" / "model" / "raw-results.js").read_text(encoding="utf-8"),
        "",
    )
    check(
        "点一条命中跳回终端：文本优先、行号兜底（终端是字节重放，纯行号会差一行）",
        "function termRowForLine(lineNo, text)" in app_js
        and "const exact = trimmed.indexOf(target);" in app_js
        and "if (Number(state.lns[index]) === want) return index;" in app_js
        and "jumpToRawResult(row.line, row.text)" in app_js
        and 'item.dataset.line = String(row.line);' in app_js,
        "",
    )
    check(
        "条件变更与当前命中都会重画终端，且计数归终端自己写",
        # 三处分别住在三个域里：重画由 DOM 层触发、行视图那条在搜索域、计数归工作台控件域。
        'if (id === "raw" && terminalOn()) renderTerminalNow();' in store_dom_js
        and 'if (source.el.id === "lines-raw" && terminalOn()) renderTerminalNow();' in search_filter_js
        and 'const terminalOwns = Boolean(id === "raw" && terminalOn());'
        in pane_controls_js,
        "",
    )


    check(
        "终端默认视图由设备声明给（用户手选过则用户优先，手动开关保留）",
        "function applyTerminalProjection(observe)" in app_js
        and "const picked = app.prefs && app.prefs.terminalChoice;" in app_js
        and 'setTerminalView(picked ? picked === "on" : observe.terminal.projection === true);' in app_js
        and "applyTerminalProjection(observe);" in app_js
        and "setTerminalView(!terminalOn(), { remember: true })" in app_js
        and 'terminalChoice: saved.terminalChoice === "on" || saved.terminalChoice === "off"' in app_js,
        "",
    )
    check(
        "手动开关一个字都没删（按钮与按下态还在）",
        'id="terminal-raw"' in index_html
        and 'if (button) button.setAttribute("aria-pressed", on ? "true" : "false");' in app_js,
        "",
    )
    observe_py = (CONSOLE_DIR / "observe.py").read_text(encoding="utf-8")
    check(
        "切到终端视图时把这一窗已有的行补进去（不补就是一片空白）",
        "function backfillTerminalRows()" in app_js
        and "backfillTerminalRows();" in app_js
        and 'const lines = source ? source.lines : [];' in app_js,
        "",
    )
    check(
        "工具窗保持一条 TX 一行（不合并、不改行身份）",
        "mergeTerminalKeyLine" not in app_js
        and "TOOL_KEY_MERGE_MS" not in app_js
        and "tx_source" not in observe_py
        and 'add("tool", feed(store, "tool", event.line, event.ts, { defer, event_seq: event.event_seq }));' in app_js,
        "",
    )

    # 「hooks 漏接」这一类错：功能域从 `hooks` 里解构出来的名字，组合根装配时**必须**真的给上。
    # 漏一个，调用点就是 `undefined is not a function`，而它不一定当场报警 ——
    # 2026-11-19 真机：`line-base.js` 的 `continueLine` 要 `renderView` 把改过的最后一行
    # 重画一遍，组合根漏了这一格 ⇒ 续行只改模型、DOM 停在第一截：行视图里敲字符只出现
    # 第一个字母，终端视图（走 `term` 字节块）却一切正常。所以这里**逐个功能域**核对，
    # 而不是只盯 `renderView` 一个名字。
    missing_hooks = []
    for feature_path in sorted((CONSOLE_DIR / "static" / "js" / "features").glob("*.js")):
        feature_text = feature_path.read_text(encoding="utf-8")
        factory = re.search(r"function (create\w+Feature)\(", feature_text)
        names = re.search(r"const \{([^}]*)\} = hooks;", feature_text, re.S)
        if not factory or not names:
            continue
        call = re.search(
            re.escape(factory.group(1)) + r"\(\{(.*?)\n\}\);", app_js, re.S
        )
        if not call:
            missing_hooks.append(f"{feature_path.name}：组合根没装配")
            continue
        for name in (part.strip() for part in names.group(1).split(",")):
            if not name:
                continue
            # 两种写法都算给上了：`name: ...`（包一层）与 `name,`（对象简写）。
            if not re.search(r"(?:^|[\s{,])\s*%s\s*[:,}]" % re.escape(name), call.group(1), re.M):
                missing_hooks.append(f"{feature_path.name} → {name}")
    check(
        "每个功能域从 hooks 解构出来的名字，组合根都真的给上了（漏一个就是静默不重画）",
        not missing_hooks,
        "；".join(missing_hooks),
    )


    moved = [
        "termState", "termReset", "terminalOn", "setTerminalView", "backfillTerminalRows",
        "applyTerminalProjection", "termApplyBytes", "termFeedEvent", "termFeedLineLegacy",
        "termRawView", "updateTerminalHits", "renderTerminalNow",
    ]
    left = [name for name in moved if re.search(r"^function %s\(" % name, app_js_raw, re.M)]
    check("终端视图的实现只在功能域里（组合根不留第二份）", not left, "；".join(left))

    moved_results = [
        "rawResultSource", "renderRawResults", "termRowForLine", "highlightTerminalRow",
        "jumpToRawResult", "wireResultLayer",
    ]
    left_results = [
        name for name in moved_results if re.search(r"^function %s\(" % name, app_js_raw, re.M)
    ]
    check("结果层的实现只在功能域里（组合根不留第二份）", not left_results, "；".join(left_results))

    moved_layout = [
        "applyLayout", "applyRowLayout", "applyStagePaneDefault", "collapsePane", "equalizePanes",
        "expandAllPanes", "expandPane", "paneCollapsed", "setFocus", "setSplit",
        "syncGeometryVariables", "viewportIsLaidOut", "wireFloatingControls", "wirePaneRails",
        "wireSplitBar",
    ]
    left_layout = [
        name for name in moved_layout if re.search(r"^function %s\(" % name, app_js_raw, re.M)
    ]
    check("布局形态的实现只在功能域里（组合根不留第二份）", not left_layout, "；".join(left_layout))

    moved_reading = [
        "savePrefs", "applyPrefs", "bumpFont", "jumpToLatest", "togglePause", "clearReadingHeight",
        "applyReadingHeight", "readingPane", "paneChromeHeight", "paneGapParts",
        "syncPaneViewportBudget", "syncPaneFootHeight", "paneRowCount", "settlePaneTails",
        "alignReadingPosition", "reapplyReadingPosition", "alignHint", "setAllFindsFolded",
    ]
    left_reading = [
        name for name in moved_reading if re.search(r"^function %s\(" % name, app_js_raw, re.M)
    ]
    check("阅读偏好的实现只在功能域里（组合根不留第二份）", not left_reading, "；".join(left_reading))

    moved_search = [
        "moduleOptions", "refreshModuleOptions", "hasSelectionIn", "toggleExclude", "paneNotice",
        "refreshView", "paintCurrentHit", "gotoHit", "copyText", "terminalVisibleText",
        "copyView", "selectAllInPane", "clearCriteria", "altClickExpand", "focusPaneSearch",
        "setFindFolded", "closeMenus", "setLastPane", "menuLabel", "menuButton", "buildMenu",
    ]
    left_search = [
        name for name in moved_search if re.search(r"^function %s\(" % name, app_js_raw, re.M)
    ]
    check("搜索/过滤/复制的实现只在功能域里（组合根不留第二份）", not left_search,
          "；".join(left_search))

    moved_stage = [
        "renderSteps", "resetTestSteps", "applyTestStep", "applyTestRefs", "restoreSessionStages",
        "useLiveStageBatch", "syncLiveStageConclusion", "restoreLiveStagesFromState",
        "stageListHost", "wireStagePane", "toggleStagePause", "stageJumpToLatest",
        "stageVisibleItems", "applyStageFilter", "stageMarkHit", "stageGotoHit", "stageIndicators",
        "renderStepCards", "scheduleStepTicker",
    ]
    left_stage = [
        name for name in moved_stage if re.search(r"^function %s\(" % name, app_js_raw, re.M)
    ]
    check("阶段卡与阶段窗的实现只在功能域里（组合根不留第二份）", not left_stage,
          "；".join(left_stage))

    moved_range = [
        "cancelWindow", "windowRangesAfter", "shiftTimes", "planHeadPartial", "loadWindowRange",
        "loadWindowTail", "loadOlderWindow", "applyHistoricalSources",
    ]
    left_range = [
        name for name in moved_range if re.search(r"^function %s\(" % name, app_js_raw, re.M)
    ]
    check("区间窗口运行时的实现只在功能域里（组合根不留第二份）", not left_range,
          "；".join(left_range))

    moved_full_search = [
        "searchEvidenceMap", "searchEntity", "cancelSearchPoll", "renderFullSearchStatus",
        "startFullSearch", "wireFullSearch", "preferredSearchEvidence", "renderFullSearchChoices",
        "renderFullSearchResults", "markChosenHit", "pollFullSearch", "cancelFullSearch",
        "focusPaneOnQuery", "gotoSearchHit",
    ]
    left_full_search = [
        name for name in moved_full_search if re.search(r"^function %s\(" % name, app_js_raw, re.M)
    ]
    check("全文件搜索运行时的实现只在功能域里（组合根不留第二份）", not left_full_search,
          "；".join(left_full_search))

    moved_stream = [
        "handleEvent", "scheduleFlush", "flushRealtime", "nowMs", "updateShedIndicator",
        "applyEvent", "updateStepFromEvent", "rebaseEventCursor", "connectStream",
    ]
    left_stream = [
        name for name in moved_stream if re.search(r"^function %s\(" % name, app_js_raw, re.M)
    ]
    check("实时流（SSE）的实现只在功能域里（组合根不留第二份）", not left_stream,
          "；".join(left_stream))

    moved_locate = [
        "locateStage", "locatePaneLines", "locateContextLines", "markEventSeqRow",
        "markLineRange", "centerLineInPane", "scrollLineIntoView",
    ]
    left_locate = [
        name for name in moved_locate if re.search(r"^function %s\(" % name, app_js_raw, re.M)
    ]
    check("定位与滚动的实现只在功能域里（组合根不留第二份）", not left_locate,
          "；".join(left_locate))
    # 证据引用 → 窗口 id 的对照表随实现一起搬走：组合根不再持有第二份。
    check(
        "定位与滚动：来源→窗口的对照表随实现搬进功能域",
        "PANE_FOR_EVIDENCE_REF = {" not in app_js_raw
        and 'PANE_FOR_EVIDENCE_REF = { tool: "tool"' in (
            CONSOLE_DIR / "static" / "js" / "features" / "locate-scroll.js"
        ).read_text(encoding="utf-8"),
        "",
    )

    moved_views = [
        "createLogView", "createLogViews", "viewFor", "stageBag", "attachedViewOf",
        "attachedView", "storeFor", "receivingView", "receivingStore",
    ]
    left_views = [
        name for name in moved_views if re.search(r"^function %s\(" % name, app_js_raw, re.M)
    ]
    check("三个模式各一份四窗内容的实现只在功能域里（组合根不留第二份）", not left_views,
          "；".join(left_views))
    # 四窗的 store 本身仍留在组合根（接线启动时就捕获它），且全页只有这一份字面量。
    check(
        "四窗的 store 只有一份，且仍在组合根",
        app_js_raw.count("const attachedLog = { sources: viewFor(app.mode).sources };") == 1,
        "",
    )
    # 串口半行续写与别的行事件同住一个域：组合根不再留第二份。
    check(
        "行号基准：串口半行续写只在功能域里",
        not re.search(r"^function continueLine\(", app_js_raw, re.M)
        and "function continueLine(" in (
            CONSOLE_DIR / "static" / "js" / "features" / "line-base.js"
        ).read_text(encoding="utf-8"),
        "",
    )


def check_frontend_models_live_outside_the_page() -> None:
    """前端纯模型分文件装载：页面按序引入、app.js 不留第二份实现、静态子目录与 gzip 可用。"""
    print("\n[12] 前端纯模型：分文件装载、唯一实现、静态子目录与 gzip")
    static_dir = CONSOLE_DIR / "static"
    app_js = (static_dir / "app.js").read_text(encoding="utf-8")
    index_html = (static_dir / "index.html").read_text(encoding="utf-8")
    model_dir = static_dir / "js" / "model"
    models = sorted(item.name for item in model_dir.glob("*.js"))
    check("模型文件在 static/js/model 下", {"sources.js", "format.js", "search.js", "terminal.js", "raw-results.js"} <= set(models), str(models))
    # 工作区命名空间（MULTIOBS-001 并排地基）：新建模型文件必须登记在模型目录且先于 app.js。
    check("工作区命名空间模型在模型目录里", "workspace-dom.js" in models, str(models))
    # 每设备一份工作区：第二份必须是**同一套渲染代码 + 另一份 DOM/store**（不另写简化版）。
    device_ws = (static_dir / "js" / "features" / "device-workspace.js").read_text(encoding="utf-8")
    check(
        "第二份工作区复用同一套行渲染（不自建行节点）",
        "createStoreDomFeature" in device_ws
        and "createLogStore" in device_ws
        and "scopedId" in device_ws
        and "createElement(\"div\")" not in device_ws,
        "",
    )
    check(
        "第二份工作区按命名空间取元素（不按全局 id 抢主工作区的节点）",
        "document.getElementById(scopedId(id, key))" in device_ws
        and "document.getElementById(id)" not in device_ws,
        "",
    )
    # 已接的域：暂停/跳尾/未读药丸。冻结的是**画面**，行照旧进模型（与主工作区同一套语义）。
    check(
        "第二份工作区的暂停只冻结画面（行照旧进模型，暂停与继续都走既有状态动作）",
        "setPaused(store, id, paused)" in device_ws
        and "const added = source.paused ? 0 : entry.domFeature.renderPending" in device_ws
        and "setPaused: globalThis.PWModelLogStore.setPaused" in app_js,
        "",
    )
    check(
        "第二份工作区保留已接的行流控件（终端/暂停/跳尾/下载/统计），未接的工具栏控件不克隆",
        ".pending-pill" not in device_ws
        and ':not([id^="terminal-"])' in device_ws
        and ':not([id^="pause-"])' in device_ws
        and ':not([id^="tail-"])' in device_ws
        and ':not([id^="download-"])' in device_ws
        and ':not([id^="stat-"])' in device_ws,
        "",
    )
    # 搜索/筛选/折叠筛选行：**复用两个真身功能域**（同一工厂），不另写投影或搜索实现。
    pane_controls_js = (
        static_dir / "js" / "features" / "pane-controls.js").read_text(encoding="utf-8")
    check(
        "第二份工作区的搜索/折叠复用搜索域与控件域的真身（不自建第二套投影）",
        "createPaneControlsFeature({" in device_ws
        and "createSearchFilterFeature({" in device_ws
        and "updateLogIndicators: () => refreshControls(entry)" in device_ws
        and "renderView: (target, id) => entry.domFeature.renderView(target, id)" in device_ws,
        "",
    )
    # 页面根上那个“收起多少筛选行就还多少高度”的变量只能有一个写入口，且额外工作区不写。
    check(
        "折叠高度变量只有一个写入口（主工作区写页面根，额外工作区不写）",
        "foldGain(gain, foldedCount)" in pane_controls_js
        and "document.documentElement.style.setProperty" not in pane_controls_js
        and "foldGain: () => {}" in device_ws
        and '"--pane-fold-gain"' in app_js,
        "",
    )
    # 下载与统计按实例：证据会话由调用方**按路**下发（需求 §4：下载属于所属设备）。
    check(
        "第二份工作区的下载/统计按实例（证据会话按路下发）",
        "source.link = dom(`download-${id}`)" in device_ws
        and "source.stat = dom(`stat-${id}`)" in device_ws
        and "evidenceSession: () => entry.evidence" in device_ws
        and "function setEvidence(" in device_ws
        and "evidenceRouteWorkspace: (...args) => deviceWorkspace.setEvidence(...args)" in app_js,
        "",
    )
    # 终端视图同样按实例（行来源由这一份自己的 store 给），样式不按主工作区 id 写死。
    style_css = (static_dir / "style.css").read_text(encoding="utf-8")
    check(
        "第二份工作区的终端视图复用终端域真身（行来源按实例）",
        "createTerminalViewFeature({" in device_ws
        and "rawSource: () => entry.store.sources.raw" in device_ws
        and "createTerminalViewFeature: globalThis.PWFeatureTerminalView"
        in app_js,
        "",
    )
    check(
        "终端视图的显隐按 data-source 匹配（克隆工作区同样生效）",
        '#pane-raw[data-terminal="1"]' not in style_css
        and '.log-pane[data-source="raw"][data-terminal="1"] .term-view' in style_css,
        "",
    )
    # 命令输入按实例：发送落到这一路自己的实例（`capturingId` 在模型里闭包的是页面全局 app）。
    check(
        "第二份工作区的命令输入按实例（键盘归属与发送落点都读自己那份状态）",
        "createCommandInputFeature({" in device_ws
        and "capturingId: () => {" in device_ws
        and "models.command.CAPTURE_PANES.includes(capture)" in device_ws
        and "entry.command.wirePaneCapture()" in device_ws
        and "routeWorkspace: (...args) => deviceWorkspace.setRoute(...args)" in app_js,
        "",
    )
    # 每设备一套窗口的前提是 **id 不重名**（基线里 `observeLineEnding` 曾经有两份）。
    page_ids = re.findall(r'\bid="([^"]+)"', index_html)
    duplicated = sorted({name for name in page_ids if page_ids.count(name) > 1})
    check("页面里没有重名 id（两套窗口的前提）", not duplicated, "；".join(duplicated[:5]))
    tags = re.findall(r'<script src="(/static/[^"]+)"', index_html)
    check(
        "页面先装模型、最后装 app.js",
        "/static/js/model/sources.js" in tags
        and "/static/js/model/format.js" in tags
        and "/static/js/model/workspace-dom.js" in tags
        and tags.index("/static/js/model/workspace-dom.js") < tags.index("/static/app.js")
        and "/static/js/model/search.js" in tags
        and "/static/js/model/terminal.js" in tags
        and "/static/js/model/raw-results.js" in tags
        and tags.index("/static/js/model/sources.js") < tags.index("/static/app.js")
        and tags.index("/static/js/model/format.js") < tags.index("/static/app.js")
        and tags.index("/static/js/model/log-filter.js") < tags.index("/static/js/model/raw-results.js")
        and tags.index("/static/js/model/locate.js") < tags.index("/static/js/model/search.js")
        and tags.index("/static/js/model/search.js") < tags.index("/static/app.js")
        and tags.index("/static/js/model/terminal.js") < tags.index("/static/app.js")
        and tags.index("/static/js/model/raw-results.js") < tags.index("/static/app.js")
        and tags[-1] == "/static/app.js",
        str(tags),
    )
    # 第二份工作区：必须在 store-dom 之后、app.js 之前装载（它要用前者的工厂）。
    check(
        "第二份工作区装载在 store-dom 之后、app.js 之前",
        "/static/js/features/device-workspace.js" in tags
        and tags.index("/static/js/features/store-dom.js")
        < tags.index("/static/js/features/device-workspace.js")
        < tags.index("/static/app.js"),
        str(tags[-4:]),
    )
    check(
        "app.js 只解构命名空间",
        "= globalThis.PWModelFormat" in app_js and "= globalThis.PWModelSources" in app_js
        and "= globalThis.PWModelSearch" in app_js and "= globalThis.PWModelTerminal" in app_js
        and "= globalThis.PWModelRawResults" in app_js,
        "",
    )
    log_source_js = (model_dir / "log-source.js").read_text(encoding="utf-8")
    # 画行正文的两处都在功能域里：命中清单在结果层域，行正文套 DOM 在工作台 DOM 层域。
    raw_results_js = (
        static_dir / "js" / "features" / "raw-results.js").read_text(encoding="utf-8")
    store_dom_js = (static_dir / "js" / "features" / "store-dom.js").read_text(encoding="utf-8")
    page_js = app_js + raw_results_js + store_dom_js
    full_search_js = (static_dir / "js" / "features" / "full-search.js").read_text(encoding="utf-8")
    check(
        "行正文按终端语义画（退格真的删字，不把控制字节摆出来）",
        "function visibleLineText(text)" in log_source_js
        and "visibleLineText," in log_source_js
        and "function appendLineBody(node, text, ranges)" in store_dom_js
        and "appendLineBody(node, item.text, item.ranges)" in store_dom_js
        and "appendLineBody(node, item.text, null)" in store_dom_js
        and "appendLineBody(body, row.text, row.ranges)" in page_js
        and "node.textContent = visibleControls(item.text)" not in page_js,
        "",
    )
    check(
        "一条行事件只长一行（行内 CR 不再被当成换行，否则行号映射会漂）",
        'clean.replace(/\\r\\n?/g, "\\n")' not in log_source_js
        and 'clean.split("\\n")' in log_source_js,
        "",
    )
    moved = (
        "toEpochMs", "beijingParts", "beijingClock", "beijingStamp", "parseLine", "isErrorLine",
        "lineTime", "formatDuration", "byteUnits", "compactDuration", "shortTime", "shortSha",
        # 全文件搜索的纯函数（`js/model/search.js`）：文案、Range 与找行都不再留在页面里。
        "searchHitLabel", "searchJumpRange", "searchRunningText", "searchDoneText",
        "searchTextCandidates", "findLineIndex",
        # 终端状态机（`js/model/terminal.js`）：字节 → 行×列的重放全在那一份里。
        "createTermState", "termRowChars", "termWriteChar", "termNewline", "termEraseToEnd",
        "termClearScreen", "termCsi", "termHexBytes", "termSnapshotRows",
    )
    second = [name for name in moved if re.search(r"^function %s\(" % name, app_js, re.M)]
    check("app.js 里没有第二份实现", not second, "；".join(second))
    check(
        "搜索结果、证据候选与范围都从模型里取（不是页面自己算）",
        # 三个薄包装搬进全文件搜索域（`full-search.js`）⇒ 在那里查，组合根不许留第二份。
        "searchPaneIn(evidence, searchEvidenceMap())" in full_search_js
        and "searchEvidenceChoicesIn(rows, Object.values(searchEvidenceMap()))" in full_search_js
        and "largestSearchEvidenceIn(rows, Object.values(searchEvidenceMap()))" in full_search_js
        and "searchPaneIn(" not in app_js,
        "",
    )
    check(
        "窗口清单只有一份",
        "const SOURCES = [" not in app_js
        and "const SOURCES = [" in (model_dir / "sources.js").read_text(encoding="utf-8"),
        "",
    )
    check(
        "模型不碰 DOM / 网络 / 存储 / 定时器",
        not re.search(r"\b(document|fetch|EventSource|localStorage|sessionStorage|setTimeout|setInterval)\b",
                      (model_dir / "format.js").read_text(encoding="utf-8")
                      + (model_dir / "sources.js").read_text(encoding="utf-8")
                      + (model_dir / "workspace-dom.js").read_text(encoding="utf-8")
                      + (model_dir / "search.js").read_text(encoding="utf-8")
                      + (model_dir / "terminal.js").read_text(encoding="utf-8")
                      + (model_dir / "raw-results.js").read_text(encoding="utf-8")),
        "",
    )
    terminal_view_js = (static_dir / "js" / "features" / "terminal-view.js").read_text(encoding="utf-8")
    check(
        "终端状态机只有一份：页面只把字节转发进模型",
        "function termApplyBytes(bytes) {\n  termApplyBytesInto(termState(), bytes);\n  return termState();\n}"
        in terminal_view_js
        and "termApplyBytesInto(state, termHexBytes(event.bytes_hex))" in terminal_view_js
        and "termApplyBytesInto(state, new TextEncoder()" in terminal_view_js,
        "",
    )
    body = "const value = 1;\n".encode("utf-8") * 200
    packed = console_server.pack_static(body, ".js")
    check("文本资源会压得比原文小", packed is not None and len(packed) < len(body), "")
    check("二进制资源不压", console_server.pack_static(b"\x00" * 4096, ".bin") is None, "")
    check("太小的资源不压", console_server.pack_static(b"x", ".js") is None, "")
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        (root / "js").mkdir()
        (root / "a.js").write_text("a", encoding="utf-8")
        before = console_server.static_stamp(root)
        (root / "js" / "m.js").write_text("m", encoding="utf-8")
        check("子目录里的新文件也会改变静态指纹", before != console_server.static_stamp(root), "")
    assembled = console_server.build_demo_assembly()
    running = Running(assembled)
    try:
        status, text = running.text("/static/js/model/format.js")
        check("GET /static/js/model/format.js = 200", status == 200 and "PWModelFormat" in text, str(status))
        status, _ = running.text("/static/js/model/../../server.py")
        check("越界的静态路径 404", status == 404, str(status))
        request = urllib.request.Request(
            f"http://127.0.0.1:{running.port}/static/app.js", headers={"Accept-Encoding": "gzip"}
        )
        with running.opener.open(request, timeout=30) as response:
            check("请求带 gzip 时压着发", response.headers.get("Content-Encoding") == "gzip", str(response.headers))
        request = urllib.request.Request(
            f"http://127.0.0.1:{running.port}/static/app.js", headers={"Accept-Encoding": "identity"}
        )
        with running.opener.open(request, timeout=30) as response:
            check("不请求 gzip 时原样发", response.headers.get("Content-Encoding") is None, "")
            check("静态资源仍然不缓存", response.headers.get("Cache-Control") == "no-store", "")
    finally:
        running.close()


def check_transport_is_the_only_way_out() -> None:
    """联网只有一个出口：页面里不再有 `fetch(` 与 `new EventSource`，全部走 transport。"""
    print("\n[13] 传输层唯一出口：页面只经 `static/js/transport/client.js` 联网")
    static_dir = CONSOLE_DIR / "static"
    app_js = (static_dir / "app.js").read_text(encoding="utf-8")
    client_js = (static_dir / "js" / "transport" / "client.js").read_text(encoding="utf-8")
    range_window_js = (static_dir / "js" / "features" / "range-window.js").read_text(encoding="utf-8")
    index_html = (static_dir / "index.html").read_text(encoding="utf-8")
    check("页面里没有直接的 fetch(", "fetch(" not in app_js, "")
    check("页面里没有直接的 EventSource", "new EventSource" not in app_js, "")
    check(
        "页面从 PWTransport 取名字",
        "} = globalThis.PWTransport;" in app_js
        and "return jsonGet(url, viewHeaders())" in app_js
        and "return jsonPost(url, body, viewHeaders())" in app_js,
        "",
    )
    check(
        "HTTP 与 SSE 都在 transport 里（上传字节也算这里的一个出口）",
        client_js.count("await fetch(") == 5
        and client_js.count("new EventSource(") == 1
        and "jsonGet" in client_js and "jsonPost" in client_js and "rangeGet" in client_js
        and "postBlob" in client_js,
        "fetch=%d" % client_js.count("await fetch("),
    )
    check(
        "transport 在 app.js 之前装载",
        '/static/js/transport/client.js' in index_html
        and index_html.index('/static/js/transport/client.js') < index_html.index('/static/app.js'),
        "",
    )
    check(
        "transport 不碰 DOM / 存储 / 定时器",
        not re.search(r"\b(document|localStorage|sessionStorage|setTimeout|setInterval)\b", client_js),
        "",
    )
    check(
        "区间装载仍读得到 Content-Range 与行号基准",
        # 区间装载已搬进功能域（`range-window.js`）⇒ 这两个响应头在拥有它的文件里读。
        "header: (name) => response.headers.get(name)" in client_js
        and 'response.header("Content-Range")' in range_window_js
        and 'response.header("X-Line-Base")' in range_window_js,
        "",
    )


def check_preferences_keep_the_old_key_working() -> None:
    """本机偏好的新键是 `ba.*`，`pw.*` 保留为兼容别名：读 ba 优先、写两份都写。"""
    print("\n[14] 偏好键兼容：`ba.*` 是新的，`pw.*` 仍读写")
    static_dir = CONSOLE_DIR / "static"
    app_js = (static_dir / "app.js").read_text(encoding="utf-8")
    # 偏好的键别名与读写封装已搬进本机偏好域（`prefs.js`）⇒ 这一组查它，同时盯住组合根不长第二份。
    prefs_js = (static_dir / "js" / "features" / "prefs.js").read_text(encoding="utf-8")
    index_html = (static_dir / "index.html").read_text(encoding="utf-8")
    doctor_html = (static_dir / "doctor.html").read_text(encoding="utf-8")
    doctor_js = (static_dir / "doctor.js").read_text(encoding="utf-8")
    check(
        "页面有键别名与读写封装",
        "function prefAliasKey(key)" in prefs_js
        and 'replace(/^pw\\./, "ba.")' in prefs_js
        and "function readPref(key, strict = false)" in prefs_js
        and "function writePref(key, value, strict = false)" in prefs_js
        and "function readPref(" not in app_js and "function writePref(" not in app_js,
        "",
    )
    direct = [line.strip() for line in prefs_js.splitlines()
              if "localStorage.getItem(" in line or "localStorage.setItem(" in line]
    check(
        "页面其余地方只经封装读写（不许绕过双写）",
        len(direct) == 4 and all("prefAliasKey" in line or line.endswith("getItem(key);") or line.endswith("setItem(key, value);") for line in direct),
        str(direct)[:160],
    )
    check(
        "两处主题引导都先读 ba.theme 再退 pw.theme",
        "localStorage.getItem('ba.theme')" in index_html and "localStorage.getItem('pw.theme')" in index_html
        and "localStorage.getItem('ba.theme')" in doctor_html and "localStorage.getItem('pw.theme')" in doctor_html,
        "",
    )
    check(
        "体检页写主题时两份都写",
        'THEME_ALIAS_KEY = "ba.theme"' in doctor_js
        and "setItem(THEME_ALIAS_KEY, next)" in doctor_js
        and "setItem(THEME_KEY, next)" in doctor_js
        and "getItem(THEME_ALIAS_KEY)" in doctor_js,
        "",
    )


def check_run_preview_summarizes_before_start() -> None:
    """启动前在页面内给出「本次将执行」的稳定摘要：只写文字、不触发动作、也不靠原生确认框。"""
    print("\n[15] 本次将执行：页面内摘要（与选择同源）")
    static_dir = CONSOLE_DIR / "static"
    app_js = (static_dir / "app.js").read_text(encoding="utf-8")
    # “本次将执行”那一行由服务端状态域在每轮回读后重算 ⇒ 它的调用点查那个文件；
    # 摘要本身与覆盖确认住在受控动作域（`run-actions.js`）。
    for _extra in ("server-state.js", "run-actions.js"):
        app_js += (static_dir / "js" / "features" / _extra).read_text(encoding="utf-8")
    index_html = (static_dir / "index.html").read_text(encoding="utf-8")
    style_css = (static_dir / "style.css").read_text(encoding="utf-8")
    runs_js = (static_dir / "js" / "model" / "runs.js").read_text(encoding="utf-8")
    check(
        "页面有一行摘要（可访问地声明它是状态）",
        'id="runPreview"' in index_html
        and 'role="status"' in index_html and 'aria-live="polite"' in index_html
        and 'class="run-preview"' in index_html,
        "",
    )
    check(
        "文字在纯模型里，页面只递当前选择",
        "function runPreviewLine(input)" in runs_js and "function runPreviewText()" in app_js,
        "",
    )
    check(
        "只在内容变了才写 DOM（不逐轮询播报）",
        "if (box.textContent !== line) box.textContent = line;" in app_js,
        "",
    )
    check(
        "跟着选择与采集时长更新，且不触发动作",
        "renderRunPreview();" in app_js
        and '$("observeSeconds").addEventListener("input", renderRunPreview);' in app_js
        and "本次将执行：先选好固件与套件" in app_js,
        "",
    )
    check("样式定了高度与省略号（不推动下面布局）", ".run-preview {\n" in style_css and "text-overflow: ellipsis;" in style_css, "")


def check_dangerous_actions_confirm_in_page() -> None:
    """危险动作在**页面内**确认：设备 / 固件 / 危险动作 / 后果四类事实，默认焦点在「取消」。"""
    print("\n[16] 危险动作：页面内确认层（不再用原生 confirm）")
    static_dir = CONSOLE_DIR / "static"
    app_js = (static_dir / "app.js").read_text(encoding="utf-8")
    # 确认层与“只说四类事实”的那几句都搬进受控动作域（`run-actions.js`）。
    app_js += (static_dir / "js" / "features" / "run-actions.js").read_text(encoding="utf-8")
    index_html = (static_dir / "index.html").read_text(encoding="utf-8")
    style_css = (static_dir / "style.css").read_text(encoding="utf-8")
    check(
        "页面里有确认层（dialog + 取消/确认按钮）",
        'id="riskDialog"' in index_html and 'id="riskBody"' in index_html
        and 'id="riskCancel"' in index_html and 'id="riskOk"' in index_html
        and 'aria-labelledby="riskTitle"' in index_html,
        "",
    )
    check(
        "确认走页面内对话框，原生 confirm 只剩兼容兜底",
        "function confirmRisk(lines)" in app_js
        and app_js.count("window.confirm(") == 1
        and "typeof dialog.showModal" in app_js,
        "window.confirm 次数=%d" % app_js.count("window.confirm("),
    )
    check(
        "确认只说四类事实，不列项目包/探针命令",
        'dangers.push("烧录固件并覆盖设备 Flash")' in app_js
        and 'dangers.push("显式复位设备")' in app_js
        and "危险动作：" in app_js and "后果：" in app_js
        and "项目包：" not in app_js.split("async function requestRun()", 1)[1].split("async function cancelRun()", 1)[0],
        "",
    )
    check(
        "默认焦点落在「取消」",
        '($("riskCancel") || dialog).focus();' in app_js
        and ".risk-dialog {" in style_css and ".risk-dialog::backdrop" in style_css,
        "",
    )


def check_empty_enter_still_sends_a_newline() -> None:
    """命令框按回车且内容为空时：发一个换行（不是静默什么都不做）。"""
    print("\n[17] 命令框：空回车也要真的发出去")
    # 命令框已搬进功能域：这一组查的是**实现**，所以直接读拥有它的那个文件。
    app_js = (CONSOLE_DIR / "static" / "js" / "features" / "command-input.js").read_text(
        encoding="utf-8")
    body = app_js.split("async function consoleSend() {", 1)[1].split("function wireConsoleInput()", 1)[0]
    check(
        "空内容走按键路径（不是 return）",
        'if (!text.trim()) {' in body
        and 'postJson("/api/observe/keys"' in body
        and 'key: "Enter"' in body,
        "",
    )
    check(
        "没连接时说明为什么没发（不再无声）",
        "没有连接设备：先选定设备并连接，再发字节" in body and "captureConnected()" in body,
        "",
    )
    check(
        "发出去之后如实报字节数与显示",
        "已发送 ${sent.length} B：${sent.display}" in body,
        "",
    )


def check_backspace_is_selectable() -> None:
    """退格键发哪个字节可选：有的 shell 只认 0x08，有的只认 0x7F。"""
    print("\n[18] 命令框：退格键可选 DEL 或 BS")
    index_html = (CONSOLE_DIR / "static" / "index.html").read_text(encoding="utf-8")
    prefs_js = (CONSOLE_DIR / "static" / "js" / "features" / "prefs.js").read_text(
        encoding="utf-8")
    app_js = (CONSOLE_DIR / "static" / "app.js").read_text(encoding="utf-8")
    # 发送路径已搬进命令输入域，偏好的读取搬进本机偏好域（`prefs.js`）⇒ 三处一起查。
    page_js = (app_js + prefs_js
               + (CONSOLE_DIR / "static" / "js" / "features" / "command-input.js").read_text(
                   encoding="utf-8"))
    observe_py = (CONSOLE_DIR / "observe.py").read_text(encoding="utf-8")
    center_py = (CONSOLE_DIR / "observe_center.py").read_text(encoding="utf-8")
    server_py = (CONSOLE_DIR / "server.py").read_text(encoding="utf-8")
    check(
        "页面有退格键选择器（del / bs 两个选项）",
        'id="observeBackspace"' in index_html
        and 'value="del"' in index_html
        and 'value="bs"' in index_html,
        "",
    )
    keys_posts = page_js.count('postJson("/api/observe/keys"')
    with_bs = page_js.count("backspace: currentBackspace()")
    check(
        "两条发键路径都带上退格键选择",
        keys_posts >= 2 and with_bs >= 2,
        f"发键 {keys_posts} 处 / 带 backspace {with_bs} 处",
    )
    check(
        "选择记进偏好（刷新后还在）",
        'saved.backspace === "bs" ? "bs" : "del"' in page_js
        and "app.prefs.backspace = currentBackspace()" in page_js,
        "",
    )
    check(
        "服务端把 backspace 透传给发键",
        "def send_keys(self, keys: object, backspace: object = None, *," in observe_py
        and 'body.get("backspace")' in server_py,
        "",
    )
    check(
        "中心层也把 backspace 往下传（漏一层就是 500）",
        # 守**意图**：中心层的 `send_keys` 收下 backspace 并原样交给那一路会话。
        # 不钉整行字面量 —— MULTIOBS-001 / M1 起它多了一个可选的 `instance_id`，
        # 钉形状会让一次合法的签名扩展变成假红。
        "def send_keys(" in center_py
        and "backspace: object = None" in center_py
        and "send_keys(keys, backspace, expected_session=expected_session, expected_opens=expected_opens)" in center_py
        and "self.observe.send_keys(" in server_py,
        "",
    )
    sys.path.insert(0, str(CONSOLE_DIR))
    try:
        import console_input  # noqa: PLC0415

        bs_payload, _, _ = console_input.build_keys_payload(
            [{"key": "Backspace"}], line_ending="crlf", backspace="bs"
        )
        del_payload, _, _ = console_input.build_keys_payload(
            [{"key": "Backspace"}], line_ending="crlf", backspace="del"
        )
        enter_cr, _, _ = console_input.build_keys_payload(
            [{"key": "Enter"}], line_ending="cr"
        )
        enter_crlf, _, _ = console_input.build_keys_payload(
            [{"key": "Enter"}], line_ending="crlf"
        )
    finally:
        if str(CONSOLE_DIR) in sys.path:
            sys.path.remove(str(CONSOLE_DIR))
    check(
        "bs 发 0x08、del 发 0x7F（不是同一个字节）",
        bs_payload == b"\x08" and del_payload == b"\x7f",
        f"bs={bs_payload!r} del={del_payload!r}",
    )
    observe_py = (CONSOLE_DIR / "observe.py").read_text(encoding="utf-8")
    bench_py = (CONSOLE_DIR / "bench_target.py").read_text(encoding="utf-8")
    check(
        "终端回车用自己那条声明（拿设备协议的 crlf 顶上＝一条命令跑两遍）",
        enter_cr == b"\r" and enter_crlf == b"\r\n"
        and 'line_ending=terminal_enter_ending(target),' in observe_py
        and '"enter_ending": normalize_line_ending(terminal_enter_ending(target)),' in observe_py
        and 'terminal_enter_ending="cr"' in bench_py
        and "def terminal_enter_ending(target: Any) -> str:" in observe_py,
        f"cr={enter_cr!r} crlf={enter_crlf!r}",
    )


def check_report_download_link() -> None:
    """断言区给 report.json 直达下载入口（服务端一直支持，缺的只是页面这一条链接）。

    ⚠️ 判据分两半：**页面真的有入口**（形状与生成路径），以及**入口真的能用**
    （真服务 → 200 + 附件名 + 内容就是这次 run 的报告）。只查字符串会把“链接写死了
    但指向别的 run”放过去。
    """
    print("\n[19] 断言区：report.json 直达下载")
    index_html = (CONSOLE_DIR / "static" / "index.html").read_text(encoding="utf-8")
    app_js = (CONSOLE_DIR / "static" / "app.js").read_text(encoding="utf-8")
    # 断言渲染已搬进运行面板域（`run-panels.js`）⇒ 这一组查那个文件。
    panels_js = (CONSOLE_DIR / "static" / "js" / "features" / "run-panels.js").read_text(
        encoding="utf-8")
    check(
        "断言区有证据链接容器，且排在结论之前",
        'id="assertLinks"' in index_html
        and index_html.index('id="assertLinks"') < index_html.index('id="paneAssert"'),
        "",
    )
    body = panels_js.split("function renderAssertions(assertions) {", 1)[1].split("\n}", 1)[0]
    check(
        "链接由结论渲染这一条路生成（不是写死的静态 <a>）",
        "/api/runs/${encodeURIComponent(app.viewing)}/evidence/report.json?download=1" in body
        and 'a.textContent = "report.json"' in body,
        "",
    )
    check(
        "只有正在看一次 run 时才给链接（没有对象就不编一个）",
        "if (app.viewing) {" in body,
        "",
    )

    work = Path(tempfile.mkdtemp(prefix="pw-report-link-"))
    runs = work / "runs"
    directory = runs / "20260101-120000-link-demo"
    directory.mkdir(parents=True)
    (directory / "raw.bin").write_bytes(b"BOOT ok\r\n")
    (directory / "decoded.log").write_bytes(b"BOOT ok\n")
    (directory / "manifest.json").write_text('{"schema": 1}', encoding="utf-8")
    report = {
        "schema": 1,
        "run_id": directory.name,
        "result": "PASS",
        "assertions": [{"id": "demo", "status": "pass"}],
    }
    (directory / "report.json").write_text(
        json.dumps(report, ensure_ascii=False), encoding="utf-8"
    )
    assembled = console_server.build_live_assembly(
        runs,
        sessions_dir=work / "ses",
        imports_dir=work / "imp",
        sniff_dir=work / "sniff",
    )
    running = Running(assembled)
    try:
        status, payload = running.call("GET", f"/api/runs/{directory.name}")
        check(
            "打开 run 的详情接口读出这一份报告（链接出现的前提）",
            status == 200 and bool(payload.get("report")),
            str(status),
        )
        request = urllib.request.Request(
            f"http://127.0.0.1:{running.port}/api/runs/{directory.name}"
            "/evidence/report.json?download=1"
        )
        with running.opener.open(request, timeout=10) as response:
            downloaded = response.read().decode("utf-8")
            disposition = response.headers.get("Content-Disposition") or ""
        check(
            "链接真的能下载（200 + 附件名里是本 run 的 id）",
            "attachment" in disposition and directory.name in disposition,
            disposition,
        )
        parsed = json.loads(downloaded)
        check(
            "下下来的就是这份报告（PASS + 1 条断言）",
            parsed.get("result") == "PASS" and len(parsed.get("assertions") or []) == 1,
            downloaded[:120],
        )
    finally:
        running.close()


def check_selection_boundary_is_static() -> None:
    """证据可复制、控件不可选：`user-select` 边界必须是**静态**规则。"""
    print("\n[20] 文本选择边界：窗格标题不可选、日志正文可选")
    style_css = (CONSOLE_DIR / "static" / "style.css").read_text(encoding="utf-8")
    doctor_css = (CONSOLE_DIR / "static" / "doctor.css").read_text(encoding="utf-8")
    tail = style_css[style_css.index("文本选择边界"):] if "文本选择边界" in style_css else ""
    none_block = tail.split("user-select: none;")[0] if "user-select: none;" in tail else ""
    text_block = tail.split("user-select: text;")[0] if "user-select: text;" in tail else ""
    check(
        "标题栏在“不可选”那一组里（.pane-head / .pane-title）",
        ".pane-head," in none_block and ".pane-title," in none_block,
        "",
    )
    check(
        "日志正文在“可选”那一组里（.log-lines）",
        ".log-lines," in text_block,
        "",
    )
    check(
        "两套主题各有选区色，且 ::selection 用它",
        style_css.count("--sel:") >= 2 and "::selection { background: var(--sel); }" in style_css,
        f"--sel {style_css.count('--sel:')} 处",
    )
    check(
        "拖动时不动态切 user-select（只写静态规则）",
        "style.setProperty(\"--user-select\"" not in style_css
        and "user-select: none" not in style_css.split("文本选择边界")[0].split("\n")[-1],
        "",
    )
    check(
        "体检页同一口径（可选：事实/错误；不可选：工具条/按钮）",
        "::selection { background: var(--sel); }" in doctor_css
        and ".dh-flash { user-select: text; }" in doctor_css
        and "label { user-select: none; }" in doctor_css,
        "",
    )


#: `app.js` 里允许与模型导出同名的函数：**薄转口**（转调模型，不做第二份计算）。
#: 迁移期允许新增，但必须登记在这里并写明理由 —— 未登记的同类函数会让判据变红。
THIN_WRAPPERS = {
    # 目前为空：原先唯一的转口（终端字节重放）已随终端视图域搬出组合根。
    # 新增转口时写在这里，并写明“它只是转调模型”。
}

#: `index.html` 里允许**重复出现**的 DOM id。
#: 曾经登记过一处既有缺陷（两个下拉框同 id）；它已经修掉，所以这张表现在是空的 ——
#: 判据要求登记与实测一致，一旦有人再写出重名 id，这里对不上就会红。
KNOWN_DUPLICATE_IDS: dict[str, int] = {}


def strip_js_comments(source: str) -> str:
    """去掉 `//` 与 `/* */` 注释。

    判据只看**代码**：注释里写着“本模块不碰 localStorage”不该被算成碰了。
    """
    without_block = re.sub(r"/\*.*?\*/", "", source, flags=re.S)
    return re.sub(r"(?m)(^|[^:\\])//[^\n]*", r"\1", without_block)


def _object_bodies(source: str, key: str) -> list[str]:
    """取 `key: { … }` 花括号内部的那段文本（按花括号配对，能跨行）。"""
    bodies = []
    for match in re.finditer(r"\b%s: \{" % re.escape(key), source):
        depth = 0
        at = match.end() - 1
        start = at + 1
        while at < len(source):
            char = source[at]
            if char == "{":
                depth += 1
            elif char == "}":
                depth -= 1
                if depth == 0:
                    bodies.append(source[start:at])
                    break
            at += 1
    return bodies


def check_joint_bundle_roundtrip() -> None:
    """联合观察整包（MULTIOBS-001 / M5）：一目录一路、清单写明成员，坏输入明确报错。"""
    print("\n[M5] 联合观察整包导出")
    import joint_bundle

    with tempfile.TemporaryDirectory() as work:
        root = Path(work)
        for session_id, payload in (("20260101-000000-live-a", b"AA"), ("20260101-000000-live-b", b"BB")):
            folder = root / session_id
            folder.mkdir()
            (folder / "raw.bin").write_bytes(payload)
            (folder / "manifest.json").write_text('{"schema": 1}', encoding="utf-8")
        detail = {
            "joint_id": "20260101-000000-joint",
            "members": [
                {"instance_id": "inst-1", "session_id": "20260101-000000-live-a"},
                {"instance_id": "inst-2", "session_id": "20260101-000000-live-b"},
                {"instance_id": "inst-3", "session_id": ""},
            ],
        }
        data = joint_bundle.build_bundle(root, detail)
        with zipfile.ZipFile(io.BytesIO(data)) as bundle:
            names = bundle.namelist()
            manifest = json.loads(bundle.read("joint.json").decode("utf-8"))
            first = bundle.read("sessions/20260101-000000-live-a/raw.bin")
            second = bundle.read("sessions/20260101-000000-live-b/raw.bin")
        check(
            "整包是一目录一路（两路证据各在自己的目录里，不合并）",
            names.count("joint.json") == 1
            and "sessions/20260101-000000-live-a/raw.bin" in names
            and "sessions/20260101-000000-live-b/raw.bin" in names
            and first == b"AA" and second == b"BB",
            f"{names}",
        )
        check(
            "清单写明成员与会话目录（空会话号不写进去）",
            manifest.get("schema") == joint_bundle.SCHEMA
            and [row["session_id"] for row in manifest.get("sessions", [])]
            == ["20260101-000000-live-a", "20260101-000000-live-b"]
            and manifest["joint"]["joint_id"] == "20260101-000000-joint",
            json.dumps(manifest.get("sessions", []), ensure_ascii=False),
        )
        try:
            joint_bundle.build_bundle(root, {"members": [{"session_id": "nope-not-here"}]})
            raised = ""
        except joint_bundle.BundleError as error:
            raised = str(error)
        check("缺会话目录时明确报错（不生成半份包）", "缺少会话目录" in raised, raised)
        try:
            joint_bundle.build_bundle(root, {"members": []})
            empty = ""
        except joint_bundle.BundleError as error:
            empty = str(error)
        check("没有成员时就拒绝导出", "没有可导出的成员" in empty, empty)

        # ---- 导入：逐路证据回目录 + 清单按原时刻回放进账本 ----
        import joint_session

        target = root / "imported"
        target.mkdir()
        data = joint_bundle.build_bundle(root, {
            "joint_id": "20260101-000000-joint",
            "opened_utc": "2026-01-01T00:00:00Z",
            "closed_utc": "2026-01-01T00:10:00Z",
            "reason": "全部停止",
            "members": [
                {
                    "instance_id": "inst-1", "session_id": "20260101-000000-live-a",
                    "opened_utc": "2026-01-01T00:00:00Z", "closed_utc": "2026-01-01T00:09:00Z",
                },
                {
                    "instance_id": "inst-2", "session_id": "20260101-000000-live-b",
                    "opened_utc": "2026-01-01T00:00:01Z", "closed_utc": "2026-01-01T00:10:00Z",
                },
            ],
        })
        first = joint_bundle.import_bundle(data, target)
        rows = joint_session.read_joints(target)
        check(
            "导入后逐路证据回到各自目录（字节一致）",
            first.get("imported") is True
            and (target / "20260101-000000-live-a" / "raw.bin").read_bytes() == b"AA"
            and (target / "20260101-000000-live-b" / "raw.bin").read_bytes() == b"BB",
            json.dumps(dict(first), ensure_ascii=False),
        )
        check(
            "导入后账本能读回成员与收口时刻（时间按原样，不是导入时刻）",
            len(rows) == 1
            and rows[0]["joint_id"] == "20260101-000000-joint"
            and rows[0]["state"] == "closed"
            and rows[0]["opened_utc"] == "2026-01-01T00:00:00Z"
            and rows[0]["closed_utc"] == "2026-01-01T00:10:00Z"
            and [m["session_id"] for m in rows[0]["members"]]
            == ["20260101-000000-live-a", "20260101-000000-live-b"],
            json.dumps(rows, ensure_ascii=False),
        )
        second = joint_bundle.import_bundle(data, target)
        check(
            "同一包再导一次：整包跳过，不重复记账",
            second.get("imported") is False and second.get("reason") == "already"
            and len(joint_session.read_joints(target)) == 1,
            json.dumps(dict(second), ensure_ascii=False),
        )
        broken = joint_bundle.build_bundle(root, {
            "joint_id": "20260101-000100-joint",
            "opened_utc": "2026-01-01T00:01:00Z",
            "members": [{"instance_id": "inst-1", "session_id": "20260101-000000-live-a",
                         "opened_utc": "2026-01-01T00:01:00Z"}],
        })
        third = joint_bundle.import_bundle(broken, target)
        row = [item for item in joint_session.read_joints(target)
               if item["joint_id"] == "20260101-000100-joint"]
        check(
            "原包没有收口记录（中断）⇒ 导入后仍然是中断，不补一个假的收口",
            third.get("interrupted") is True and len(row) == 1
            and row[0]["interrupted"] is True and row[0]["closed_utc"] is None,
            json.dumps(row, ensure_ascii=False),
        )
        try:
            joint_bundle.import_bundle(b"not a zip", target)
            bad = ""
        except joint_bundle.BundleError as error:
            bad = str(error)
        check("不是 zip 就明确报错", "不是 zip 包" in bad, bad)

        # ---- 旧包/旧会话兼容：联合包与既有单路证据并存，不覆盖、不打断旧读取路径
        import session_review

        old_id = "20250101-000000-live-old"
        old_dir = target / old_id
        old_dir.mkdir()
        (old_dir / "manifest.json").write_text(
            json.dumps({"schema": 1, "session_id": old_id, "closed_utc": "2025-01-01T00:00:10Z"}),
            encoding="utf-8",
        )
        (old_dir / "raw.bin").write_bytes(b"OLD")
        try:
            joint_bundle.import_bundle(
                joint_bundle.build_bundle(target, {
                    "joint_id": "20260101-000300-joint",
                    "members": [{"instance_id": "inst-1", "session_id": old_id}],
                }),
                target,
            )
            raised = False
        except joint_bundle.BundleError:
            raised = True
        check(
            "包里与既有会话同号时不覆盖权威证据（字节保持原样）",
            raised is False and (old_dir / "raw.bin").read_bytes() == b"OLD",
            (old_dir / "raw.bin").read_bytes()[:10].decode("utf-8", "replace"),
        )
        imports = target / "imports"
        imports.mkdir(exist_ok=True)
        listed = session_review.list_all_sessions(target, imports)
        check(
            "导入联合包之后，旧的会话清单仍能正常列出（旧读取路径不被打断）",
            any(str(row.get("session_id") or "") == old_id for row in listed)
            and isinstance(listed, list),
            json.dumps([row.get("session_id") for row in listed], ensure_ascii=False),
        )


def check_structure_gates() -> None:
    """组合根收缩的前置判据：依赖方向、无第二份实现、单一 owner、兼容面不漂。

    这一组**不证明功能正确**，它保证的是“改完之后结构还成立”：模型不回调页面、页面不留第二份
    实现、SSE 只有一个建连口、存储只走两个函数、DOM id 不会偷偷变多、装载顺序与目录一致。
    每条都按“声明 == 实测”写：往 app.js 里塞一份重复实现、第二个 `createStream(`、一处新的
    `localStorage`，或再写一个重复 id，都会当场变红。
    """
    print("\n[21] 结构契约：依赖方向、无第二份实现、单一 owner、兼容面锁定")
    static_dir = CONSOLE_DIR / "static"
    app_source = (static_dir / "app.js").read_text(encoding="utf-8")
    app_code = strip_js_comments(app_source)
    # **整页的代码**（组合根 + 功能域，去掉注释）：有些“只许一处”的东西（存储读写、
    # SSE 建连口）已经跟着实现搬进功能域了，按整页统计才算是真的“只有一处”。
    feature_code = "".join(
        strip_js_comments(path.read_text(encoding="utf-8"))
        for path in sorted((CONSOLE_DIR / "static" / "js" / "features").glob("*.js")))
    page_code = app_code + feature_code
    index_html = (static_dir / "index.html").read_text(encoding="utf-8")
    model_dir = static_dir / "js" / "model"
    model_paths = sorted(model_dir.glob("*.js"))

    forbidden = re.compile(r"\b(document|fetch|EventSource|localStorage|sessionStorage|setTimeout|setInterval)\b")
    offenders = []
    for path in model_paths:
        code = strip_js_comments(path.read_text(encoding="utf-8"))
        hits = sorted({match.group(1) for match in forbidden.finditer(code)})
        if hits:
            offenders.append("%s：%s" % (path.name, "、".join(hits)))
    check("模型不碰 DOM / 网络 / 存储 / 定时器（注释不算）", not offenders, "；".join(offenders))

    exports = {}
    for path in model_paths:
        block = re.search(
            r"global\.(PWModel\w+) = Object\.freeze\(\{(.*?)\n  \}\);",
            path.read_text(encoding="utf-8"),
            re.S,
        )
        if block:
            exports[block.group(1)] = sorted(set(re.findall(r"[A-Za-z0-9_]+", block.group(2))))
    check(
        "每个模型都以 PWModel 命名空间导出",
        len(exports) == len(model_paths),
        "导出 %d 个 / 文件 %d 个" % (len(exports), len(model_paths)),
    )
    names = sorted({name for exported in exports.values() for name in exported})
    second = [
        name for name in names
        if name not in THIN_WRAPPERS and re.search(r"^function %s\(" % re.escape(name), app_code, re.M)
    ]
    check("模型导出的名字在页面里没有第二份实现（薄转口须登记）", not second, "；".join(second))
    stale = [name for name in THIN_WRAPPERS if not re.search(r"^function %s\(" % re.escape(name), app_code, re.M)]
    check("薄转口登记表没有失效项", not stale, "；".join(stale))

    check(
        "SSE 只有一处建连（createStream 恰好一次）",
        len(re.findall(r"\bcreateStream\(", page_code)) == 1,
        "createStream %d 处" % len(re.findall(r"\bcreateStream\(", page_code)),
    )
    check("connectStream 只有一处定义",
          len(re.findall(r"(?m)^function connectStream\(", page_code)) == 1, "")

    # 转口现在分散在组合根与功能域里（`app.log` 那个随契约层搬走了）⇒ 按整页统计。
    properties = re.findall(r'Object\.defineProperty\(app, "([A-Za-z]+)"', page_code)
    check(
        "三屏隔离的转口恰好五个、键集合不变",
        sorted(properties) == ["artifactsMeta", "log", "review", "viewing", "windowContract"],
        str(properties),
    )

    # 存储读写只经 `readPref` / `writePref`：计数按**整页的代码**算 ——
    # `savePrefs()` 已搬进阅读偏好域，它里面那处 `globalThis.localStorage` 变成模块里的了。
    storage_code = page_code
    check(
        "存储读写只经 readPref / writePref（localStorage 六处、sessionStorage 两处）",
        storage_code.count("localStorage") == 6 and storage_code.count("sessionStorage") == 2,
        "localStorage %d、sessionStorage %d" % (
            storage_code.count("localStorage"), storage_code.count("sessionStorage")),
    )

    counts = {}
    for identifier in re.findall(r'\bid="([^"]+)"', index_html):
        counts[identifier] = counts.get(identifier, 0) + 1
    duplicates = {name: count for name, count in counts.items() if count > 1}
    check("重复 DOM id 只有已登记的那一项（修好后要删登记）", duplicates == KNOWN_DUPLICATE_IDS, str(duplicates))

    scripts = re.findall(r"<script[^>]*src=\"([^\"]+)\"", index_html)
    page_models = [src.rsplit("/", 1)[-1] for src in scripts if src.startswith("/static/js/model/")]
    on_disk = sorted(path.name for path in model_paths)
    check(
        "页面装载的模型集合与 static/js/model 目录一致",
        sorted(page_models) == on_disk,
        "页面 %s；目录 %s" % (sorted(page_models), on_disk),
    )
    app_at = index_html.index("/static/app.js")
    check(
        "每个模型都在 app.js 之前装载",
        all(index_html.index("/static/js/model/" + name) < app_at for name in page_models),
        "",
    )

    feature_dir = static_dir / "js" / "features"
    feature_paths = sorted(feature_dir.glob("*.js")) if feature_dir.is_dir() else []
    page_features = [src.rsplit("/", 1)[-1] for src in scripts if src.startswith("/static/js/features/")]
    check(
        "页面装载的功能域集合与 static/js/features 目录一致",
        sorted(page_features) == sorted(path.name for path in feature_paths),
        "页面 %s；目录 %s" % (sorted(page_features), sorted(path.name for path in feature_paths)),
    )
    check(
        "每个功能域都在 app.js 之前装载",
        all(index_html.index("/static/js/features/" + name) < app_at for name in page_features),
        "",
    )
    devices_module = feature_dir / "devices.js"
    devices_code = strip_js_comments(devices_module.read_text(encoding="utf-8")) if devices_module.exists() else ""

    # 每个功能域自己拥有的状态字段：组合根里不许再赋值，域内必须真的在写（两头都查，
    # 否则“搬走了”和“根本没人写”看起来一样）。
    owned_by_feature = {
        "devices.js": ["sniff", "sniffBusy", "selectedCard", "sniffedHere", "sniffDoneTimer"],
        "runs.js": ["webCatalog"],
        "metrics.js": [
            "metricPanes", "metricWindows", "metricScales", "metrics", "metricsViews", "metricsSession",
        ],
        "terminal-view.js": ["cmdTerminalDevice"],
        "command-input.js": [
            "cmdHistory", "cmdCursor", "cmdEndingDevice", "cmdBackspaceDevice", "capture", "terminal",
        ],
        "observe-screen.js": [
            "observeCombo", "decodeRailFor", "observe", "observeSeen", "sayLevel",
        ],
        "live-test-panel.js": [
            "identDetailFor", "identDetailOpen", "identDetailSay", "liveTestPicked",
        ],
        "offline-diagnosis.js": [
            "sessions", "sessionsState", "sessionsError", "review", "importTask", "importRequest",
            "importsDir", "sessionsDir", "sessionDir", "artifactsMeta", "viewing",
        ],
        "layout-forms.js": ["draggingSplit"],
        "reading-prefs.js": ["readingEngaged", "alignHintTimer", "foldStep"],
        "search-filter.js": ["lastPane"],
        "stage-pane.js": ["testStepTimer"],
        "source-isolation.js": ["replayHold"],
        "full-search.js": ["fullSearch", "fullSearchMisses", "fullSearchTimer"],
        "live-stream.js": [
            "lastSeq", "replayTruncated", "source", "queue", "shed", "flushTimer",
        ],
    }
    for name, fields in owned_by_feature.items():
        path = feature_dir / name
        code = strip_js_comments(path.read_text(encoding="utf-8")) if path.exists() else ""
        leaked = [
            field for field in fields
            if re.search(r"(?m)^\s*app\.%s(?:\[[^\]]*\]|\.[A-Za-z_]\w*)? = " % field, app_code)
        ]
        missing = [
            field for field in fields
            if not re.search(r"\bapp\.%s(?:\[[^\]]*\]|\.[A-Za-z_]\w*)? = " % field, code)
        ]
        check(
            "%s 的状态只由 features/%s 写（组合根无赋值、域内确有赋值）" % (name, name),
            not leaked and not missing,
            "组合根泄漏 %s；域内缺失 %s" % (leaked, missing),
        )
    check(
        "设备域的请求口只有一处（POST /api/sniff）",
        devices_code.count('"/api/sniff"') == 1 and app_code.count('"/api/sniff"') == 0,
        "模块 %d、组合根 %d" % (devices_code.count('"/api/sniff"'), app_code.count('"/api/sniff"')),
    )
    cross = {}
    for path in feature_paths:
        code = strip_js_comments(path.read_text(encoding="utf-8"))
        # 自己那个命名空间从**导出那一行**取（不从文件名猜：`command-dock.js` 的名字对不上驼峰）。
        own = set(re.findall(r"global\.(PWFeature\w+) = Object\.freeze", code))
        others = sorted(set(re.findall(r"PWFeature\w+", code)) - own)
        if others:
            cross[path.name] = others
    check("功能域之间不互相引用（依赖只经 app 的接线）", not cross, str(cross))

    # 接线里 `hooks: {…}` 的**简写项**必须指向组合根里的 `function` 声明：
    # 指向一个 `const`（比如后装配的另一个域的别名）会在模块求值时撞 TDZ，
    # 页面直接 ReferenceError、三个入口全切不动 —— 静态判据以前抓不到，只有 E2E 会红。
    shorthand = []
    for body in _object_bodies(app_code, "hooks"):
        for part in body.split(","):
            name = part.strip()
            if re.fullmatch(r"[A-Za-z_]\w*", name) and not re.search(
                r"^(?:async )?function %s\(" % name, app_code, re.M
            ):
                shorthand.append(name)
    check("功能域 hooks 只引用函数声明（跨域依赖必须延迟取）", not shorthand, "；".join(sorted(set(shorthand))))

    # 延迟取的箭头必须点在**那个域真正导出的名字**上：导出表是 `Object.freeze({…})` 里那一串，
    # 组合根常把它解构成别的名字（`render: renderMetrics`、`selectedFacts: selectedRunFacts`）。
    # 照抄组合根的别名写成 `域.renderMetrics(...)` 只在真浏览器里炸（boot 中途断掉），
    # 静态判据以前抓不到 —— 这条把它钉住。
    missing_exports = []
    feature_sources = {path.stem: strip_js_comments(path.read_text(encoding="utf-8"))
                       for path in feature_paths}
    # 变量名 → 模块文件名（`liveTestPanel` → `live-test-panel`）
    owner_of = {}
    for match in re.finditer(r"const (\w+) = create\w+Feature\(", app_code):
        var = match.group(1)
        slug = re.sub(r"(?<!^)(?=[A-Z])", "-", var).lower()
        if slug in feature_sources:
            owner_of[var] = slug
    for match in re.finditer(
        r"([A-Za-z_$][\w$]*)\s*:\s*\(\.\.\.args\)\s*=>\s*([A-Za-z_$][\w$]*)\.([A-Za-z_$][\w$]*)\(\.\.\.args\)",
        app_code,
    ):
        key, var, method = match.group(1), match.group(2), match.group(3)
        slug = owner_of.get(var)
        if not slug:
            continue
        frozen = re.search(r"return Object\.freeze\(\{(.*?)\}\)", feature_sources[slug], re.S)
        # 只看**导出的键**：模块里常写成 `selectedFacts: selectedRunFacts`（键才是导出名）。
        exported = set()
        for entry in (frozen.group(1) if frozen else "").split(","):
            entry = entry.strip()
            if entry:
                exported.add(entry.split(":")[0].strip())
        if method not in exported:
            missing_exports.append(f"{key} → {var}.{method}（{slug}.js 没有导出它）")
    check("跨域依赖点的都是那个域导出的名字", not missing_exports, "；".join(missing_exports))


def flash_fixture(work: Path):
    """用不存在的工具和内存串口装配可运行链。保留真实 HTTP、登记、启动和 manifest。"""
    import telink_target as target

    previous = bench_config.active()
    try:
        env = target.ENV_VARS
        bench_setup.install_from(root=work, environ={
            env["telink_script"]: str(work / "fake-script"),
            env["powershell"]: str(work / "fake-shell"),
            env[target.FIRMWARE_ID]: str(work),
            env[target.DEVICE_KEY + ".port"]: PORT_GENERIC,
        })
        assembled = console_server.build_live_assembly(
            work / "runs", sessions_dir=work / "sessions", imports_dir=work / "imports",
            transport=FakeTransport({}).as_transport(), sniff_dir=work / "sniff",
        )
    finally:
        bench_config.install(previous)
    row = next(item for item in assembled.assemblies if item.requires_flash_confirmation)
    # 仅接受启动，绝不执行构建、上传或设备操作。
    row.pipeline._execute = lambda run_id: None
    return assembled, row


def check_live_identity_continuity() -> None:
    import identity

    for bad in (-1, "4294967296", "0x11234abcd", False, "0x_1234abcd"):
        check(f"无效构建号不能截断匹配 {bad}", identity.build_id32({"build_id": bad}) is None)
    for value in (0, "0x00000000", 4294967295, "0xFFFFFFFF"):
        check(f"保留有效构建号边界 {value}", identity.build_id32({"build_id": value}) is not None)

    with tempfile.TemporaryDirectory() as folder:
        work = Path(folder)
        bench_file = work / "bench.local.json"
        bench_file.write_text(json.dumps({"schema": 1, "tools": {}, "projects": {},
                                          "devices": {"stm32a": {"port": PORT_GENERIC}}}), encoding="utf8")
        bench_setup.install_from(cli_path=str(bench_file), environ={})
        fake = FakeTransport({PORT_GENERIC: IDENTITY_LINE})
        assembly = console_server.build_live_assembly(
            work / "runs", sessions_dir=work / "sessions", imports_dir=work / "imports",
            transport=fake.as_transport(), sniff_dir=work / "sniff")
        running = Running(assembly)
        try:
            _, response = running.call("POST", "/api/sniff", {"ports": [PORT_GENERIC]})
            card = response["sniff"]["cards"][0]
            device = {"port": card["port"], "scan_seq": card["scan_seq"]}

            def observed():
                return running.call("GET", "/api/state")[1]["observe"]

            for reply, expected in (
                (IDENTITY_LINE, "matched"),
                (b'@PWINFO {"project":"other","build_id":"0x1234abcd"}\r\n', "conflict"),
                (b'@PWINFO {"build_id":"0x1234abcd"}\r\n', "incomplete"),
                (b'@PWINFO {"project":"stm32f103-demo"}\r\n', "incomplete"),
                (IDENTITY_LINE.replace(b"1234abcd", b"1234abce"), "conflict"),
                (IDENTITY_LINE, "matched"),
            ):
                fake.answers[PORT_GENERIC] = reply
                status, payload = running.call("POST", "/api/observe/connect", {"device": device})
                if not check("实时连接成功", status == 202, str(payload)[:200]):
                    return
                check("本次连接实际收到回答", wait_for(lambda: observed()["identity"].get("responded_utc")))
                obs = observed()
                ident = obs["identity"]
                comparison = ident.get("comparison") or {}
                check(f"连接后复核项目和构建号 {expected}", comparison.get("status") == expected,
                      str(comparison))
                check("未声明解码时不报告字典缺失", not obs["decode"]["ready"]
                      and "没有解码能力" in obs["decode"]["reason"], obs["decode"]["reason"])
                if expected != "matched":
                    ctx = running.server._live_test_context(instance_id=obs["instance_id"])
                    check("复核未通过不装配受控用例", ctx.get("applicable") is False, ctx.get("reason", ""))
                running.call("POST", "/api/observe/disconnect", {"instance_id": obs["instance_id"]})
                evidence = work / "sessions" / obs["session"]["session_id"]
                stored = json.loads((evidence / "manifest.json").read_text(encoding="utf-8"))["identity"]
                check("保存原始回答和逐次核对依据", reply in (evidence / "raw.bin").read_bytes()
                      and stored.get("comparison") == comparison
                      and comparison.get("sniff_build_id") == "0x1234abcd")

            # 保留会话重开串口。新口先静默，再返回不同的构建号。
            running.call("POST", "/api/observe/connect", {"device": device})
            check("重连前已核对", wait_for(lambda: observed()["identity"]["comparison"].get("status") == "matched"))
            before = observed()
            fake.answers[PORT_GENERIC] = b""
            instance = {"instance_id": before["instance_id"]}
            status, _ = running.call("POST", "/api/observe/reconnect", instance)
            check("同会话重连也要重新询问", status == 202 and wait_for(lambda: fake.handles[PORT_GENERIC].writes))
            pending = observed()
            check("静默期间不借用旧身份", not pending["identity"]["fields"]
                  and pending["identity"]["comparison"].get("status") == "pending"
                  and not pending["identity"]["responded_utc"])
            fake.handles[PORT_GENERIC].feed(IDENTITY_LINE.replace(b"1234abcd", b"1234abce"))
            check("重连后按新回答判冲突", wait_for(lambda: observed()["identity"]["comparison"].get("status") == "conflict"))
            running.call("POST", "/api/observe/disconnect", instance)
            timeline = work / "sessions" / before["session"]["session_id"] / "io_events.jsonl"
            events = [json.loads(line) for line in timeline.read_text(encoding="utf8").splitlines()]
            check("同一会话保留两次复核依据", [e["comparison"]["status"] for e in events
                  if e.get("kind") == "identity" and e.get("source") == "device"] == ["matched", "conflict"])
        finally:
            running.close()


def check_flash_consent() -> None:
    from dataclasses import replace
    from unittest.mock import patch
    from pipeline import StepFailure

    with tempfile.TemporaryDirectory() as folder:
        assembled, row = flash_fixture(Path(folder))
        pipe = row.pipeline
        flags = assembled.runners._flash_confirmation
        with patch.dict(flags, {row.firmware_id: False}):
            check("装配自检能识别登记处遗漏的烧录门槛",
                  any("runner" in p and "烧录" in p for p in assembled.problems()))
        running = Running(assembled)
        request = dict(target_id=row.target_id, firmware_id=row.firmware_id, suite=row.suites[0])
        try:
            with patch.object(pipe, "start", return_value={"run_id": "unexpected"}) as start:
                for fields in ({}, {"confirm_flash": True}, {"allow_overwrite": True},
                               {"allow_overwrite": True, "confirm_flash": "false"},
                               {"allow_overwrite": 1, "confirm_flash": True},
                               {"allow_overwrite": False, "confirm_flash": True},
                               {"allow_overwrite": True, "confirm_flash": False}):
                    start.reset_mock()
                    status, reply = running.call("POST", "/api/run", request | fields)
                    check(f"Web 烧录拒绝不完整或非布尔授权 {fields}",
                          status == 403 and not start.called, f"{status} {reply}")
                existing = replace(pipe.project, suite_run_defaults={row.suites[0]: {"skip_flash": True}})
                with patch.object(pipe, "project", existing):
                    status, _ = running.call("POST", "/api/run", request)
                    check("已有镜像套件仍可免确认启动", status == 202)
            both = {"confirm_flash": True, "allow_overwrite": True}
            status, result = running.call("POST", "/api/run", request | both)
            if not check("Web 双确认后进入真实编排启动", status == 202, str(result)):
                return
            pipe._thread.join(timeout=3)
            run = pipe.store.read_json(result["run_id"], "manifest.json")["run"]
            check("清单与实际编排各自保留两项授权",
                  all(run.get(k) is True and pipe._run.get(k) is True for k in both))
            check("双确认后上传步骤可执行", not pipe._skip_reason("upload"))
            with patch.object(pipe, "_adapter", side_effect=AssertionError("不应触达烧录器")):
                for field in both:
                    with patch.dict(pipe._run, {field: "false"}):
                        denied = False
                        try:
                            pipe._step_upload()
                        except StepFailure:
                            denied = True
                        except AssertionError:
                            pass
                        check("执行前再次拒绝无效 " + field, denied and bool(pipe._skip_reason("upload")))
                with patch.object(pipe, "project", existing):
                    check("已有镜像套件即使确认也跳过上传", bool(pipe._skip_reason("upload")))
        finally:
            running.close()


def main() -> int:
    print("Web 验收（无硬件、无 pyserial）")
    check_demo_pages()
    check_live_identity_continuity()
    check_flash_consent()
    check_live_without_bench()
    check_serial_fault_recovery()
    check_partial_utf8()
    check_interactive_idle()
    check_live_lifecycle()
    check_multi_device_instances()
    check_multi_device_instances(recovery=True)
    check_joint_sessions_and_graceful_stop()
    check_joint_bundle_roundtrip()
    check_disk_guard_lines()
    check_serial_settings()
    check_sniff_transport_and_failure_modes()
    check_sniff_progress_and_the_concurrency_gate()
    check_case_surface_and_run_state_follow_the_truth()
    check_window_source_isolation_contract()
    check_history_list_reads_names_without_hashing()
    check_warm_log_surfaces_are_light()
    check_raw_terminal_view()
    check_frontend_models_live_outside_the_page()
    check_transport_is_the_only_way_out()
    check_preferences_keep_the_old_key_working()
    check_run_preview_summarizes_before_start()
    check_dangerous_actions_confirm_in_page()
    check_empty_enter_still_sends_a_newline()
    check_backspace_is_selectable()
    check_report_download_link()
    check_selection_boundary_is_static()
    check_structure_gates()
    print()
    if FAILURES:
        print(f"RESULT: {len(FAILURES)} 条失败 —— " + "；".join(FAILURES))
        return 1
    print(
        "RESULT: 全部通过（页面 / 三模式 / 历史回放 / 枚举与配置合并 / 嗅探 / 嗅探进度与并发闸门 / 前端纯模型 / 传输层唯一出口 / 偏好键兼容 / 运行前摘要 / 危险动作确认 / 空回车 / "
        "连接生命周期 / 收发 / 串口参数 / 公共传输实现与失败面 / 结构契约（依赖方向、单一 owner、兼容面锁定））"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
