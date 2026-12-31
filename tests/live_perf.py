"""实时观察基线。仅在临时目录装配内存串口，由 Chromium 发起嗅探和连接。

python tests/live_perf.py --ports 1 3 6 --rate 150 --seconds 45 --profile
python tests/live_perf.py --ports 3 --rate 400 --seconds 20 --interact
每路每秒 rate 行，默认每行 72 字节（含 CRLF），以 50 ms 为一批。
"""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import subprocess
import tempfile
import time

from browser_e2e import bench_setup, console_server, find_playwright, fixtures


def make_line(port: int, seq: int, stamp: int, mixed: bool) -> bytes:
    widths = (24, 60, 100, 750, 32, 260, 40)
    width = widths[seq % len(widths)] if mixed else 70
    fill = "列" if mixed and seq % 11 == 1 else "."
    return f"PERF {port} {seq} {stamp} ".ljust(width, fill).encode("utf-8") + b"\r\n"


def measure(work: Path, node: str, modules: str, count: int, rate: int, seconds: int,
            profile: bool = False, mixed: bool = False, interact: bool = False, *, byte_view=None) -> dict:
    ports = tuple(f"socket://127.0.0.1:878{i}" for i in range(count))
    fake = fixtures.FakeTransport({p: fixtures.IDENTITY_LINE for p in ports}, enumerated=ports)
    bench = work / "bench.local.json"
    bench.write_text(json.dumps({"schema": 1, "tools": {}, "projects": {}, "devices": {}}), encoding="utf-8")
    bench_setup.install_from(cli_path=str(bench), environ={})
    assembly = console_server.build_live_assembly(
        work / "runs", sessions_dir=work / "sessions", imports_dir=work / "imports",
        sniff_dir=work / "sniff", transport=fake.as_transport(),
    )
    running = fixtures.Running(assembly)
    expected = [bytearray() for _ in ports]
    driver = Path(__file__).with_suffix(".js").resolve()
    config = {"url": f"http://127.0.0.1:{running.port}/", "ports": ports,
              "lines": rate * seconds, "seconds": seconds, "profile": profile, "mixed": mixed,
              "interact": interact}
    if byte_view:
        config["byteView"] = byte_view.mode
    try:
        with subprocess.Popen([node, str(driver), json.dumps(config)], cwd=work,
                              env=dict(os.environ, NODE_PATH=modules), stdout=subprocess.PIPE,
                              text=True, encoding="utf-8") as proc:
            try:
                deadline = time.monotonic() + (120 if byte_view else 45)
                if byte_view:
                    byte_view.prepare(work, proc, fake, ports, deadline)
                while not (work / "ready").exists():
                    if proc.poll() is not None or time.monotonic() > deadline:
                        raise RuntimeError("浏览器未完成模拟端口连接")
                    time.sleep(.025)
                sessions = {row["port"]: row["session_id"] for row in assembly.observe.instance_rows()
                            if row["holding"]}
                if set(sessions) != set(ports) or any(p not in fake.handles for p in ports):
                    raise RuntimeError("模拟端口与实时会话不一致")
                if byte_view:
                    byte_view.start(work)
                start = time.monotonic()
                for tick in range(1, seconds * 20 + 1):
                    time.sleep(max(0, start + tick / 20 - time.monotonic()))
                    for i, port in enumerate(ports):
                        stamp = time.time_ns() // 1_000_000
                        numbers = range((tick - 1) * rate // 20, tick * rate // 20)
                        batch = b"".join(make_line(i, seq, stamp, mixed) for seq in numbers)
                        if batch:
                            expected[i].extend(batch)
                            fake.handles[port].feed(batch)
                    if byte_view and tick % 10 == 0:
                        byte_view.sample()
                feed_seconds = time.monotonic() - start
                output, _ = proc.communicate(timeout=35)
                if proc.returncode:
                    raise RuntimeError(f"浏览器测量失败 {proc.returncode}")
                metrics = json.loads(output)
                if byte_view:
                    metrics.update(byte_view.report())
            finally:
                if proc.poll() is None:
                    proc.kill()
                    proc.wait()
    finally:
        assembly.observe.disconnect_all(reason="模拟负载结束")
        running.close()
    # 身份应答可在负载前写入。逐路逐字节比较整个负载区，不能用文件尺寸代替。
    matched = []
    for i, port in enumerate(ports):
        raw = (work / "sessions" / sessions[port] / "raw.bin").read_bytes()
        matched.append(raw[raw.find(b"PERF "):] == expected[i])
    if byte_view:
        metrics["session_ids"] = list(sessions.values())
    return {"ports": count, "lines_per_port": rate * seconds, "rate_per_port": rate,
            "feed_seconds": round(feed_seconds, 3), "bytes": sum(map(len, expected)),
            "mixed": mixed, "raw_match": matched, **metrics}


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--ports", type=int, choices=range(1, 7), nargs="+", default=[1, 3, 6])
    parser.add_argument("--rate", type=int, default=150)
    parser.add_argument("--seconds", type=int, default=10)
    parser.add_argument("--profile", action="store_true", help="记录渲染、JS 堆和行数，单路达到保留上限或多路至少 500 行时复验回读")
    parser.add_argument("--mixed", action="store_true", help="混合长短行和中文，验证换行与回读")
    parser.add_argument("--interact", action="store_true", help="并排采集期间上翻、拖选和暂停，延迟含暂停时间")
    args = parser.parse_args()
    if min(args.seconds, args.rate) < 1 or max(args.ports) * args.seconds * args.rate > 1_000_000:
        parser.error("速率和时长须为正值，每组不超过一百万行")
    if args.interact and min(args.ports) < 2:
        parser.error("采集期间交互需要至少两路，例如 --ports 3 --rate 400 --seconds 20")
    node, modules, reason = find_playwright()
    if not node:
        parser.error(reason)
    failed = False
    for count in args.ports:
        with tempfile.TemporaryDirectory(prefix="live-perf-") as directory:
            result = measure(Path(directory), node, modules, count, args.rate, args.seconds,
                             args.profile, args.mixed, args.interact)
            print(json.dumps(result, ensure_ascii=False), flush=True)
            if (not all(result["raw_match"]) or result["wrong_route"] or result["page_errors"]
                    or result["reordered"] or max(result["mounted"]) > result["limit"]
                    or max(result["tail_gap_px"]) > 8
                    or result["seen"] != [result["lines_per_port"]] * count):
                failed = True
    return int(failed)


if __name__ == "__main__":
    raise SystemExit(main())
