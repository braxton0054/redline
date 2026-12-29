#!/usr/bin/env python3
"""Minimal zero-dependency PTY runner with timeout, wide cols, and clean process-group shutdown.

Usage:
  pty_run.py --timeout 300 --cwd /workspace/app -- agy -p "hello" --output-format stream-json
"""

import argparse
import errno
import fcntl
import os
import pty
import select
import signal
import struct
import sys
import termios
import time


def set_winsize(fd: int, rows: int, cols: int) -> None:
    winsize = struct.pack("HHHH", rows, cols, 0, 0)
    fcntl.ioctl(fd, termios.TIOCSWINSZ, winsize)


def disable_echo(fd: int) -> None:
    attrs = termios.tcgetattr(fd)
    attrs[3] = attrs[3] & ~termios.ECHO
    termios.tcsetattr(fd, termios.TCSANOW, attrs)


def terminate_group(pid: int) -> None:
    try:
        os.killpg(pid, signal.SIGTERM)
    except OSError:
        return
    deadline = time.monotonic() + 2.5
    while time.monotonic() < deadline:
        try:
            waited_pid, _ = os.waitpid(pid, os.WNOHANG)
            if waited_pid == pid:
                return
        except ChildProcessError:
            return
        time.sleep(0.05)
    try:
        os.killpg(pid, signal.SIGKILL)
    except OSError:
        pass


def main() -> int:
    parser = argparse.ArgumentParser(add_help=False)
    parser.add_argument("--timeout", type=int, default=300)
    parser.add_argument("--cwd", type=str, default=None)
    parser.add_argument("--no-echo", action="store_true")
    parser.add_argument("cmd", nargs=argparse.REMAINDER)
    args = parser.parse_args()

    cmd = args.cmd
    if cmd and cmd[0] == "--":
        cmd = cmd[1:]
    if not cmd:
        sys.stderr.write("pty_run.py: missing command after --\n")
        return 2

    master_fd, slave_fd = pty.openpty()
    set_winsize(slave_fd, 50, 4096)
    if args.no_echo:
        try:
            disable_echo(slave_fd)
        except termios.error:
            pass

    pid = os.fork()
    if pid == 0:
        try:
            os.setsid()
            os.close(master_fd)
            fcntl.ioctl(slave_fd, termios.TIOCSCTTY, 0)
            os.dup2(slave_fd, 0)
            os.dup2(slave_fd, 1)
            os.dup2(slave_fd, 2)
            if slave_fd > 2:
                os.close(slave_fd)
            if args.cwd:
                os.chdir(args.cwd)
            os.execvp(cmd[0], cmd)
        except Exception as exc:
            sys.stderr.write(f"pty_run.py: failed to exec {cmd[0]}: {exc}\n")
            os._exit(127)

    os.close(slave_fd)
    stop_requested = False

    def handle_signal(_signum: int, _frame: object) -> None:
        nonlocal stop_requested
        stop_requested = True

    signal.signal(signal.SIGTERM, handle_signal)
    signal.signal(signal.SIGINT, handle_signal)

    stdin_fd = sys.stdin.fileno()
    stdout_fd = sys.stdout.fileno()
    stdin_open = True
    deadline = time.monotonic() + max(5, args.timeout)
    timed_out = False

    try:
        while True:
            if stop_requested:
                terminate_group(pid)
                return 130
            if time.monotonic() >= deadline:
                timed_out = True
                terminate_group(pid)
                break

            watch_fds = [master_fd]
            if stdin_open:
                watch_fds.append(stdin_fd)

            try:
                readable, _, _ = select.select(watch_fds, [], [], 0.1)
            except (InterruptedError, select.error):
                continue

            if stdin_fd in readable:
                try:
                    data = os.read(stdin_fd, 4096)
                except OSError:
                    data = b""
                if not data:
                    stdin_open = False
                else:
                    try:
                        os.write(master_fd, data)
                    except OSError:
                        stdin_open = False

            if master_fd in readable:
                try:
                    output = os.read(master_fd, 8192)
                except OSError as exc:
                    if exc.errno == errno.EIO:
                        break
                    raise
                if not output:
                    break
                os.write(stdout_fd, output)

            try:
                waited_pid, status = os.waitpid(pid, os.WNOHANG)
                if waited_pid == pid:
                    # Drain any remaining bytes buffered in master_fd.
                    while True:
                        r_drain, _, _ = select.select([master_fd], [], [], 0.05)
                        if master_fd not in r_drain:
                            break
                        try:
                            tail = os.read(master_fd, 8192)
                        except OSError:
                            break
                        if not tail:
                            break
                        os.write(stdout_fd, tail)
                    return os.waitstatus_to_exitcode(status)
            except ChildProcessError:
                break
    finally:
        try:
            os.close(master_fd)
        except OSError:
            pass

    if timed_out:
        sys.stderr.write(f"\npty_run.py: command timed out after {args.timeout}s\n")
        return 124

    try:
        _, status = os.waitpid(pid, 0)
        return os.waitstatus_to_exitcode(status)
    except ChildProcessError:
        return 0


if __name__ == "__main__":
    raise SystemExit(main())
