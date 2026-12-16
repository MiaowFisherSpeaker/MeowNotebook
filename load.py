"""服务器负载和 SSH 链路质量,给网页上的悬浮球用:分清"慢"是服务器忙还是网络在丢包。

只在被请求时采样(两次请求之间的差值),没人看就不花 CPU。只有 Linux 有 /proc;
别的系统只返回能拿到的(load、磁盘),其余为 None。
"""
import os
import re
import shutil
import subprocess
import threading
import time
from pathlib import Path

MIN_GAP = 1.0    # 比这更密的请求共用上一次的结果
MAX_GAP = 90     # 上一次采样太久以前:差值说明不了现在,先短暂采样一次
WARMUP = 0.4
LINK_WINDOW = 60  # 链路重传率按最近这么多秒算:包太少时几秒的差值没有意义
LINK_MIN_SEGS = 30

_lock = threading.Lock()
_prev = None      # (时刻, cpu 计数, {pid: cpu 时间})
_result = None
_links = []       # [(时刻, {连接: (已发包, 重传包)})]


def _read(p):
    try:
        return Path(p).read_text()
    except OSError:
        return ""


def _cpu():
    """(总时间, 空闲, iowait),单位是时钟滴答。"""
    v = [int(x) for x in _read("/proc/stat").split("\n", 1)[0].split()[1:9]]
    return (sum(v), v[3], v[4]) if len(v) == 8 else None


def _procs():
    """{pid: (cpu 滴答, 内存字节, 名字)}"""
    out, page = {}, os.sysconf("SC_PAGE_SIZE")
    try:
        pids = [d for d in os.listdir("/proc") if d.isdigit()]
    except OSError:
        return out
    for pid in pids:
        s = _read(f"/proc/{pid}/stat")
        if not s:
            continue
        name, rest = s[s.find("(") + 1:s.rfind(")")], s[s.rfind(")") + 2:].split()
        out[int(pid)] = (int(rest[11]) + int(rest[12]), int(rest[21]) * page, name)
    return out


def _mem():
    m = {k: int(v) * 1024 for k, v in re.findall(r"^(\w+):\s+(\d+) kB", _read("/proc/meminfo"), re.M)}
    if "MemTotal" not in m:
        return None
    return {"total": m["MemTotal"], "avail": m.get("MemAvailable", m.get("MemFree", 0)),
            "swap_total": m.get("SwapTotal", 0), "swap_used": m.get("SwapTotal", 0) - m.get("SwapFree", 0)}


def _pressure(what):
    """PSI:最近 10 秒里有多大比例的时间有任务在等这种资源(%)。"""
    m = re.search(r"^some avg10=([\d.]+)", _read(f"/proc/pressure/{what}"), re.M)
    return float(m.group(1)) if m else None


def _ssh_ports():
    txt = _read("/etc/ssh/sshd_config")
    return {22, *(int(x) for x in re.findall(r"^\s*Port\s+(\d+)", txt, re.M | re.I))}


def parse_ss(text):
    """`ss -tinOH` 的输出 → {(本地, 对端): {"rtt", "cwnd", "sent", "retrans"}}"""
    out = {}
    for line in text.splitlines():
        a = re.search(r"(\S+:\d+)\s+(\S+:\d+)\s", line)
        rtt = re.search(r"\brtt:([\d.]+)/", line)
        sent = re.search(r"\bdata_segs_out:(\d+)", line)
        if not (a and rtt and sent):
            continue
        ret = re.search(r"\bretrans:\d+/(\d+)", line)
        cwnd = re.search(r"\bcwnd:(\d+)", line)
        out[a.groups()] = {"rtt": float(rtt.group(1)), "cwnd": int(cwnd.group(1)) if cwnd else None,
                           "sent": int(sent.group(1)), "retrans": int(ret.group(1)) if ret else 0}
    return out


def link_stats(history, cur, now):
    """最近 LINK_WINDOW 秒内所有 SSH 连接一共发了多少包、重传多少。窗口内的包太少就退回各连接建立以来的累计。"""
    base = next((c for t, c in history if now - t <= LINK_WINDOW), {})
    sent = retrans = 0
    for k, v in cur.items():
        if k in base:
            sent += max(0, v["sent"] - base[k][0])
            retrans += max(0, v["retrans"] - base[k][1])
    recent = sent >= LINK_MIN_SEGS
    if not recent:
        sent, retrans = sum(v["sent"] for v in cur.values()), sum(v["retrans"] for v in cur.values())
    busiest = max(cur.values(), key=lambda v: v["sent"])
    return {"conns": len(cur), "sent": sent, "retrans": retrans, "recent": recent, "rtt": round(busiest["rtt"]),
            "loss": round(100 * retrans / sent, 1) if sent >= LINK_MIN_SEGS else None}


def _link(now):
    ss = shutil.which("ss")
    if not ss:
        return None
    cond = " or ".join(f"sport = :{p}" for p in sorted(_ssh_ports()))
    try:
        txt = subprocess.run([ss, "-tinOH", "state", "established", f"( {cond} )"], capture_output=True, text=True,
                             timeout=3, stdin=subprocess.DEVNULL).stdout
    except (OSError, subprocess.TimeoutExpired):
        return None
    cur = {k: v for k, v in parse_ss(txt).items() if not k[1].startswith(("127.", "[::1]"))}
    res = link_stats(_links, cur, now) if cur else None
    _links.append((now, {k: (v["sent"], v["retrans"]) for k, v in cur.items()}))
    while len(_links) > 2 and now - _links[0][0] > LINK_WINDOW:
        _links.pop(0)
    return res


def verdict(r):
    """一句话结论:[级别 ok / warn / bad, 文字]。"""
    ncpu, cpu, mem, psi, link = r["ncpu"], r["cpu"], r["mem"], r["psi"], r["link"]
    why = []
    if cpu is not None and cpu >= 85:
        why.append(f"CPU 用了 {cpu:.0f}%")
    elif r["load"] and r["load"][0] > 2 * ncpu:
        why.append(f"排队的任务多(load {r['load'][0]:.1f},{ncpu} 核)")
    if mem and mem["total"] and mem["avail"] / mem["total"] < .08 or (psi["memory"] or 0) >= 10:
        why.append("内存紧张")
    if (psi["io"] or 0) >= 30:
        why.append("磁盘读写排队")
    if r["disk"] and r["disk"]["free"] < 1 << 30:
        why.append("磁盘快满了")
    if why:
        return ["bad", "服务器忙:" + "、".join(why)]
    loss = link and link["loss"]
    if loss is not None and loss >= 3:
        if not link["recent"]:  # 最近没什么流量,只有累计值:说明链路差过,不代表现在
            return ["warn", f"服务器不忙;SSH 连接连上以来重传 {loss:g}%,网络可能在丢包"]
        return ["bad" if loss >= 8 else "warn", f"服务器不忙,慢在网络:SSH 连接重传 {loss:g}%"]
    return ["ok", "服务器不忙"]


def get():
    global _prev, _result
    with _lock:
        now = time.monotonic()
        if _result and now - _prev[0] < MIN_GAP:
            return _result
        if not _prev or now - _prev[0] > MAX_GAP:
            _prev = (now, _cpu(), _procs())
            time.sleep(WARMUP)
            now = time.monotonic()
        t0, c0, p0 = _prev
        c1, p1 = _cpu(), _procs()
        cpu = iowait = None
        if c0 and c1 and c1[0] > c0[0]:
            total = c1[0] - c0[0]
            cpu = round(100 * (1 - (c1[1] - c0[1] + c1[2] - c0[2]) / total), 1)
            iowait = round(100 * max(0, c1[2] - c0[2]) / total, 1)
        hz = os.sysconf("SC_CLK_TCK")
        # 占 CPU(100 = 一个核)和占内存最多的几个进程
        use = [{"pid": pid, "name": n, "rss": rss, "cpu": round(100 * max(0, t - p0[pid][0]) / hz / (now - t0), 1) if pid in p0 else 0}
               for pid, (t, rss, n) in p1.items()]
        top = {p["pid"]: p for p in sorted(use, key=lambda p: -p["cpu"])[:3] if p["cpu"] >= 1}
        top.update((p["pid"], p) for p in sorted(use, key=lambda p: -p["rss"])[:2])
        try:
            load = [round(x, 2) for x in os.getloadavg()]
        except OSError:
            load = None
        du = shutil.disk_usage(Path(__file__).resolve().parent)
        r = {"ncpu": os.cpu_count() or 1, "cpu": cpu, "iowait": iowait, "load": load, "mem": _mem(),
             "psi": {k: _pressure(k) for k in ("cpu", "memory", "io")},
             "disk": {"total": du.total, "free": du.free}, "link": _link(now),
             "top": sorted(top.values(), key=lambda p: (-p["cpu"], -p["rss"]))}
        r["verdict"] = verdict(r)
        _prev, _result = (now, c1, p1), r
        return r
