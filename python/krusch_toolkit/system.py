"""
@module system
Hardware and thermal monitoring utilities for Linux compute hosts.
"""

import math
import re
import subprocess
import time
from types import MappingProxyType
from typing import Any

SANDBOX_LOAD_DEFAULTS = MappingProxyType(
    {
        "marker": "__KRUSCH_LOAD__",
        "io_sat_full60": 50.0,
        "mem_warn_pct": 85.0,
        "disk_warn_pct": 90.0,
        "load_warn_per_core": 1.5,
    }
)

_PROBE_MARKER_RE = re.compile(r"^[A-Za-z0-9_:-]{4,64}$")

def get_liquid_temp():
    """
    Get the liquid temperature from the AIO cooler via liquidctl.
    Currently supports Corsair H100i series AIO coolers via liquidctl.
    
    Returns:
        float or None: Liquid temperature in Celsius, or None if unreadable.
    """
    try:
        result = subprocess.run(
            ['liquidctl', '--match', 'H100i', 'status'],
            capture_output=True,
            text=True,
            check=True,
            timeout=5,
        )
        output = result.stdout
        match = re.search(r'Liquid temperature\s+([\d.]+)', output)
        if match:
            return float(match.group(1))
        return None
    except Exception as e:
        # Non-critical: some nodes may not have liquidctl or the H100i
        return None

def check_thermal_safety(max_liquid_temp=43, silent=False):
    """
    Check if the system is within safe thermal operating limits.
    Default threshold is 43.0°C (liquid).
    
    Args:
        max_liquid_temp (float): Liquid temperature threshold in Celsius.
        silent (bool): If True, returns Boolean instead of raising Exception.
        
    Returns:
        bool: True if safe, False if unsafe (only if silent=True).
        
    Raises:
        RuntimeError: If temperature exceeds threshold and silent is False.
    """
    temp = get_liquid_temp()
    
    if temp is None:
        return True # Assume safe if sensor is missing
        
    if temp > max_liquid_temp:
        if silent:
            return False
        raise RuntimeError(f"THERMAL ALERT: Liquid temperature is {temp}°C (Threshold: {max_liquid_temp}°C). Please offload workload or maximize fans.")
        
    return True


def shell_quote_single(value: Any) -> str:
    """Safely POSIX single-quote a shell string."""
    raw = "" if value is None else str(value)
    return "'" + raw.replace("'", "'\\''") + "'"


def wrap_command_with_load_probe(command: str, *, marker: str | None = None) -> str:
    """
    Wrap a POSIX shell command to piggyback Linux IO PSI, loadavg, cgroup v2/v1-aware memory,
    workdir disk usage, and monotonic `/proc/uptime` timing while preserving exact exit code.
    """
    if not isinstance(command, str) or not command:
        raise TypeError("wrap_command_with_load_probe requires a non-empty command string.")
    safe_marker = (
        marker
        if isinstance(marker, str) and _PROBE_MARKER_RE.fullmatch(marker)
        else SANDBOX_LOAD_DEFAULTS["marker"]
    )
    uptime = lambda var: f"{{ read {var} __k_idle < /proc/uptime; }} 2>/dev/null || {var}=-"
    probe = "\n".join(
        [
            """io=$(awk '/^full/{split($3,a,"=");print a[2];exit}' /proc/pressure/io 2>/dev/null)""",
            """ld=$(cut -d' ' -f1 /proc/loadavg 2>/dev/null)""",
            """lim=$(cat /sys/fs/cgroup/memory.max /sys/fs/cgroup/memory/memory.limit_in_bytes 2>/dev/null | head -n1)""",
            """cur=$(cat /sys/fs/cgroup/memory.current /sys/fs/cgroup/memory/memory.usage_in_bytes 2>/dev/null | head -n1)""",
            """ina=$(awk '/^(total_)?inactive_file /{print $2;exit}' /sys/fs/cgroup/memory.stat /sys/fs/cgroup/memory/memory.stat 2>/dev/null)""",
            """mem=$(awk -v l="$lim" -v c="$cur" -v i="${ina:-0}" '/^MemTotal:/{t=$2}/^MemAvailable:/{a=$2}END{if(!t)exit;u=(t-a)*1024;t*=1024;if(l~/^[0-9]+$/&&l<t&&c~/^[0-9]+$/){t=l;u=c-i;if(u<0)u=0}print int(u/1048576), int(t/1048576)}' /proc/meminfo 2>/dev/null)""",
            """dsk=$(df -Pk . 2>/dev/null | awk 'NR==2{print $3, $2}')""",
            f"""printf '\\n{safe_marker} %s %s %s %s %s %s\\n' "${{io:--}}" "${{ld:--}}" "${{mem:-- -}}" "${{dsk:-- -}}" "${{__k_t0:--}}" "${{__k_t1:--}}" """,
        ]
    )
    return (
        f"{uptime('__k_t0')}\n"
        f"(eval {shell_quote_single(command)})\n"
        f"__k_rc=$?\n"
        f"{uptime('__k_t1')}\n"
        f"(set +eu\n{probe}\n) 2>/dev/null\n"
        f"(exit $__k_rc)"
    )


_STRICT_PROBE_NUM_RE = re.compile(r"^\d+(?:\.\d+)?$")


def _parse_probe_float(raw: str | None) -> float | None:
    if raw is None or raw == "-":
        return None
    if not _STRICT_PROBE_NUM_RE.fullmatch(raw):
        return None
    try:
        val = float(raw)
    except ValueError:
        return None
    return val if math.isfinite(val) and val >= 0 else None


def extract_load_sample(
    stdout: Any,
    *,
    now_ms: int | None = None,
    marker: str | None = None,
) -> dict[str, Any]:
    """Strip piggybacked tail load-probe trailer from stdout and return clean stdout, sample, and command_ms."""
    raw = "" if stdout is None else str(stdout)
    safe_marker = (
        marker
        if isinstance(marker, str) and _PROBE_MARKER_RE.fullmatch(marker)
        else SANDBOX_LOAD_DEFAULTS["marker"]
    )
    ts = int(now_ms) if now_ms is not None else int(time.time() * 1000)

    at = raw.rfind(f"\n{safe_marker} ")
    prefix_len = len(safe_marker) + 2
    if at < 0:
        if raw.startswith(f"{safe_marker} "):
            at = 0
            prefix_len = len(safe_marker) + 1
        else:
            return {"stdout": raw}

    end = raw.find("\n", at + 1)
    trailing = "" if end < 0 else raw[end + 1 :]
    if trailing.strip():
        return {"stdout": raw}

    line = (raw[at + prefix_len :] if end < 0 else raw[at + prefix_len : end]).strip()
    fields = line.split()
    if len(fields) != 8 or not all(f == "-" or _STRICT_PROBE_NUM_RE.fullmatch(f) for f in fields):
        return {"stdout": raw}

    rest = raw[:at] + trailing
    parsed = [_parse_probe_float(f) for f in fields]
    result: dict[str, Any] = {"stdout": rest}
    io_val, load1, mem_used, mem_total, disk_used_kb, disk_total_kb, t0, t1 = parsed
    if t0 is not None and t1 is not None and t1 >= t0:
        result["command_ms"] = round((t1 - t0) * 1000)
    if (
        load1 is not None
        and mem_used is not None
        and mem_total
        and disk_used_kb is not None
        and disk_total_kb
    ):
        disk_used_gb = round(disk_used_kb / 1_048_576.0, 1)
        disk_total_gb = round(disk_total_kb / 1_048_576.0, 1)
        mem_used_pct = round((mem_used / mem_total) * 100.0, 1)
        disk_used_pct = round((disk_used_kb / disk_total_kb) * 100.0, 1)
        result["sample"] = {
            "sampled_at": ts,
            "io_full60": io_val,
            "load1": load1,
            "mem_used_mb": mem_used,
            "mem_total_mb": mem_total,
            "mem_used_pct": mem_used_pct,
            "disk_used_gb": disk_used_gb,
            "disk_total_gb": disk_total_gb,
            "disk_used_pct": disk_used_pct,
        }
    return result


def format_sandbox_load_alert(
    sample: dict[str, Any] | None,
    *,
    shared: bool = False,
    cpu_cores: int = 1,
    io_sat_full60: float | None = None,
    mem_warn_pct: float | None = None,
    disk_warn_pct: float | None = None,
    load_warn_per_core: float | None = None,
    label: str = "sandbox",
) -> str | None:
    """Return a concise 1-line sandbox strain alert ONLY when strained or shared; None when healthy."""
    if not isinstance(sample, dict):
        return None
    io_thresh = float(io_sat_full60) if io_sat_full60 is not None else float(SANDBOX_LOAD_DEFAULTS["io_sat_full60"])
    mem_thresh = float(mem_warn_pct) if mem_warn_pct is not None else float(SANDBOX_LOAD_DEFAULTS["mem_warn_pct"])
    disk_thresh = float(disk_warn_pct) if disk_warn_pct is not None else float(SANDBOX_LOAD_DEFAULTS["disk_warn_pct"])
    load_per_core = float(load_warn_per_core) if load_warn_per_core is not None else float(SANDBOX_LOAD_DEFAULTS["load_warn_per_core"])
    cores = max(1, int(cpu_cores))
    clean_label = label.strip() if isinstance(label, str) and label.strip() else "sandbox"

    mem_used = sample.get("mem_used_mb", 0)
    mem_total = sample.get("mem_total_mb", 0)
    disk_used = sample.get("disk_used_gb", 0)
    disk_total = sample.get("disk_total_gb", 0)
    mem_pct = sample.get("mem_used_pct")
    if mem_pct is None:
        mem_pct = round((mem_used / mem_total) * 100.0, 1) if mem_total else 0.0
    disk_pct = sample.get("disk_used_pct")
    if disk_pct is None:
        disk_pct = round((disk_used / disk_total) * 100.0, 1) if disk_total else 0.0

    io_full60 = sample.get("io_full60")
    load1 = sample.get("load1")
    reasons: list[str] = []
    if io_full60 is not None and io_full60 >= io_thresh:
        reasons.append(f"io_psi60={io_full60}%")
    if mem_pct >= mem_thresh:
        reasons.append(f"mem={mem_used}/{mem_total}MB ({mem_pct}%)")
    if disk_pct >= disk_thresh:
        reasons.append(f"disk={disk_used}/{disk_total}GB ({disk_pct}%)")
    if load1 is not None and load1 >= cores * load_per_core:
        reasons.append(f"load1={load1}")

    if not reasons and not shared:
        return None

    status = f"STRAINED ({', '.join(reasons)})" if reasons else "SHARED"
    io_part = f" io60={io_full60}%" if io_full60 is not None else ""
    return (
        f"[{clean_label} {status}] load1={load1} "
        f"mem={mem_used}/{mem_total}MB ({mem_pct}%) "
        f"disk={disk_used}/{disk_total}GB ({disk_pct}%){io_part}"
    )
