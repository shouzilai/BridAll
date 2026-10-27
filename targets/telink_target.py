#!/usr/bin/env python3
"""泰凌 TL721X（2.4G Mesh Audio）参考适配（**target-telink**）。

它声明**这块板与这套工具链**的知识 —— 用哪个工具、命令怎么写、成功怎么看、
失败了怎么办、身份怎么问 —— 而 core 只按形状调它，一个字都不认识泰凌。

| 环节 | 这块板用的是什么 |
| --- | --- |
| 工程 | Eclipse/CDT（TelinkIoTStudio）导入 `release_sdk`，构建配置 `__mesh_audio__` |
| 构建 | GNU `make all`（工具链 `nds32le-elf-mculib-v5f` + `cygwin\\bin`） |
| 烧录 | **SWS 调试口**：`Cmd_download_tool.exe` 解锁 → 写入 → 复位 |
| 身份 | 设备 shell 回答 `@PWINFO {json}`（平台**原生** JSON 协议） |
| 通信 | USB CDC 两个口：shell（文本）与二进制流 |

## 三件与别的参考适配**不一样**的事（都实测过，别照抄别的适配）

1. **构建/烧录不是两条独立命令，而是一个脚本**（`tools/sws-flash/flash-sws.ps1`）。
   因为烧录是"解锁 → 写入 → 复位"**三条** BDT 命令，而且构建要先把工具链与 cygwin
   塞进 PATH。这两个知识都属于**本机工具链**，所以一起放在脚本里，声明只引用它。
   脚本的 `.ps1` 路径是**本机事实** ⇒ 走台架键 `telink_script`，不写在这里。

2. **身份用的是平台原生 JSON 协议**，所以解析器直接复用 core 的纯函数
   （`identity.parse_pwinfo`），而不是像 stm32/esp32 那样自己写一条明文正则。
   实测这块板对平台的通用查询 `@PWINFO` 能答，但对 §6.1 那个 `INFO JSON` 回
   `Command not found` —— 那是**已知缺口**，写在下面 `KNOWN_GAP_INFO_JSON`。

3. **只读打开口时不许碰 DTR/RTS**（与 stm32 的 `read_only_port` 相反）。
   这块板是 USB CDC：把 `dtr` 显式置 `False` 会让它**完全不回数据**（现象是 RX=0，
   很容易被误判成"板子没响应"）。保持驱动默认（DTR=True）才读得到；而 CDC 上拉
   DTR 并**不会**复位 MCU —— 复位是显式动作（SWS 的 `rst` 命令）。

## 本机事实从哪儿来

工具装在哪、工程根在哪、板子插在哪个口，**都不写在这里**。它们按同一个梯子取值：
`--bench` 指定的台架文件 / `bench.local.json` → 环境变量 → （没有兜底值）。

| 槽 | 环境变量 | 说明 |
| --- | --- | --- |
| `tools.telink_script` | `PW_TELINK_SWS_SCRIPT` | `tools/sws-flash/flash-sws.ps1` 的完整路径 |
| `tools.powershell` | `PW_TELINK_POWERSHELL` | `powershell.exe` 的**完整路径**（平台按"文件在不在"判工具，裸名字不算） |
| `projects.tl721x-mesh-audio` | `PW_TELINK_PROJECT` | SDK 的 `release_sdk` 目录 |
| `devices.tl721x.port` | `PW_TELINK_PORT` | shell 那个口（**端口号会变，必须由台架给**，不写进仓库） |
"""

from __future__ import annotations

from dataclasses import dataclass, replace
from pathlib import Path
import sys
from typing import Any

TOOLS_DIR = Path(__file__).resolve().parent.parent / "tools"
CONSOLE_DIR = TOOLS_DIR / "webconsole"
for _directory in (str(CONSOLE_DIR), str(TOOLS_DIR)):
    if _directory not in sys.path:
        sys.path.insert(0, _directory)

import bench_config  # noqa: E402  (core：台架配置层)
import bench_target  # noqa: E402  (core：公开运行装配的公共部分)
import device_registry  # noqa: E402  (core：设备登记)
import devices as devices_mod  # noqa: E402  (core：串口描述)
import doctor_target  # noqa: E402  (core：体检目标扩展接口)
import hwops_contract as contract_mod  # noqa: E402  (core：契约形状)
import identity as identity_mod  # noqa: E402  (core：身份协议的纯函数)
import project_package  # noqa: E402  (core：项目包)
import target_adapters as adapter_mod  # noqa: E402  (core：适配器形状)
import target_profile  # noqa: E402  (core：目标自述)

# ============================================================ 它是谁
LAYER = "target-telink"
TARGET_ID = "telink-tl721x"
TARGET_LABEL = "Telink TL721X（2.4G Mesh Audio）"
FIRMWARE_ID = "tl721x-mesh-audio"

#: 受控适配器登记表：步骤里写的 `adapter_id` 必须在这份表里（旁路检查对着它比）。
ADAPTERS: tuple[str, ...] = (
    "telink.make-build",
    "telink.sws-flash",
    "telink.serial.read-only",
)

#: 工具键（`{tool}` 之外，声明里还要列出它们；可执行文件从台架/环境变量来）。
#: ⚠️ `telink_script` 是那个 `.ps1`（构建与烧录都由它驱动）；`powershell` 是它的宿主。
TOOL_KEYS: tuple[str, ...] = ("telink_script", "powershell")
#: 台架键 → 环境变量（取值梯子里的第二级）。
ENV_VARS: dict[str, str] = {
    "telink_script": "PW_TELINK_SWS_SCRIPT",
    "powershell": "PW_TELINK_POWERSHELL",
    FIRMWARE_ID: "PW_TELINK_PROJECT",
    "tl721x.port": "PW_TELINK_PORT",
}
#: 设备键。
DEVICE_KEY = "tl721x"

#: 设备自报身份的那一行**长什么样**（这块板的协议）。
IDENTITY_PREFIX = "@PWINFO"
#: 问身份要发的那条命令。⚠️ 是 `@PWINFO`，**不是**平台 §6.1 写的 `INFO JSON`（见下面的缺口）。
IDENTITY_QUERY = "@PWINFO"

#: ⚠️ **已知缺口**（实测，别当成已经做好了）：
#: 平台 §6.1 定死的查询是 `INFO JSON`，而这块板的 shell 回 `Command not found`。
#: 现在能用是因为固件里**额外**注册了一个名字就叫 `@PWINFO` 的命令，正好接住平台那条
#: 通用查询。要真正贴合平台协议，固件里得再注册一个 `INFO` 命令（收到 `INFO JSON`
#: 时打印同一行）。在那之前，这条声明只能写 `identity_query="@PWINFO"`。
KNOWN_GAP_INFO_JSON = (
    "平台 §6.1 的 `INFO JSON` 查询这块板答不了（实测回 `Command not found`）；"
    "它现在答的是 `@PWINFO`（平台通用查询），所以 identity_query 声明成它。"
    "固件补一个 `INFO` 命令即可对齐平台协议。"
)

#: 构建产物（相对工程根）与它的合并来源。
IMAGE_ARTIFACT = "__mesh_audio__/__img_mesh_audio__.bin"
#: 构建目录（相对工程根）= Eclipse 那份构建配置名。
BUILD_SUBDIR = "__mesh_audio__"
#: ⚠️ 构建**真正的入口**：`make all` 跑的是 Eclipse 生成的 makefile。
#: 它在 `.gitignore` 里（属于构建输出目录）⇒ **新 clone 的仓库必须先导入一次 IDE 工程**，
#: 所以它是一条显式的 input，缺了 preflight 就会说出来，而不是等到 make 报错。
BUILD_ENTRY = "__mesh_audio__/makefile"

#: 构建成功标记：**由工具链自己打**，都在 `make all` 的 stdout 上。
#: 这两行来自 postbuild（`bin_ota.exe` 合并整包），实测**每次构建都会重跑** ——
#: 所以它们能证明"这次的产物"，而不是上次留下的。
#:
#: ⚠️ **不要**把 `Finished building: __mesh_audio__.bin` 当成必需标记：
#: 树上已是最新时 make 不会重编那一步，这行就**不会出现**（真机验收当场抓到过）。
#: 它只是"这次真的编了"的附加信息，不是判据 —— 判据落在下面这两行 + 产物上。
BUILD_SUCCESS_MARKERS = (
    "output = __img_mesh_audio__.bin",
    "done!",
)
#: 构建失败标记。⚠️ **不能**用裸 `error`：链接命令行里带 `error_handler.o`，每次都会命中。
#: 下面这些实测在成功构建里出现 **0** 次。
BUILD_FAILURE_MARKERS = (
    "error:",
    "Error 1",
    "No rule to make",
    "cannot find -l",
    "can't link",
    "cygwin1.dll",
)

#: 烧录成功/失败标记（来自 BDT 命令行工具的实际输出）。
FLASH_SUCCESS_MARKERS = ("Download OK!", "Reset MCU ok")
#: ⚠️ 这里**故意不写** `Error<0x`：`ac`（Activate）失败会打 `Error<0x1002>`，
#: 而那一步是**可选**的（实测跳过它照样烧得进去）。写宽了就会把成功的烧录判成失败。
FLASH_FAILURE_MARKERS = (
    "Download Failed!",
    "erase error",
    "Error<0x1101>",
    "BDT GUI 还开着",
    "没找到 SWS 调试器",
    "烧录未完成",
)


def parse_identity(line: str) -> dict[str, Any] | None:
    """把设备自报的那一行解释成身份字段（认不出就 `None`，不猜）。

    ⚠️ 这块板说的是**平台原生**协议（`@PWINFO {json}`），所以直接用 core 那个纯函数，
    不再自己写一条正则：协议实现只留一处，两边就不会漂。
    """
    fields = identity_mod.parse_pwinfo(line)
    return fields if fields else None


# ============================================================ 声明（数据）
def _steps() -> tuple[contract_mod.StepSpec, ...]:
    return (
        contract_mod.StepSpec(
            step="build",
            adapter_id="telink.make-build",
            label="构建整包（GNU make：退出码 + 工具链打的收尾标记 + 产物）",
            tool="telink_script",
            prepared=True,
            inputs=("app/_mesh_audio_/main.c", BUILD_ENTRY),
            artifacts=(IMAGE_ARTIFACT,),
            success=contract_mod.SuccessCriterion(
                kind="log",
                success_markers=BUILD_SUCCESS_MARKERS,
                failure_markers=BUILD_FAILURE_MARKERS,
                min_artifacts=1,
                note=("整包是 postbuild 用 bin_ota.exe **合并**出来的（boot + app），"
                      "所以光看退出码不够：标记证明合并在这次真的跑了，产物证明它落了盘。"),
            ),
            notes=(
                "argv 由 `hwops_wirings()` 交出来的 PreparedCommand 决定（见本文件）："
                "要先知道脚本在哪，而且这套工具链要先把 PATH 配好。",
            ),
        ),
        contract_mod.StepSpec(
            step="flash",
            adapter_id="telink.sws-flash",
            label="用 SWS 调试口烧录（解锁 → 写入 → 复位）",
            tool="telink_script",
            prepared=True,
            inputs=(IMAGE_ARTIFACT,),
            timeout_s=600.0,
            success=contract_mod.SuccessCriterion(
                kind="log",
                success_markers=FLASH_SUCCESS_MARKERS,
                failure_markers=FLASH_FAILURE_MARKERS,
                note=("这是**覆盖**写入：要先过平台的两条显式同意；脚本自己的前置检查"
                      "还会拦住「BDT GUI 开着」（命令行与 GUI 互斥，一律返回 4612）。"),
            ),
            notes=(
                "写作三条 BDT 命令：`lf 0 0`（解锁）→ `wf 0 -i <img>`（写入）→ `rst -f`（复位）。",
                "解锁不能省：**SDK 每次开机都会自己重新加写保护**，所以每烧一次都要先解。",
            ),
        ),
        contract_mod.StepSpec(
            step="debug-check",
            adapter_id="telink.serial.read-only",
            label="打开通信口读一小段（最小连通性检查）",
            args=("probe", "--port", "{port}"),
            timeout_s=20.0,
            notes=(
                "这一步**不跑工具**：由入口注入的串口实现只读打开，"
                "**且不写 DTR/RTS**（写了 DTR=False 这块板就完全不回数据）。"
                "args 只是形状，用来固定「读哪个口」。",
            ),
        ),
    )


def declaration() -> contract_mod.HardwareDeclaration:
    return contract_mod.HardwareDeclaration(
        adapter_id=FIRMWARE_ID,
        target_id=TARGET_ID,
        label=TARGET_LABEL,
        layer=LAYER,
        module=Path(__file__).stem,
        project_entry=BUILD_ENTRY,
        build_config=BUILD_SUBDIR,
        bench_keys=("telink_script", FIRMWARE_ID, f"{DEVICE_KEY}.port"),
        tools=TOOL_KEYS,
        steps=_steps(),
        faults=contract_mod.FaultKnowledge(
            markers=(
                contract_mod.FaultMarker(
                    "erase error", "flash_failed",
                    "写保护没解就写：**先 `lf 0 0` 解锁再重试**",
                ),
                contract_mod.FaultMarker(
                    "Error<0x1101>", "flash_failed",
                    "`DUT command execute error` 十有八九就是写保护，**不是** DUT 固件版本问题",
                ),
                contract_mod.FaultMarker(
                    "BDT GUI 还开着", "flash_failed",
                    "命令行与 BDT GUI 互斥（开着时一律返回 4612）—— 先退出 Telink BDT 再跑",
                ),
                contract_mod.FaultMarker(
                    "没找到 SWS 调试器", "transport_unavailable",
                    "SWS 调试器不在线（`VID_248A&PID_8266`）—— 查调试/USB 线，不是代码问题",
                ),
                contract_mod.FaultMarker(
                    "can't link", "build_failed",
                    "浮点 ABI 不匹配：必须用 `nds32le-elf-mculib-**v5f**`（硬浮点）那条工具链",
                ),
                contract_mod.FaultMarker(
                    "cygwin1.dll", "build_failed",
                    "缺 `cygwin\\bin`：Cygwin 编的工具链找不到 `cygwin1.dll` 会**静默失败**",
                ),
                contract_mod.FaultMarker(
                    "No rule to make", "build_failed",
                    "Eclipse 生成的 makefile 不在（构建输出目录不入库）—— 先在 IDE 里导入一次工程",
                ),
                contract_mod.FaultMarker(
                    "Error 1", "build_failed", "make 报错：先看上面第一条 `error:`",
                ),
            ),
            recovery=(
                "`ac`（Activate）报 `Error<0x1002>: EVK command result error` **不用管**："
                "实测跳过它 `wf` 照样写得进去（脚本里它已经是「失败只警告」）。",
                "烧不进去先跑一次 `只看Flash信息.bat`：`lock area` 是整片 `0x0-0x1bffff` "
                "就说明写保护还开着 —— 那是 `lf 0 0` 的事，不是板子坏了。",
                "SWS 是**排他**资源：烧录期间别开第二个调试会话，也别让 BDT GUI 开着。",
            ),
            unknown_advice="没见过的失败：先保留原文再判断，不要直接重试",
            step_defaults=(("build", "build_failed"), ("flash", "flash_failed")),
        ),
        capabilities=(
            contract_mod.CapabilityResult("build", "supported"),
            contract_mod.CapabilityResult("flash", "supported"),
            contract_mod.CapabilityResult("transport", "supported"),
            contract_mod.CapabilityResult("identity", "supported"),
            contract_mod.CapabilityResult(
                "symbolize", "unsupported",
                "这条链没有交进地址还原入口（SDK 的 .lst/.map 在构建目录里，"
                "要接就先让构建落一份符号产物再交进来）",
            ),
            contract_mod.CapabilityResult(
                "decode", "unsupported",
                "这块板的 shell 是文本，另一路是二进制音频流；没有字典 = 不解码",
            ),
        ),
        transport=contract_mod.TransportHint(
            kind="serial", baud=115200, line_ending="crlf", read_only=True,
            adapter_id="telink.serial.read-only",
            minimal_check="打开口、读一行就关（**不碰 DTR/RTS** ⇒ 不复位设备）",
            notes=(
                "USB CDC：波特率其实被忽略；三种行结束符（CR / CRLF / LF）实测都认。",
                "⚠️ 不要写 DTR/RTS：显式 `dtr=False` 会让它完全不回数据（假象是 RX=0）。",
                "一块板枚举出两个口：MI_02 是 shell（文本），MI_00 是二进制流。别认错。",
            ),
        ),
        identity=contract_mod.IdentityHint(
            query=IDENTITY_QUERY,
            fields=("project", "build_id"),
            banner_markers=("@PWINFO",),
            notes=(KNOWN_GAP_INFO_JSON,),
        ),
        identity_expectation=contract_mod.IdentityExpectation(
            fields=("project", "build_id"),
            values={"project": "mesh-audio"},
            # ⚠️ 明说：`build_id` **没有**来自本次产物的期望值。
            unresolved=("build_id",),
            note=("`project` 是设备**自称**的项目名（固件里写死的），期望值就来自这句声明。"
                  "`build_id` 只证明**设备报得出来**：它是固件里的编译期常量"
                  "（`PW_IDENTITY_BUILD_ID`），不是这次构建盖上去的戳 —— "
                  "要按产物核，得先让构建给固件盖章（构建时把 build id 注进固件）。"),
        ),
        excluded=(
            "verify：这一路**没有独立读回通道**（不像 C-SPY 有 `--verify`），所以不谎称做了"
            "字节级读回。『烧的是不是这次编的』由编排拿**注入的只读探针**问设备自己"
            "（`identity_expectation`）—— 那一条仍然会跑，这里只是不额外跑一条工具。"
            "⚠️ 真机验收当场撞到过：拿 `fi`（读 flash 信息）当核验会把 MCU 停住、还得复位，"
            "于是控制台口正在重新枚举，**紧接着的身份探针就打不开口了**。不如不跑。",
        ),
        notes=(
            "参考适配：声明的形状是框架的一部分；工具与工程位置由本机台架给。",
            "⚠️ 构建与烧录都通过**一个 .ps1** 驱动（见模块开头第 1 条）："
            "那三条 BDT 命令与工具链 PATH 都属于本机工具链知识，不适合拆进声明里。",
        ),
    )


def declarations() -> tuple[contract_mod.HardwareDeclaration, ...]:
    return (declaration(),)


# ============================================================ 台架 / 体检 / 装配
def bench_declaration() -> bench_config.BenchDeclaration:
    return bench_config.BenchDeclaration(
        owner="telink",
        tool_keys=TOOL_KEYS,
        firmware_ids=(FIRMWARE_ID,),
        device_keys=(DEVICE_KEY,),
    )


def doctor_declaration() -> doctor_target.TargetDeclaration:
    """体检声明：这台机器上还缺什么才能真跑这一路。"""
    machine = bench_config.active()
    script = machine.tool("telink_script", env_var=ENV_VARS["telink_script"])
    powershell = machine.tool("powershell", env_var=ENV_VARS["powershell"])
    project = machine.project(FIRMWARE_ID, env_var=ENV_VARS[FIRMWARE_ID])

    def _rule(key: str, title: str, kind: str, value: str, remediation: str,
              *, expect: str = doctor_target.Expectation.PRESENT,
              source: str = "") -> doctor_target.Requirement:
        # ⚠️ 声明必须带 value（工具/路径类不接受空串）。没配值时给一个**一眼看出是占位**的
        #    值：体检会如实报「这个相对路径解析不了（不猜路径）」+ 上面那句 remediation。
        return doctor_target.Requirement(
            key=key, title=title, kind=kind,
            value=value.strip() or f"<未配置：{key}>",
            expected=("可用" if kind != doctor_target.RequirementKind.PATH else "存在"),
            remediation=remediation, expect=expect, source=source,
        )

    requirements = (
        _rule(
            "tool.telink_script", "SWS 烧录脚本（tools/sws-flash/flash-sws.ps1）",
            doctor_target.RequirementKind.PATH, script.value,
            "把 `telink_script` 写进本机台架文件（或设 PW_TELINK_SWS_SCRIPT）"
            "指到 SDK 仓库里的 `tools/sws-flash/flash-sws.ps1`",
            source=bench_config.source_note(script),
        ),
        _rule(
            "tool.powershell", "PowerShell（那个 .ps1 的宿主）",
            doctor_target.RequirementKind.PATH, powershell.value,
            "把 `powershell` 写进本机台架文件（或设 PW_TELINK_POWERSHELL）指到 "
            "powershell.exe 的**完整路径** —— 平台按「文件在不在」判工具，裸名字不算"
            "（例：%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe）",
            source=bench_config.source_note(powershell),
        ),
        _rule(
            "tool.make", "GNU make（构建用）",
            doctor_target.RequirementKind.TOOL, "make",
            "把 make 放进 PATH（它随工具链来）；或用台架键 `make` 指到它的完整路径",
        ),
        _rule(
            "device.serial", "串口承载（设备自报身份要读它）",
            doctor_target.RequirementKind.MODULE, "serial",
            "python -m pip install pyserial",
        ),
    )
    firmwares = (
        doctor_target.FirmwareDeclaration(
            firmware_id=FIRMWARE_ID, label="Telink TL721X 2.4G Mesh Audio 固件",
            project_root=Path(project.value) if project.value else None,
            source=bench_config.source_note(project),
            requirements=(
                _rule(
                    "project.entry", "构建入口（Eclipse 生成的 makefile）",
                    doctor_target.RequirementKind.PATH, BUILD_ENTRY,
                    "在 TelinkIoTStudio 里导入 `release_sdk`（工程名 B72_MESH_AUDIO）生成它 —— "
                    "`__mesh_audio__/` 是构建输出目录、不随仓库走，所以新 clone 的仓库必须先导入一次",
                ),
            ),
        ),
    )
    return doctor_target.TargetDeclaration(
        target_id=TARGET_ID,
        label=TARGET_LABEL,
        requirements=requirements,
        firmwares=firmwares,
        roles=("profile", "build", "flash", "transport", "identity", "project", "host_suite"),
        expected_roles=("profile", "build", "flash", "transport", "identity", "project",
                        "host_suite"),
        project_root=None,
    )


def read_only_port(port: str, baud: int):
    """只读打开一个通信口：**故意不碰 DTR/RTS**。

    ⚠️ 与 stm32 那条参考实现（它按 `dtr=False` / `rts=False` 来"不复位"）**相反**：
    这块板是 USB CDC，实测把 `dtr` 显式置 False 会让它**完全不回数据** ——
    现象是 RX=0，很容易被当成"板子没响应"去查硬件。保持驱动默认（DTR=True）才读得到。
    而 CDC 上拉 DTR 并不会复位 MCU：复位是**显式动作**（SWS 的 `rst` 命令）。
    """
    import serial  # 只有真的要用串口时才 import

    handle = serial.Serial()
    handle.port = str(port)
    handle.baudrate = int(baud)
    handle.timeout = 0.05
    return handle


def _bench_row(key: str, value: bench_config.BenchValue) -> tuple[bool, str]:
    return (bool(value.configured), bench_config.source_note(value) or "没有这一格")


def _prepared(script: str, powershell: str, project_dir: str, *extra: str
              ) -> contract_mod.PreparedCommand:
    """把那一个 `.ps1` 拼成一条 argv（PowerShell 是它的宿主）。

    ⚠️ 为什么 argv 由本层给而不是声明里写模板：脚本路径是**本机事实**（台架键），
    而声明里的占位符只有 `{project}` / `{config}` / `{port}` / `{tool}` 这几个 ——
    拼不了"台架键指的那个路径"。所以用 `prepared=True` 由这里交出去。
    """
    argv = (
        powershell, "-NoProfile", "-ExecutionPolicy", "Bypass",
        "-File", script,
        "-SdkDir", project_dir,
        *extra,
    )
    return contract_mod.PreparedCommand(
        argv=argv,
        cwd=project_dir or ".",
        timeout_s=600.0,
    )


def _commands(project_dir: str, machine: bench_config.Bench
              ) -> dict[str, Any]:
    """目标层**已经准备好**的命令（`adapter_id -> PreparedCommand`）。"""
    script = machine.tool("telink_script", env_var=ENV_VARS["telink_script"]).value
    # ⚠️ 不给默认值：工具键要的是**真实文件路径**（core 按 `Path.is_file()` 判），
    #    给个裸名字 `powershell` 只会让 preflight 报一句看不懂的"工具不在"。
    powershell = machine.tool("powershell", env_var=ENV_VARS["powershell"]).value
    if not script:
        # 没配脚本 ⇒ 交不出来（**不是**编一条假命令）：那几步会如实报"装配缺了一半"。
        return {}
    return {
        "telink.make-build": _prepared(script, powershell, project_dir, "-BuildOnly"),
        "telink.sws-flash": _prepared(script, powershell, project_dir),
    }


def hwops_wirings() -> tuple[contract_mod.AdapterWiring, ...]:
    """统一入口要的装配：契约（随代码）+ 这一趟的本机值（随机器）。

    ⚠️ 本机值一个都没有时，这里**不猜**：工程根留空、工具留空 —— 于是
    `preflight` 或入口的装配检查会如实说"未配置"，而不是拿一条看着像真的错路径去跑。
    """
    machine = bench_config.active()
    decl = declaration()
    project = machine.project(FIRMWARE_ID, env_var=ENV_VARS[FIRMWARE_ID])
    port_value = machine.device_port(DEVICE_KEY, env_var=ENV_VARS[f"{DEVICE_KEY}.port"])
    tools = {
        key: machine.tool(key, env_var=ENV_VARS[key]).value
        for key in TOOL_KEYS
    }
    bench_values: dict[str, tuple[bool, str]] = {
        key: _bench_row(key, machine.tool(key, env_var=ENV_VARS[key]))
        for key in decl.bench_keys if key in TOOL_KEYS
    }
    bench_values[FIRMWARE_ID] = _bench_row(FIRMWARE_ID, project)
    bench_values[f"{DEVICE_KEY}.port"] = _bench_row(f"{DEVICE_KEY}.port", port_value)

    return (
        contract_mod.AdapterWiring(
            declaration=decl,
            project_dir=project.value,
            tools=tools,
            port=port_value.value,
            bench_values=bench_values,
            registered=ADAPTERS,
            commands=_commands(project.value, machine),
            port_factory=read_only_port if _has_pyserial() else None,
            identity_parser=parse_identity,
            notes=(
                "构建与烧录都由 `tools/sws-flash/flash-sws.ps1` 驱动："
                "三条 BDT 命令与工具链 PATH 都是本机工具链知识，只留那一处。",
            ),
        ),
    )


def _has_pyserial() -> bool:
    """有没有串口库（没有就如实交 `port_factory=None`，那一项会报 unsupported）。"""
    try:
        import serial  # noqa: F401
        return True
    except Exception:  # noqa: BLE001
        return False


# ============================================================ Web 公开运行装配（只读观察）
#: Web 上这一路的项目包键与名字（**只读观察**：不构建、不烧录、不解码）。
WEB_PROJECT_KEY = "telink-observe"
WEB_PROJECT_LABEL = "Telink TL721X 只读观察（JSON 身份行）"


#: 这一路能跑的**套件**（页面上的「套件」下拉就读它）。
#: ⚠️ 只有一个：这块板没有字典 ⇒ 不解码，也就没有"按业务断言"那一类套件。
RUN_SUITES: tuple[str, ...] = ("smoke", "stress")
#: 适配器 ID —— 与 hwops 契约里登记的一致（一个 ID 就是一份实现）。
BUILD_ADAPTER_ID = "telink.make-build"
FLASH_ADAPTER_ID = "telink.sws-flash"


@dataclass(frozen=True)
class TelinkBuildAdapter:
    """构建这一角色：调 SDK 侧的 `flash-sws.ps1 -BuildOnly`。

    ⚠️ 为什么是"调脚本"而不是在这里拼 `make`：工具链 PATH（`-v5f` 硬浮点 + `cygwin\bin`）
    与"整包由 postbuild 合并"这两件都属于**那套工具链**的知识，收在脚本一处；
    这里只交出受控的 `CommandSpec`（argv 由代码生成，配置里进不来命令）。
    """

    adapter_id: str
    script: str
    powershell: str
    project_dir: str

    def default_env(self) -> str:
        return BUILD_SUBDIR

    def probe(self, request: adapter_mod.ToolProbeRequest) -> adapter_mod.CommandSpec:
        return adapter_mod.CommandSpec(
            adapter_id=self.adapter_id,
            argv=(self.powershell, "-NoProfile", "-Command", "exit 0"),
            cwd=Path(self.project_dir or request.project_dir or "."),
            purpose="确认 PowerShell 起得来（构建的真正前置是脚本里的工具链路径）",
            timeout_s=60.0,
        )

    def build(self, request: adapter_mod.BuildRequest) -> adapter_mod.CommandSpec:
        return adapter_mod.CommandSpec(
            adapter_id=self.adapter_id,
            argv=(
                self.powershell, "-NoProfile", "-ExecutionPolicy", "Bypass",
                "-File", self.script,
                "-SdkDir", self.project_dir,
                "-BuildOnly",
            ),
            cwd=Path(self.project_dir or request.project_dir or "."),
            purpose="构建整包（make all + postbuild 合并 boot/app）",
            timeout_s=900.0,
        )

    def archive(self, discovery: Any, firmware: dict, env: str) -> dict | None:
        """这一路没有「按构建号存档」那套东西 ⇒ 如实返回 None（证据里就没有这一项）。"""
        del discovery, firmware, env
        return None


@dataclass(frozen=True)
class TelinkFlashAdapter:
    """烧录这一角色：调同一个脚本的默认模式（解锁 → 写入 → 复位）。"""

    adapter_id: str
    script: str
    powershell: str
    project_dir: str

    def upload(self, request: adapter_mod.UploadRequest) -> adapter_mod.CommandSpec:
        where = str(request.port or "台架配的口")
        return adapter_mod.CommandSpec(
            adapter_id=self.adapter_id,
            argv=(
                self.powershell, "-NoProfile", "-ExecutionPolicy", "Bypass",
                "-File", self.script,
                "-SdkDir", self.project_dir,
            ),
            cwd=Path(self.project_dir or request.project_dir or "."),
            purpose=f"SWS 烧录到 {where}（lf 0 0 解锁 → wf 写入 → rst 复位）",
            timeout_s=900.0,
        )

    def verify_upload(self, text: str) -> tuple[bool, str]:
        """写入确认的判据是**这个工具的日志**（esptool 那句在这里永远不会出现）。

        接缝是编排留的（`FlashAdapter.verify_upload`）：没有它的时候，编排会去
        找参考工具的 `Hash of data verified` —— 真机量到的结果就是“烧录明明
        成功了（`Download OK!`），报告却写 FAIL”。判据必须由目标自己说。
        """
        markers = ("File download to flash at address", "Download OK!")
        if all(marker in text for marker in markers):
            return True, ""
        return False, (
            "烧录日志里没有出现 SWS 工具的成功判据（`File download to flash at "
            "address … successfully` + `Download OK!`）⇒ 写入未被确认，请看 tool.log"
        )


@dataclass(frozen=True)
class TelinkDiscovery:
    """发现这一角色：“构建后必须有什么”由**这个目标**说（不是参考工程的三样产物）。

    ⚠️ 不给它的时候编排会向发现适配器要 `platformio.ini` —— 本工程的构建是
    `make` + 厂商工具链，那东西不存在 ⇒ precheck 会把它当成“缺工程文件”。
    """

    adapter_id: str
    project_dir: str

    def discovery(self, project_dir: Any = None, pio_env: Any = None) -> adapter_mod.Discovery:
        base = Path(self.project_dir or project_dir or ".")
        build_dir = base / "__mesh_audio__"
        image = build_dir / "__img_mesh_audio__.bin"
        return adapter_mod.Discovery(
            adapter_id=self.adapter_id,
            build_dir=build_dir,
            # 证据里要记“这次到底烧的是哪一份二进制”（哈希/尺寸都在这里）。
            binary=image,
            required_artifacts=((image, "mesh-audio 整包镜像（boot+app 已拼好）"),),
        )


def _declared_project_names() -> tuple[str, ...]:
    """设备**自称**的项目名（从本模块的声明里读：一处事实、一处来源）。"""
    expectation = declaration().identity_expectation
    value = (expectation.values or {}).get("project") if expectation else None
    return (str(value),) if value else ()


def web_facts() -> bench_target.Facts:
    """这块板在 Web 里怎么观察（**事实**；通信口从本机台架取，台架没点名时由系统枚举补上）。

    ⚠️ 本仓库这一路**只观察**：能力表里 build/flash/reset/symbolize/decode/metrics 逐项写着
    `unsupported` 并给了理由 —— 页面上看得到"做不到什么"，执行时也会当场拒。
    """
    return bench_target.Facts(
        target_id=TARGET_ID,
        label=f"{TARGET_LABEL} · 只读观察",
        platform="telink",
        device_key=DEVICE_KEY,
        device_label="Telink TL721X mesh-audio EVK（SWS 调试器 + USB CDC）",
        boundary="只读观察：不构建、不烧录、不动调制线（换固件请用 tools/sws-flash 那条路）",
        project_key=WEB_PROJECT_KEY,
        project_label=WEB_PROJECT_LABEL,
        port_env=ENV_VARS[f"{DEVICE_KEY}.port"],
        baud=115200,
        line_ending="crlf",
        identity_prefix=IDENTITY_PREFIX,
        identity_query=IDENTITY_QUERY,
        identity_parser=parse_identity,
        # ⚠️ **设备侧自称的项目名**（`@PWINFO {"project":…}`）：身份匹配就查它。
        # 直接从本模块的声明里读（一处事实、一处来源），不另写一份字符串。
        device_projects=_declared_project_names(),
        firmware_label="Telink TL721X mesh-audio 固件（JSON 身份行）",
        notes=(
            "身份按设备自报的 `@PWINFO {json}` 读（**平台原生**协议，解析用 core 那个纯函数）。",
            KNOWN_GAP_INFO_JSON,
            "通信口来自本机台架 `devices.%s.port`：没配就是空的候选项，不会去猜系统串口。"
            % DEVICE_KEY,
        ),
    )


def web_chain(*, runs_dir, repository, bus=None, transport=None) -> bench_target.Chain:
    """把这块板装成 Web 的一条链：**能观察，也能构建 + 烧录**（页面上的「启动验证」走这条）。

    ⚠️ 两条分支都真实存在，而且都**按本机台架说话**：

    - 台架把「脚本 / PowerShell / 工程根」都配上了 ⇒ 装上构建与烧录适配器、
      `pipeline_allowed=True`、并给出一个套件 —— 页面上的固件与套件下拉才选得到东西；
    - 没配全 ⇒ 退回只读观察链（不编一条假命令，也不假装能烧；页面会如实说没有可用的固件）。

    ⚠️ 这一路为什么敢开流水线：构建/烧录**不是 core 替我们做的**，而是本模块交出的
    `build` / `flash` 适配器（受控 `CommandSpec`，argv 由代码生成）。参考链仍是只读观察，
    要不要发运构建链是**目标自己的声明**。
    """
    facts = web_facts()
    base = bench_target.build(
        facts, runs_dir=runs_dir, repository=repository, bus=bus, transport=transport
    )
    machine = bench_config.active()
    script = machine.tool("telink_script", env_var=ENV_VARS["telink_script"]).value
    powershell = machine.tool("powershell", env_var=ENV_VARS["powershell"]).value
    project_dir = machine.project(FIRMWARE_ID, env_var=ENV_VARS[FIRMWARE_ID]).value
    if not (script and powershell and project_dir):
        return base

    declared = dict(base.profile.capabilities.declared)
    declared["build"] = "supported"
    declared["flash"] = "supported"
    caps = target_profile.Capabilities(declared=declared)

    spec = replace(
        base.registry.specs()[0],
        pipeline_allowed=True,
        role="observe+run",
        capabilities=caps,
    )
    registry = device_registry.DeviceRegistry(
        (spec,), probe=base.transport.port_probe, describe=devices_mod.port_description
    )
    plugins = bench_target.plugins_for(
        facts, registry=registry, transport=base.transport, caps=caps
    )
    from telink_project_tests import CATALOG, PROTOCOL
    project = project_package.ProjectPackage(
        key=facts.project_key,
        label=facts.project_label,
        token_domain="",
        suites=RUN_SUITES,
        test_catalog=CATALOG,
        test_protocol=PROTOCOL,
        identity_query=IDENTITY_QUERY,
        default_observe_seconds=float(facts.observe_seconds or 0.0),
        # 这一路没有字典 ⇒ 断言不依赖解码（别让它因为"没解码"而判不了）
        assertions_require_decode=False,
    )
    profile = replace(
        base.profile,
        capabilities=caps,
        suites=RUN_SUITES,
        pipeline_allowed=True,
        build_adapter=BUILD_ADAPTER_ID,
        flash_adapter=FLASH_ADAPTER_ID,
        notes=tuple(facts.notes) + (
            "构建与烧录由这一路自己的适配器执行（调用 SDK 侧的 flash-sws.ps1）："
            "三条 BDT 命令与工具链 PATH 都留在那份脚本里，core 只拿受控的 CommandSpec。",
        ),
    )
    return replace(
        base,
        profile=profile,
        project=project,
        registry=registry,
        plugins=plugins,
        adapters={
            "build": TelinkBuildAdapter(
                adapter_id=BUILD_ADAPTER_ID, script=script,
                powershell=powershell, project_dir=project_dir,
            ),
            "flash": TelinkFlashAdapter(
                adapter_id=FLASH_ADAPTER_ID, script=script,
                powershell=powershell, project_dir=project_dir,
            ),
            "discovery": TelinkDiscovery(
                adapter_id=f"{TARGET_ID}.make-discovery", project_dir=project_dir,
            ),
        },
    )


def vendor_tools() -> dict[str, tuple[str, ...]]:
    """这块板要用的**厂商可执行文件**（名字住在目标层：core 里不许出现它们）。

    ⚠️ 只报**名字**，不报路径：路径是本机事实（台架/环境变量/不猜）。
    """
    return {
        "SWS 烧录脚本（tools/sws-flash/flash-sws.ps1）": ("flash-sws.ps1",),
        "GNU make（构建用）": ("make", "make.exe"),
        "PowerShell（脚本的宿主）": ("powershell", "powershell.exe"),
    }


__all__ = [
    "ADAPTERS",
    "BUILD_ENTRY",
    "DEVICE_KEY",
    "ENV_VARS",
    "FIRMWARE_ID",
    "IDENTITY_QUERY",
    "IMAGE_ARTIFACT",
    "KNOWN_GAP_INFO_JSON",
    "LAYER",
    "TARGET_ID",
    "TARGET_LABEL",
    "TOOL_KEYS",
    "WEB_PROJECT_KEY",
    "WEB_PROJECT_LABEL",
    "bench_declaration",
    "declaration",
    "declarations",
    "doctor_declaration",
    "hwops_wirings",
    "parse_identity",
    "read_only_port",
    "web_chain",
    "web_facts",
    "vendor_tools",
]
