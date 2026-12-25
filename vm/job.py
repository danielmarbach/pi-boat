"""Job supervisor for pi-boat: every command runs as its own job that outlives the connection to it.

start ID [--boot B] [--timeout S] --cap BYTES --cwd DIR --offset N [--ack IDS] -- ARGV...
follow ID [--boot B] --offset N
kill ID [--boot B] --offset N
running
leftovers [--ack IDS]
gc --max-age SECONDS [--ack IDS]

start, follow and kill write the raw log from the offset to stdout and JSON control lines to stderr.
"""

import argparse
import ctypes
import json
import os
import re
import select
import shutil
import signal
import subprocess
import sys
import time

ROOT = os.path.join(os.path.expanduser("~"), ".pi-boat", "jobs")
JOB_ID = re.compile(r"[0-9a-f]{8,64}")
PR_SET_CHILD_SUBREAPER = 36
STARTING_LIMIT = 30.0
# After the command exits, output is collected until it is quiet this long, but never longer than DRAIN_LIMIT.
DRAIN_IDLE = 0.1
DRAIN_LIMIT = 2.0
COMMAND_LIMIT = 500
LISTED_LIMIT = 200


def job_dir(job_id):
    if not JOB_ID.fullmatch(job_id):
        raise SystemExit("invalid job id: %r" % job_id)
    return os.path.join(ROOT, job_id)


def boot_id():
    with open("/proc/sys/kernel/random/boot_id") as file:
        return file.read().strip()


def process_stat(pid):
    """(state, parent pid, start time), or None when there is no such process."""
    try:
        with open("/proc/%d/stat" % pid, "rb") as file:
            stat = file.read()
    except OSError:
        return None
    fields = stat[stat.rindex(b")") + 2 :].split()
    return fields[0], int(fields[1]), int(fields[19])


def alive(pid, start_time):
    stat = process_stat(pid)
    return stat is not None and stat[2] == start_time and stat[0] not in (b"Z", b"X")


def write_state(directory, state):
    temporary = os.path.join(directory, "state.tmp.%d" % os.getpid())
    with os.fdopen(os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as file:
        json.dump(state, file)
        file.flush()
        os.fsync(file.fileno())
    os.replace(temporary, os.path.join(directory, "state.json"))


def read_state(directory):
    try:
        with open(os.path.join(directory, "state.json")) as file:
            return json.load(file)
    except (FileNotFoundError, ValueError):
        return None


def claim(directory):
    os.makedirs(ROOT, mode=0o700, exist_ok=True)
    try:
        os.mkdir(directory, 0o700)
    except FileExistsError:
        return False
    return True


def touch(path):
    os.close(os.open(path, os.O_WRONLY | os.O_CREAT, 0o600))


def descendants(root):
    children = {}
    for name in os.listdir("/proc"):
        if name.isdigit():
            stat = process_stat(int(name))
            if stat is not None:
                children.setdefault(stat[1], []).append((int(name), stat[0]))
    found, pending = [], [root]
    while pending:
        for pid, state in children.get(pending.pop(), []):
            pending.append(pid)
            if state not in (b"Z", b"X"):
                found.append(pid)
    return found


def reap(exits):
    while True:
        try:
            pid, status = os.waitpid(-1, os.WNOHANG)
        except ChildProcessError:
            return
        if pid == 0:
            return
        exits[pid] = os.waitstatus_to_exitcode(status)


def kill_descendants(exits):
    """Kill everything this subreaper started, including setsid and sudo processes. False if something survives."""
    for _ in range(250):
        reap(exits)
        pids = descendants(os.getpid())
        if not pids:
            return True
        forbidden = []
        for pid in pids:
            try:
                os.kill(pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            except PermissionError:
                forbidden.append(str(pid))
        if forbidden:
            try:
                subprocess.run(
                    ["sudo", "-n", "kill", "-KILL", *forbidden],
                    stdin=subprocess.DEVNULL,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    timeout=5,
                )
            except (OSError, subprocess.TimeoutExpired):
                pass
        time.sleep(0.02)
    return False


class Log:
    def __init__(self, path, cap):
        self.fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
        self.cap = cap
        self.output = 0
        self.truncated = False

    def append(self, data):
        if self.truncated:
            return
        room = self.cap - self.output
        if len(data) <= room:
            self.output += len(data)
            self._write(data)
        else:
            self.output = self.cap
            self._write(data[:room])
            self.truncate("log truncated at %d bytes" % self.cap)

    def truncate(self, reason):
        self.truncated = True
        self._write(("\n[pi-boat: %s; further output discarded]\n" % reason).encode())

    def _write(self, data):
        view = memoryview(data)
        try:
            while view:
                view = view[os.write(self.fd, view) :]
        except OSError:
            # A full disk must not stop the command from being drained and recorded.
            self.truncated = True

    def close(self):
        """The final length of the log."""
        try:
            os.fsync(self.fd)
        except OSError:
            pass
        length = os.fstat(self.fd).st_size
        os.close(self.fd)
        return length


def supervise(directory, options, argv):
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) != 0:
        raise OSError(ctypes.get_errno(), "cannot become a child subreaper")
    if not claim(directory):
        return
    boot = boot_id()
    text = argv[2] if len(argv) == 3 and argv[:2] == ["bash", "-c"] else " ".join(argv)
    owner = {"boot": boot, "pid": os.getpid(), "startTime": process_stat(os.getpid())[2], "command": text[:COMMAND_LIMIT]}
    write_state(directory, {"state": "starting", **owner})
    log = Log(os.path.join(directory, "log"), options.cap)
    cancel = os.path.join(directory, "cancel")
    exits = {}

    def finish(reason, exit_code, survivors=False):
        length = log.close()
        write_state(
            directory,
            {
                "state": "done",
                **owner,
                "reason": reason,
                "exitCode": exit_code,
                "length": length,
                "truncated": log.truncated,
                "survivors": survivors,
                "finished": time.time(),
            },
        )

    if os.path.exists(cancel):
        finish("killed", None)
        return
    deadline = None if options.timeout is None else time.monotonic() + options.timeout
    try:
        child = subprocess.Popen(
            argv,
            cwd=options.cwd,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            start_new_session=True,
        )
    except OSError as error:
        log.append(("pi-boat: cannot start the command: %s\n" % error).encode())
        finish("exit", 127)
        return
    try:
        write_state(directory, {"state": "running", **owner, "childPid": child.pid})
        output = child.stdout.fileno()
        is_open = True
        exited_at = None
        last_output = time.monotonic()
        while True:
            readable = select.select([output] if is_open else [], [], [], 0.02)[0]
            now = time.monotonic()
            if readable:
                data = os.read(output, 65536)
                if data:
                    log.append(data)
                    last_output = now
                else:
                    is_open = False
            if os.path.exists(cancel):
                reason = "killed"
                break
            if deadline is not None and now >= deadline:
                reason = "timeout"
                break
            reap(exits)
            if child.pid in exits:
                if exited_at is None:
                    exited_at = now
                quiet = not readable and now - max(last_output, exited_at) >= DRAIN_IDLE
                if not is_open or quiet or now - exited_at >= DRAIN_LIMIT:
                    reason = "exit"
                    break
        survivors = False
        if reason != "exit":
            survivors = not kill_descendants(exits)
            # What the killed processes had already written is still in the pipe.
            while is_open and select.select([output], [], [], DRAIN_IDLE)[0]:
                data = os.read(output, 65536)
                is_open = bool(data)
                log.append(data)
        child.returncode = exits.get(child.pid, -signal.SIGKILL)
        exit_code = child.returncode if child.returncode >= 0 else 128 - child.returncode
        finish(reason, exit_code if reason == "exit" else None, survivors)
    except BaseException as error:
        kill_descendants(exits)
        log.append(("\npi-boat: the job supervisor failed: %r\n" % error).encode())
        finish("exit", 125)
        raise


def launch(directory, options, argv):
    """Detach a supervisor before anything else, so a lost connection can't leave a claimed job without one."""
    middle = os.fork()
    if middle:
        os.waitpid(middle, 0)
        return
    try:
        os.setsid()
        if os.fork():
            os._exit(0)
        null = os.open(os.devnull, os.O_RDWR)
        for stream in (0, 1, 2):
            os.dup2(null, stream)
        signal.signal(signal.SIGHUP, signal.SIG_IGN)
        supervise(directory, options, argv)
    finally:
        os._exit(0)


def control(kind, **fields):
    sys.stderr.write(json.dumps({"boat": kind, **fields}) + "\n")
    sys.stderr.flush()


def follow(directory, offset, expected_boot):
    """Stream the log from the offset until the job has a final record and everything up to its length is sent."""
    log_path = os.path.join(directory, "log")
    boot = boot_id()
    since = time.monotonic()
    announced = False
    pause = 0.005
    while True:
        state = read_state(directory)
        done = state is not None and state["state"] == "done"
        if not done:
            if (expected_boot and expected_boot != boot) or (state and state["boot"] != boot):
                control("lost", why="the VM was restarted")
                return
            if not os.path.isdir(directory):
                if time.monotonic() - since > STARTING_LIMIT:
                    control("lost", why="the job was never started")
                    return
        if state and not announced:
            control("started", boot=state["boot"], log=log_path)
            announced = True
        sent = False
        try:
            with open(log_path, "rb") as log:
                log.seek(offset)
                while True:
                    data = log.read(65536)
                    if not data:
                        break
                    sys.stdout.buffer.write(data)
                    sys.stdout.buffer.flush()
                    offset += len(data)
                    sent = True
        except FileNotFoundError:
            pass
        if done and offset >= state["length"]:
            control(
                "end",
                reason=state["reason"],
                exitCode=state["exitCode"],
                length=state["length"],
                truncated=state["truncated"],
                survivors=state["survivors"],
            )
            return
        if not done:
            if state is None:
                dead = os.path.isdir(directory) and time.monotonic() - since > STARTING_LIMIT
            else:
                dead = not alive(state["pid"], state["startTime"])
            # The supervisor may have finished between reading its record and looking for it.
            if dead and (read_state(directory) or {}).get("state") != "done":
                control("lost", why="the job's supervisor died without a result")
                return
        pause = 0.005 if sent else min(pause * 2, 0.1)
        time.sleep(pause)


def request_kill(directory, expected_boot):
    boot = boot_id()
    if claim(directory):
        # Tombstone: a start that is still on its way must not run.
        touch(os.path.join(directory, "cancel"))
        write_state(
            directory,
            {
                "state": "done",
                "boot": expected_boot or boot,
                "reason": "killed",
                "exitCode": None,
                "length": 0,
                "truncated": False,
                "survivors": False,
                "finished": time.time(),
            },
        )
    else:
        touch(os.path.join(directory, "cancel"))


def acknowledge(ids):
    for job_id in ids:
        try:
            touch(os.path.join(job_dir(job_id), "read"))
        except FileNotFoundError:
            pass


def job_names():
    try:
        return os.listdir(ROOT)
    except FileNotFoundError:
        return []


def running():
    """Print the commands of the jobs that have not ended."""
    commands = []
    for name in job_names():
        state = read_state(os.path.join(ROOT, name))
        if state is None or state["state"] == "done":
            continue
        if state["boot"] != boot_id() or not alive(state["pid"], state["startTime"]):
            continue
        command = ""
        try:
            with open("/proc/%d/cmdline" % state["childPid"], "rb") as file:
                command = file.read().replace(b"\0", b" ").decode("utf-8", "replace").strip()
        except (OSError, KeyError):
            pass
        commands.append(command or name)
    print(json.dumps(commands))


def leftover(directory, boot):
    """What is left to say about a job: it runs, or its end or loss was not read. Else None."""
    state = read_state(directory)
    if state is None:
        return None
    lost = None
    if state["state"] != "done":
        if state["boot"] != boot:
            lost = "restart"
        elif alive(state["pid"], state["startTime"]):
            return {"state": "running", "command": state.get("command", "")}
        else:
            # The supervisor may have finished between reading its record and looking for it.
            state = read_state(directory) or state
            lost = None if state["state"] == "done" else "supervisor"
    if os.path.exists(os.path.join(directory, "read")):
        return None
    how = {"state": "lost", "why": lost} if lost else {"state": "ended", "reason": state["reason"], "exitCode": state["exitCode"]}
    return {**how, "command": state.get("command", "")}


def leftovers():
    """Print, as JSON, the jobs that run, or ended or were lost without their end having been read; newest first."""
    boot = boot_id()
    found = []
    for name in job_names():
        directory = os.path.join(ROOT, name)
        try:
            job = leftover(directory, boot) if JOB_ID.fullmatch(name) else None
            if job:
                changed = os.stat(os.path.join(directory, "state.json")).st_mtime
                found.append((changed, {"id": name, "log": os.path.join(directory, "log"), **job}))
        except (OSError, KeyError, TypeError):
            pass
    found.sort(key=lambda entry: entry[0], reverse=True)
    print(json.dumps([job for _, job in found[:LISTED_LIMIT]]))


def collect_garbage(max_age):
    """Remove jobs that were marked as read more than max_age seconds ago and no longer run."""
    now = time.time()
    for name in job_names():
        directory = os.path.join(ROOT, name)
        state = read_state(directory)
        if state is None:
            continue
        try:
            marked = os.stat(os.path.join(directory, "read")).st_mtime
        except FileNotFoundError:
            continue
        if state["state"] != "done" and state["boot"] == boot_id() and alive(state["pid"], state["startTime"]):
            continue
        if now - marked >= max_age:
            shutil.rmtree(directory, ignore_errors=True)


def main():
    arguments = sys.argv[1:]
    command = []
    if "--" in arguments:
        split = arguments.index("--")
        arguments, command = arguments[:split], arguments[split + 1 :]
    parser = argparse.ArgumentParser(prog="job.py", allow_abbrev=False)
    parser.add_argument("action", choices=["start", "follow", "kill", "running", "leftovers", "gc"])
    parser.add_argument("id", nargs="?")
    parser.add_argument("--boot")
    parser.add_argument("--timeout", type=float)
    parser.add_argument("--cap", type=int)
    parser.add_argument("--cwd")
    parser.add_argument("--offset", type=int, default=0)
    parser.add_argument("--ack", default="")
    parser.add_argument("--max-age", type=float, default=86400)
    options = parser.parse_args(arguments)
    acknowledge([job_id for job_id in options.ack.split(",") if job_id])

    if options.action == "gc":
        collect_garbage(options.max_age)
        return
    if options.action == "running":
        running()
        return
    if options.action == "leftovers":
        leftovers()
        return
    if options.id is None:
        parser.error("a job id is required")
    directory = job_dir(options.id)
    if options.action == "start":
        if options.cap is None or options.cwd is None or not command:
            parser.error("start needs --cap, --cwd and a command after --")
        if not os.path.isdir(directory):
            if options.boot and options.boot != boot_id():
                control("lost", why="the VM was restarted")
                return
            launch(directory, options, command)
    elif options.action == "kill":
        request_kill(directory, options.boot)
    elif not os.path.isdir(directory):
        control("lost", why="the VM has no record of the job")
        return
    follow(directory, options.offset, options.boot)


if __name__ == "__main__":
    main()
