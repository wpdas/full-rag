# Runs a command in a real pseudo-terminal and plays a script of keypresses, for the tests of the
# `fullrag` command. The spec is JSON on stdin; the result is JSON on stdout.
#
# The command runs under a bash that prints its exit code and then `stty -a`, so the tests see the
# state the terminal was left in.
import codecs
import fcntl
import json
import os
import pty
import select
import signal
import struct
import subprocess
import sys
import termios
import time

spec = json.load(sys.stdin)
master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", spec.get("rows", 40), spec.get("cols", 80), 0, 0))


def take_terminal():
    os.setsid()
    os.close(os.open(os.ttyname(0), os.O_RDWR))


wrapper = 'trap : INT; "$@"; printf "\\nEXIT:%s\\n" "$?"; stty -a; printf "STTY-END\\n"'
child = subprocess.Popen(
    ["/bin/bash", "-c", wrapper, "wrapper", *spec["argv"]],
    stdin=slave,
    stdout=slave,
    stderr=slave,
    cwd=spec["cwd"],
    env=spec["env"],
    preexec_fn=take_terminal,
)

decoder = codecs.getincrementaldecoder("utf-8")("replace")
output = ""


def read_until(text, start, timeout=20.0):
    global output
    deadline = time.time() + timeout
    while time.time() < deadline:
        at = output.find(text, start)
        if at != -1:
            return at + len(text)
        ready, _, _ = select.select([master], [], [], 0.05)
        if ready:
            try:
                data = os.read(master, 4096)
            except OSError:
                break
            output += decoder.decode(data)
    return -1


position = 0
failed = None
for step in spec.get("steps", []):
    position = read_until(step["expect"], position)
    if position == -1:
        failed = step["expect"]
        break
    wait_file = step.get("wait_file")
    if wait_file:
        # The test sends this input when it is ready: wait for its file, then send.
        file_deadline = time.time() + 20.0
        while not os.path.exists(wait_file) and time.time() < file_deadline:
            time.sleep(0.05)
        if not os.path.exists(wait_file):
            failed = wait_file
            break
    # Give the program time to start listening after it printed the prompt.
    time.sleep(step.get("delay", 0.25))
    os.write(master, step["send"].encode())

if failed is None and read_until("STTY-END", 0) == -1:
    failed = "STTY-END"
if failed is not None:
    try:
        os.killpg(child.pid, signal.SIGKILL)
    except OSError:
        pass
child.wait(timeout=10)
json.dump({"output": output, "failed": failed}, sys.stdout)
