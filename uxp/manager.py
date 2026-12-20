"""Generic Windows supervisor for ComfyUI. Reads python/cwd/port from launch-config.json."""
import ctypes
import json
import logging
import msvcrt
import os
from pathlib import Path
import subprocess
import sys
import time
import urllib.request

try:
    import psutil
except ImportError:
    psutil = None

HOME = Path(os.environ.get('LOCALAPPDATA', os.path.expanduser('~'))) / 'PSComfyStudio'
FREE_AFTER = 120
STOP_AFTER = 600
START_TIMEOUT = 180
HTTP = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def session(pid):
    value = ctypes.c_ulong()
    if ctypes.windll.kernel32.ProcessIdToSessionId(pid, ctypes.byref(value)):
        return value.value
    return None


def photoshop_alive():
    if psutil is None:
        return True
    current = session(os.getpid())
    for proc in psutil.process_iter(['name']):
        if (proc.info.get('name') or '').lower() == 'photoshop.exe' and session(proc.pid) == current:
            return True
    return False


def listener(port):
    if psutil is not None:
        for c in psutil.net_connections('tcp'):
            if c.status == 'LISTEN' and c.laddr.port == port and c.laddr.ip in ('0.0.0.0', '127.0.0.1', '::'):
                return c.pid or -1
        return None
    try:
        request(port, 'system_stats')
        return -1
    except OSError:
        return None


def request(port, route, data=None):
    body = None if data is None else json.dumps(data).encode()
    req = urllib.request.Request(
        f'http://127.0.0.1:{port}/{route}',
        data=body,
        headers={'Content-Type': 'application/json'}
    )
    with HTTP.open(req, timeout=2) as response:
        raw = response.read()
        return json.loads(raw) if raw else None


def jobs(port):
    queue = request(port, 'queue')
    return queue['queue_running'] + queue['queue_pending']


def local_job(row):
    return (
        len(row) > 3
        and isinstance(row[3], dict)
        and str(row[3].get('client_id', '')).startswith('pscomfy-')
    )


def decision(rows, ps_open, idle, released):
    if not ps_open:
        return 'drain' if any(not local_job(x) for x in rows) else 'exit'
    if rows:
        return 'busy'
    if idle >= STOP_AFTER:
        return 'stop'
    if idle >= FREE_AFTER and not released:
        return 'free'
    return 'wait'


def supervise(child, port):
    start = last = time.monotonic()
    ready = released = draining = False
    next_check = 0
    while child.poll() is None:
        now = time.monotonic()
        ps_open = photoshop_alive()
        if ps_open and now < next_check:
            time.sleep(0.5)
            continue
        next_check = now + (3 if ready else 1)
        try:
            pid = listener(port)
            if pid is not None and pid != -1 and pid != child.pid:
                logging.warning('port occupied by another process, abandoning startup')
                if not ready and child.poll() is None:
                    child.terminate()
                return
            if pid is None:
                if not ready and (not ps_open or now - start >= START_TIMEOUT):
                    logging.info('stopping child during startup')
                    if child.poll() is None:
                        child.terminate()
                    return
                time.sleep(0.5)
                continue
            rows = jobs(port)
            if not ready:
                logging.info('ready pid=%d', child.pid)
                ready = True
                last = now
            action = decision(rows, ps_open, now - last, released)
            if action in ('busy', 'drain'):
                last = now
                released = False
                if action == 'drain' and not draining:
                    logging.info('Photoshop exited, waiting for other workflows')
                draining = action == 'drain'
            elif action in ('free', 'stop', 'exit'):
                if child.poll() is not None:
                    return
                cur_pid = listener(port)
                if cur_pid is None or (cur_pid != -1 and cur_pid != child.pid):
                    return
                if decision(jobs(port), photoshop_alive(), now - last, released) != action:
                    last = now
                    continue
                if action == 'free':
                    request(port, 'free', {'unload_models': True, 'free_memory': True})
                    logging.info('idle: unload requested pid=%d', child.pid)
                    released = True
                else:
                    logging.info('stopping owned pid=%d reason=%s', child.pid, action)
                    if child.poll() is None:
                        child.terminate()
                        child.wait(timeout=15)
                    return
        except (OSError, ValueError, KeyError, TypeError, subprocess.TimeoutExpired) as exc:
            logging.warning('monitor retry: %s', type(exc).__name__)
            last = now
        time.sleep(0.5 if not draining else 1)


def main():
    if len(sys.argv) < 2:
        return
    cfg_path = Path(sys.argv[1])
    if not cfg_path.exists():
        return
    cfg = json.loads(cfg_path.read_text(encoding='utf-8'))
    cwd = Path(cfg['cwd'])
    port = int(cfg.get('port', 8188))
    python_exe = cfg.get('python') or sys.executable

    HOME.mkdir(exist_ok=True, parents=True)
    logging.basicConfig(
        filename=HOME / 'manager.log',
        level=logging.INFO,
        format='%(asctime)s %(message)s'
    )
    with (HOME / 'service.lock').open('a+b') as lock:
        lock.seek(0)
        try:
            msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
        except OSError:
            return
        if listener(port) is not None or not photoshop_alive():
            return
        with (HOME / 'server.log').open('wb') as log:
            flags = getattr(subprocess, 'CREATE_NO_WINDOW', 0)
            child = subprocess.Popen(
                [python_exe, 'main.py', '--listen', '127.0.0.1', '--port', str(port), '--disable-auto-launch'],
                cwd=cwd,
                stdin=subprocess.DEVNULL,
                stdout=log,
                stderr=log,
                creationflags=flags
            )
            logging.info('started pid=%d port=%d cwd=%s', child.pid, port, cwd)
            supervise(child, port)
            logging.info('monitor finished pid=%d', child.pid)


if __name__ == '__main__':
    main()
