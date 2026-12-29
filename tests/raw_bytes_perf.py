"""在 Windows 上复验原始行字节对照。独立 Chromium + 双路内存串口，保留每轮证据。

python tests/raw_bytes_perf.py --output artifacts/row-bytes --rounds 3
"""
from __future__ import annotations

import argparse
import ctypes as c
import json
import os
from pathlib import Path
import statistics
import time

from live_perf import find_playwright, measure


class Memory(c.Structure):
    """PROCESS_MEMORY_COUNTERS_EX2，页错误计数后为 11 个 SIZE_T。"""
    _fields_ = [("cb", c.c_uint32), ("faults", c.c_uint32)] + [
        (key, c.c_size_t) for key in (
            "peak_ws ws peak_paged paged peak_nonpaged nonpaged page peak_page "
            "private_commit private_ws shared_commit"
        ).split()
    ]


def counters(pid):
    kernel = c.windll.kernel32
    kernel.OpenProcess.restype = c.c_void_p
    handle = c.c_void_p(kernel.OpenProcess(0x1000 | 0x0010, False, pid))
    if not handle:
        raise c.WinError()
    try:
        mem = Memory()
        mem.cb = c.sizeof(mem)
        if not c.windll.psapi.GetProcessMemoryInfo(handle, c.byref(mem), mem.cb):
            raise c.WinError()
        if not mem.private_ws:
            raise RuntimeError("本机无法取得专用工作集")
        times = [c.c_uint64() for _ in range(4)]
        if not kernel.GetProcessTimes(handle, *(c.byref(t) for t in times)):
            raise c.WinError()
        return (times[2].value + times[3].value) / 1e7, mem.private_ws
    finally:
        kernel.CloseHandle(handle)


class Probe:
    def __init__(self, mode):
        self.mode = mode
        self.samples = []
        self.checkpoints = []

    def prepare(self, work, proc, fake, ports, deadline):
        while not (work / "seed").exists():
            if proc.poll() is not None or time.monotonic() > deadline:
                raise RuntimeError("等待双路连接失败")
            time.sleep(.025)
        seed = b"".join(f"BYTE {i} ".encode() + bytes([0, 8, 255, 65, 13, 10]) for i in range(8))
        for port in ports:
            fake.handles[port].feed(seed)
        if self.mode == "repeat":
            token = work / "checkpoint.json"
            while not (work / "ready").exists():
                if proc.poll() is not None or time.monotonic() > deadline:
                    raise RuntimeError("反复开合未完成")
                if token.exists():
                    point = json.loads(token.read_text(encoding="utf-8"))
                    point["browser_ws"] = sum(counters(pid)[1] for pid in point.pop("pids"))
                    point["server_ws"] = counters(os.getpid())[1]
                    self.checkpoints.append(point)
                    token.unlink()
                time.sleep(.01)

    def start(self, work):
        self.pids = json.loads((work / "processes.json").read_text(encoding="utf-8"))
        self.t0 = time.monotonic()
        self.sample()

    def sample(self):
        browser = [counters(pid) for pid in self.pids]
        cpu, physical = counters(os.getpid())
        self.samples.append(dict(t=time.monotonic() - self.t0,
                                 browser_s=sum(x[0] for x in browser), server_s=cpu,
                                 browser_ws=sum(x[1] for x in browser), server_ws=physical))

    def report(self):
        start, last = self.samples[0], self.samples[-1]
        cores = os.cpu_count()
        result = dict(samples=self.samples, cores=cores, processes=len(self.pids))
        for key in ("browser", "server"):
            busy = last[key + "_s"] - start[key + "_s"]
            result[key + "_cpu"] = round(100 * busy / (last["t"] - start["t"]) / cores, 3)
            result[key + "_mib"] = round(statistics.median(
                s[key + "_ws"] for s in self.samples) / 2**20, 3)
        result["checkpoints"] = self.checkpoints
        return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--rounds", type=int, default=3)
    parser.add_argument("--seconds", type=int, default=8)
    parser.add_argument("--rate", type=int, default=100)
    parser.add_argument("--repeat", action="store_true", help="固定日志做 20 次展开五行及全部收起，再注入负载")
    args = parser.parse_args()
    if os.name != "nt":
        parser.error("本脚本需要 Windows 专用工作集计数器")
    if min(args.seconds, args.rate, args.rounds) < 1 or args.rate * args.seconds > 4500:
        parser.error("参数必须为正数，每路限 4500 行，避免选中行被日志上限裁掉")
    node, modules, reason = find_playwright()
    if not node:
        parser.error(reason)
    args.output.mkdir(parents=True, exist_ok=False)
    modes = ["repeat"] if args.repeat else ["unused", "hover", "one", "five", "closed"]
    for i in range(args.rounds):
        # 每次重新建浏览器，轮换次序，减小时间趋势的影响。
        for mode in modes[i % len(modes):] + modes[:i % len(modes)]:
            work = args.output / f"{i+1}-{mode}"
            work.mkdir()
            result = measure(work, node, modules, 2, args.rate, args.seconds, byte_view=Probe(mode))
            (work / "result.json").write_text(json.dumps(result, indent=2), encoding="utf-8")
            print(work.name, result["browser_cpu"], result["browser_mib"], result["latency_ms"], flush=True)
            if (not all(result["raw_match"]) or result["page_errors"] or result["wrong_route"]
                    or result["reordered"] or result["seen"] != [args.seconds * args.rate] * 2
                    or max(result["tail_gap_px"]) > 8 or max(result["mounted"]) > result["limit"]):
                raise RuntimeError(f"{work.name} 负载校验失败，见 result.json")


if __name__ == "__main__":
    main()
