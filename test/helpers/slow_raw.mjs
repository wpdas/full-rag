// Loaded with `--import` before the program: it makes raw mode take one second to start, which
// stands for a loaded machine. A Ctrl+C that arrives in that second is a SIGINT of the terminal.
import tty from "node:tty";

const setRawMode = tty.ReadStream.prototype.setRawMode;
tty.ReadStream.prototype.setRawMode = function (mode) {
	if (mode) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
	return setRawMode.call(this, mode);
};
