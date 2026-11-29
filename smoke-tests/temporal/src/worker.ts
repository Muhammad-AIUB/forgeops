// The Worker polls a task queue, runs Workflow code in a sandbox and
// runs Activity code as normal Node.js functions.
import { fileURLToPath } from 'node:url';
import { NativeConnection, Worker } from '@temporalio/worker';
import * as activities from './activities.js';

const TEMPORAL_ADDRESS = 'localhost:7233';
const NAMESPACE = 'default';
const TASK_QUEUE = 'forgeops-temporal-smoke-test';

async function run(): Promise<void> {
  const connection = await NativeConnection.connect({ address: TEMPORAL_ADDRESS });

  try {
    const worker = await Worker.create({
      connection,
      namespace: NAMESPACE,
      taskQueue: TASK_QUEUE,
      // The Worker bundles the *compiled* Workflow file (dist/workflows.js).
      // Resolving it relative to this file works because both end up in dist/.
      workflowsPath: fileURLToPath(new URL('./workflows.js', import.meta.url)),
      activities,
    });

    console.log(
      `Worker ready: polling task queue "${TASK_QUEUE}" in namespace "${NAMESPACE}" at ${TEMPORAL_ADDRESS}. Press Ctrl+C to stop.`,
    );

    // Runs until the process receives Ctrl+C (SIGINT) or SIGTERM.
    await worker.run();
  } finally {
    await connection.close();
  }
}

run().catch((err: unknown) => {
  console.error('Worker failed:', err);
  process.exit(1);
});
