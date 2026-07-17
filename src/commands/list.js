'use strict';

const { listJobs, VALID_STATES } = require('../lib/jobs');

function registerList(program) {
  program
    .command('list')
    .description('List jobs, optionally filtered by state')
    .option('--state <state>', `filter by state (${VALID_STATES.join(', ')})`)
    .action((opts) => {
      if (opts.state && !VALID_STATES.includes(opts.state)) {
        console.error(`Error: invalid state "${opts.state}". Valid states: ${VALID_STATES.join(', ')}`);
        process.exitCode = 1;
        return;
      }

      const jobs = listJobs({ state: opts.state });
      if (jobs.length === 0) {
        console.log('No jobs found.');
        return;
      }

      console.log(
        pad('ID', 20) + pad('STATE', 12) + pad('ATTEMPTS', 10) + pad('COMMAND', 30) + 'UPDATED_AT'
      );
      for (const j of jobs) {
        console.log(
          pad(j.id, 20) +
            pad(j.state, 12) +
            pad(`${j.attempts}/${j.max_retries}`, 10) +
            pad(truncateStr(j.command, 28), 30) +
            j.updated_at
        );
      }
    });
}

function pad(s, len) {
  s = String(s);
  return s.length >= len ? s.slice(0, len - 1) + ' ' : s.padEnd(len);
}

function truncateStr(s, len) {
  return s.length > len ? s.slice(0, len - 1) + '…' : s;
}

module.exports = registerList;
