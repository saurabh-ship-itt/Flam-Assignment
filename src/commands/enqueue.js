'use strict';

const { enqueueJob, JobExistsError } = require('../lib/jobs');

function registerEnqueue(program) {
  program
    .command('enqueue <jobJson>')
    .description('Add a new job to the queue. Argument is a JSON string, e.g. \'{"id":"job1","command":"sleep 2"}\'')
    .option('--max-retries <n>', 'override max retries for this job', parseInt)
    .option('--delay <seconds>', 'delay before the job becomes eligible to run', parseFloat)
    .option('--run-at <isoTimestamp>', 'earliest ISO timestamp the job may run at')
    .action((jobJson, opts) => {
      let parsed;
      try {
        parsed = JSON.parse(jobJson);
      } catch (e) {
        console.error(`Error: invalid JSON for job: ${e.message}`);
        process.exitCode = 1;
        return;
      }

      if (opts.maxRetries !== undefined) parsed.max_retries = opts.maxRetries;
      if (opts.runAt) parsed.run_at = new Date(opts.runAt).toISOString();
      else if (opts.delay !== undefined) parsed.run_at = new Date(Date.now() + opts.delay * 1000).toISOString();

      try {
        const job = enqueueJob(parsed);
        console.log(`Job enqueued: ${job.id}`);
        console.log(`  command:     ${job.command}`);
        console.log(`  state:       ${job.state}`);
        console.log(`  max_retries: ${job.max_retries}`);
      } catch (e) {
        if (e instanceof JobExistsError) {
          console.error(`Error: ${e.message}`);
        } else {
          console.error(`Error: ${e.message}`);
        }
        process.exitCode = 1;
      }
    });
}

module.exports = registerEnqueue;
