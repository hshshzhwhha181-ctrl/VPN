'use strict';

const { execFile } = require('node:child_process');

/**
 * Run a program with an argument array (never through a shell) and resolve
 * { code, stdout, stderr }. `code` is the exit status, or -1 when the program
 * could not be started or was killed (timeout).
 */
function run(file, args, { input, timeoutMs = 30000 } = {}) {
  return new Promise((resolve) => {
    const child = execFile(
      file,
      args,
      { timeout: timeoutMs, maxBuffer: 1024 * 1024, windowsHide: true, encoding: 'utf8' },
      (error, stdout, stderr) => {
        const code = error ? (typeof error.code === 'number' ? error.code : -1) : 0;
        resolve({ code, stdout, stderr });
      },
    );
    // A program that exits without reading its input must not crash us with EPIPE.
    child.stdin?.on('error', () => {});
    child.stdin?.end(input ?? '');
  });
}

module.exports = { run };
