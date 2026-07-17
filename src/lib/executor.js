'use strict';

const { spawn } = require('child_process');

/**
 * Executes a job's command in a shell and resolves with the outcome.
 * Never rejects -- failures (bad exit code, spawn error, command not found)
 * are all reported back as a structured result so the caller can decide
 * whether to retry.
 */
function runCommand(command, { timeoutMs } = {}) {
  return new Promise((resolve) => {
    const isWin = process.platform === 'win32';
    const shell = isWin ? 'cmd.exe' : '/bin/sh';
    const shellArgs = isWin ? ['/d', '/s', '/c', command] : ['-c', command];

    let output = '';
    let settled = false;
    let timer = null;

    const child = spawn(shell, shellArgs, { stdio: ['ignore', 'pipe', 'pipe'] });

    child.stdout.on('data', (d) => (output += d.toString()));
    child.stderr.on('data', (d) => (output += d.toString()));

    child.on('error', (err) => {
      // e.g. command/shell not found on this system
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({ success: false, exitCode: null, output, error: err.message });
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({
        success: code === 0,
        exitCode: code,
        output,
        error: code === 0 ? null : `Command exited with code ${code}`,
      });
    });

    if (timeoutMs) {
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        child.kill('SIGKILL');
        resolve({
          success: false,
          exitCode: null,
          output,
          error: `Command timed out after ${timeoutMs}ms`,
        });
      }, timeoutMs);
    }
  });
}

module.exports = { runCommand };
