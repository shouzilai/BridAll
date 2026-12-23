#!/usr/bin/env python3
"""泰凌 TL721X 适配的契约测试（**不接硬件**）。

跑的是"每接一条硬件都要跑的那几件事"（见 `target_contract_harness.py`），
加上这一条适配**特有**的三条判据：

- **失败标记不许误触**：链接命令行里带 `error_handler.o`，所以裸 `error` 当失败标记
  会把每一次成功构建都判红 —— 这里拿**真实构建日志**里的那两行做回归；
- **只读开口不许碰 DTR/RTS**：与 stm32 那条参考实现**故意相反**（写了这块板就不回数据）；
- **身份走平台原生 JSON 协议**：解析器复用 core 的纯函数，不再自己对一条明文正则。

Run:  python tests\\test_telink_target.py
"""

from __future__ import annotations

from contextlib import contextmanager
import os
from pathlib import Path
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parent))

from target_contract_harness import (  # noqa: E402  (它会把 tools/ 与 targets/ 放进 sys.path)
    Reporter,
    check_bypass_has_teeth,
    check_declaration_shape,
    check_fuse,
    check_identity_from_build,
    check_identity_states,
    check_isolation,
    check_known_failure,
    check_machine_checks,
    check_normal_path,
    check_opensource,
    check_safety_gate,
    check_zero_output_timeout,
)

import telink_target as target  # noqa: E402

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "tools" / "webconsole"))
import bench_config  # noqa: E402
import hwops_check as check_mod  # noqa: E402
import hwops_fake as fake_mod  # noqa: E402

#: 设备真回过的两行（2026-10-16 实测，见 dev-log §9）。
REAL_IDENTITY_LINE = '@PWINFO {"project":"mesh-audio","build_id":"0x1234abcd"}'

#: 真实构建日志里含 `error` 的两行 —— **成功**构建里就有它们。
#: 这是"失败标记不许用裸 `error`"的现场证据。
REAL_SUCCESS_LINES_WITH_ERROR = (
    "riscv32-elf-gcc -O2 ... ./drivers/error_handler/error_handler.o ./app/_mesh_audio_/main.o",
    "+ FullyQualifiedErrorId : NativeCommandError",
)


@contextmanager
def _without_telink_env():
    """临时摘掉本机的 `PW_TELINK_*`，好测「这台机器什么都没配」那一面。

    ⚠️ 判据是"没配就得说没配"，而它必须**与开发机状态无关** —— 否则同一个仓库
    在不同机器上跑出不同结论。用完原样放回去。
    """
    saved = {name: os.environ.pop(name) for name in target.ENV_VARS.values()
             if name in os.environ}
    bench_config.reset()
    try:
        yield
    finally:
        os.environ.update(saved)
        bench_config.reset()


def test_declared_tools_and_registration() -> None:
    """登记表盖住每一个步骤；工具键都在声明里列过。"""
    reporter = Reporter(title="泰凌 装配形状")
    reporter.check("设备短名只标型号", target.web_facts().device_label == "TL721X")
    for declaration in target.declarations():
        used = {step.adapter_id for step in declaration.steps}
        missing = sorted(used - set(target.ADAPTERS))
        reporter.check(f"{declaration.adapter_id}：步骤里的适配器都在登记表里",
                       not missing, "、".join(missing))
        reporter.check("工具键都列在 tools 里",
                       all(step.tool in declaration.tools or not step.tool
                           for step in declaration.steps))
        reporter.check("transport 的适配器也登记了",
                       declaration.transport.adapter_id in target.ADAPTERS)
    reporter.check("登记表里没有多余的适配器",
                   not (set(target.ADAPTERS)
                        - {step.adapter_id for row in target.declarations()
                           for step in row.steps}
                        - {row.transport.adapter_id for row in target.declarations()}),
                   str(target.ADAPTERS))
    reporter.check("构建与烧录用同一个脚本工具（BDT 三条命令与工具链 PATH 只留一处）",
                   {row.adapter_id: row.step("build").tool for row in target.declarations()}
                   == {target.FIRMWARE_ID: "telink_script"})
    return reporter.finish()


def test_wirings_and_bench_keys() -> None:
    """装配：交出一条契约；台架键「配上/没配」分别有不同结论。

    ⚠️ 仓库里的测试**不许依赖开发机配没配**：本机真设过 `PW_TELINK_*` 时，
    「没配 ⇒ 站不住」那几条就会红 —— 而它们本身是对的。所以这里先把那几个变量
    摘掉、并 `bench_config.reset()`，测完再放回去。
    """
    reporter = Reporter(title="泰凌 装配与台架键")
    with _without_telink_env():
        bench_config.reset()
        wirings = target.hwops_wirings()
        reporter.check("交出一条装配", len(wirings) == 1, str(len(wirings)))
        reporter.check("装配带受控适配器登记表", all(row.registered for row in wirings))
        reporter.check("没有台架值时，装配如实说「站不住」", all(row.problems() for row in wirings))
        reporter.check("没有台架值时，工程根留空（**不猜路径**）",
                       all(row.project_dir == "" for row in wirings))
        reporter.check("没有台架值时，prepared 命令交不出来（不是编一条假的）",
                       all(not row.commands for row in wirings))

    declarations = tuple(row.declaration for row in wirings)
    registered = {}
    for row in wirings:
        registered.setdefault(row.declaration.target_id, []).extend(row.registered)
    sources = {Path(target.__file__).stem: Path(target.__file__).read_text(encoding="utf-8")}

    configured = {
        row.adapter_id: {key: (True, "测试里当成已配置") for key in row.declaration.bench_keys}
        for row in wirings
    }
    ok = check_mod.check_declarations(
        declarations, registered=registered, sources=sources, bench=configured
    )
    reporter.check("台架键都配上 ⇒ 没有判不过的项", not ok.problems, "；".join(ok.problems))

    empty = {row.adapter_id: {} for row in wirings}
    worse = check_mod.check_declarations(
        declarations, registered=registered, sources=sources, bench=empty
    )
    reporter.check("台架键没配上 ⇒ 如实报出来（不是静默通过）",
                   bool(worse.problems), str(len(worse.problems)))
    return reporter.finish()


def test_fake_end_to_end() -> None:
    """假工具走完五步 + 四条关键判据（每条硬件都要过的那一套）。"""
    reporter = Reporter(title="泰凌 假工具端到端")
    declaration = target.declarations()[0]
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        fake_mod.materialize(declaration, root)
        check_normal_path(
            reporter, declaration, root,
            device_identity={"project": "mesh-audio", "build_id": "0x1234abcd"},
        )
        check_safety_gate(reporter, declaration, root)
        check_known_failure(
            reporter, declaration, root,
            adapter_id="telink.make-build", marker="Error 1",
        )
        check_known_failure(
            reporter, declaration, root,
            adapter_id="telink.sws-flash", marker="Download Failed!",
        )
        check_zero_output_timeout(reporter, declaration, root, adapter_id="telink.make-build")
        check_fuse(reporter, declaration, root, adapter_id="telink.make-build")
    return reporter.finish()


def test_identity_protocol() -> None:
    """身份协议是**这块板的事实**：认那一行 JSON，认不出就返回 None。"""
    reporter = Reporter(title="泰凌 身份协议")
    fields = target.parse_identity(REAL_IDENTITY_LINE)
    reporter.check("认得出设备真回过的身份行",
                   fields == {"project": "mesh-audio", "build_id": "0x1234abcd"}, str(fields))
    reporter.check("认不出的行返回 None（不猜）", target.parse_identity("hello") is None)
    reporter.check("前缀对但 JSON 坏了 ⇒ None（不抛异常）",
                   target.parse_identity("@PWINFO {not json") is None)
    reporter.check("平台 §6.1 那条 INFO JSON 查询这块板答不了（已知缺口，写进声明了）",
                   target.IDENTITY_QUERY == "@PWINFO"
                   and "INFO JSON" in target.KNOWN_GAP_INFO_JSON
                   and "Command not found" in target.KNOWN_GAP_INFO_JSON)
    return reporter.finish()


def test_failure_markers_do_not_false_trigger() -> None:
    """**真实**成功构建日志里就有含 `error` 的行 —— 失败标记不许因此把成功判红。"""
    reporter = Reporter(title="泰凌 失败标记的误触防线")
    declaration = target.declarations()[0]
    criterion = declaration.step("build").success
    for line in REAL_SUCCESS_LINES_WITH_ERROR:
        hits = [marker for marker in criterion.failure_markers if marker in line]
        reporter.check(f"成功日志的这行不触发失败标记：{line[:48]}…", not hits, "、".join(hits))
    reporter.check("构建判据确实配了失败标记（不是空防线）",
                   bool(criterion.failure_markers), str(criterion.failure_markers))
    build_step = declaration.step("build")
    reporter.check("产物被声明成判据的一部分（光看退出码不算）",
                   criterion.kind == "log" and criterion.min_artifacts >= 1
                   and bool(build_step.artifacts),
                   f"kind={criterion.kind} min_artifacts={criterion.min_artifacts} "
                   f"artifacts={build_step.artifacts}")
    # ⚠️ 烧录那条**故意不写** `Error<0x`：`ac` 失败会打 `Error<0x1002>`，而它是可选的。
    flash = declaration.step("flash").success
    reporter.check("烧录的失败标记不含宽的 `Error<0x`（否则可选步骤 flaky 会误判失败）",
                   not any(marker.startswith("Error<0x") and len(marker) < 12
                           for marker in flash.failure_markers),
                   str(flash.failure_markers))
    return reporter.finish()


def test_read_only_port_does_not_touch_modem_lines() -> None:
    """只读开口**不许**碰 DTR/RTS —— 与 stm32 那条参考实现故意相反。"""
    reporter = Reporter(title="泰凌 只读开口的调制线")
    source = Path(target.__file__).read_text(encoding="utf-8")
    start = source.index("def read_only_port")
    body = source[start:source.index("\ndef ", start + 1)]
    reporter.check("实现里没有写 dtr / rts（写了这块板就不回数据）",
                   ".dtr" not in body and ".rts" not in body,
                   "、".join(token for token in (".dtr", ".rts") if token in body))
    reporter.check("文档里说清了这个反直觉点（换个人来改不会改回去）",
                   "DTR" in body and "相反" in body)
    reporter.check("没有 pyserial 时如实交 None（那一项报 unsupported，不冒充能读）",
                   target.hwops_wirings()[0].port_factory is not None
                   or target._has_pyserial() is False)
    return reporter.finish()


def test_the_shared_criteria() -> None:
    """共用夹具里的那一批判据（**不用 `standard_suite`**，见下）。

    ⚠️ 为什么不用 `standard_suite`：它把"设备自称的项目名"硬编码成 `<target_id>-demo`
    （`device_identity={"project": f"{primary.target_id}-demo"}`）。**这块板自称
    `mesh-audio`**，那是固件里的事实 —— 改声明去迁就夹具就是把假话写进契约。
    所以这里把同一批公共判据自己组装一遍，只把身份那条换成真值，判据本身一条不少。
    """
    reporter = Reporter(title="泰凌（共用判据）")
    declarations = target.declarations()
    primary = declarations[0]
    registered = {target.TARGET_ID: target.ADAPTERS}
    sources = {Path(target.__file__).stem: Path(target.__file__).read_text(encoding="utf-8")}

    check_declaration_shape(reporter, declarations)
    check_machine_checks(reporter, declarations, registered=registered, sources=sources)
    check_isolation(reporter, declarations)
    check_opensource(reporter, target)
    check_bypass_has_teeth(reporter, primary)

    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        fake_mod.materialize(primary, root)
        # 身份用**设备真会报的那个项目名**（不是夹具默认的 `<target_id>-demo`）。
        check_normal_path(
            reporter, primary, root,
            device_identity={"project": "mesh-audio", "build_id": "0x1234abcd"},
        )
        check_identity_from_build(reporter, primary, root)
        check_safety_gate(reporter, primary, root)
        check_identity_states(
            reporter, primary, root, wrong_identity={"project": "some-other-board", "build_id": "0"}
        )
        for adapter_id, marker in (
            ("telink.make-build", "Error 1"),
            ("telink.sws-flash", "Download Failed!"),
        ):
            check_known_failure(reporter, primary, root, adapter_id=adapter_id, marker=marker)
        check_zero_output_timeout(
            reporter, primary, root, adapter_id=primary.step("build").adapter_id
        )
        check_fuse(reporter, primary, root, adapter_id=primary.step("build").adapter_id)
    return reporter.finish()


def test_page_level_chain_guards() -> None:
    """页面级这条链上的三道刹车（都是真机上量出来的，见 dev-log §14）。

    这三条都不是"风格问题"，每一条都对应一次真实误判：

    1. **烧录判据**：认 SWS 下载工具自己的两行，而不是参考工具的 `Hash of data verified`
       —— 否则一次成功的烧录会被判成 FAIL（日志里明明写着 `Download OK!`）；
    2. **产物声明**：发现适配器要说得出"构建后必须有什么"以及本次的二进制
       （证据里要记 sha256，才知道这一轮跑的是哪一份镜像）；
    3. **烧录确认**：`Pipeline.start` 必须真的**接得住** `confirm_flash`
       —— 以前 `server.py` 传了、编排里却没有这个形参，于是一个 `confirm_flash=false`
       的请求照样把板子写了。
    """
    reporter = Reporter(title="泰凌（页面级这条链的刹车）")

    flash = target.TelinkFlashAdapter(
        adapter_id="telink.sws-flash", script="x.ps1", powershell="ps.exe", project_dir="."
    )
    good = (
        "TC32 EVK: Swire ok\n"
        "File download to flash at address 0x00000000: 446176 bytes successfully\n"
        "Download OK!\n"
    )
    ok, note = flash.verify_upload(good)
    reporter.check("SWS 工具自己那两行 ⇒ 写入已确认", bool(ok) and not note, f"{ok!r} {note!r}")
    ok2, note2 = flash.verify_upload(
        "File download to flash at address 0x0: 1 bytes successfully\n"
    )
    reporter.check(
        "只出现半句 ⇒ 不确认（而且给得出理由）", (not ok2) and bool(note2), f"{ok2!r} {note2!r}"
    )

    found = target.TelinkDiscovery(adapter_id="telink.d", project_dir="C:/sdk").discovery()
    reporter.check(
        "发现适配器声明了固件镜像与构建产物",
        found.binary is not None
        and "__img_mesh_audio__.bin" in str(found.binary)
        and len(found.required_artifacts) == 1,
        f"binary={found.binary} required={found.required_artifacts}",
    )

    import inspect

    import pipeline

    params = inspect.signature(pipeline.Pipeline.start).parameters
    reporter.check(
        "Pipeline.start 接得住 confirm_flash（烧录确认不是装饰）",
        "confirm_flash" in params,
        f"参数表：{sorted(params)}",
    )
    return reporter.finish()


TESTS = (
    test_declared_tools_and_registration,
    test_wirings_and_bench_keys,
    test_fake_end_to_end,
    test_identity_protocol,
    test_failure_markers_do_not_false_trigger,
    test_read_only_port_does_not_touch_modem_lines,
    test_the_shared_criteria,
    test_page_level_chain_guards,
)


def main() -> int:
    failures = 0
    for test in TESTS:
        print(f"\n=== {test.__name__} ===")
        failures += test()
    print(f"\n{len(TESTS)} 组测试，{failures} 组有失败")
    return 1 if failures else 0


if __name__ == "__main__":
    raise SystemExit(main())
