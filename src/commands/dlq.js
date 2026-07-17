'use strict';

const { listDlq, retryDlqJob, JobNotFoundError } = require('../lib/jobs');

function registerDlq(program) {
  const dlq = program.command('dlq').description('View or retry Dead Letter Queue jobs');

  dlq
    .command('list')
    .description('List all jobs currently in the DLQ')
    .action(() => {
      const jobs = listDlq();
      if (jobs.length === 0) {
        console.log('DLQ is empty.');
        return;
      }
      for (const j of jobs) {
        console.log(`${j.id}  attempts=${j.attempts}/${j.max_retries}  command="${j.command}"`);
        console.log(`  last_error: ${j.last_error || '(none)'}`);
        console.log(`  updated_at: ${j.updated_at}`);
        console.log('');
      }
    });

  dlq
    .command('retry <jobId>')
    .description('Re-enqueue a DLQ job as pending, resetting its attempt count')
    .action((jobId) => {
      try {
        const job = retryDlqJob(jobId);
        console.log(`Job ${job.id} re-enqueued and is now pending.`);
      } catch (e) {
        if (e instanceof JobNotFoundError) {
          console.error(`Error: no job found with id "${jobId}"`);
        } else {
          console.error(`Error: ${e.message}`);
        }
        process.exitCode = 1;
      }
    });
}

module.exports = registerDlq;
