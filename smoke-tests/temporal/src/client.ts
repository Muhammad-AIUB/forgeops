// The Client asks the Temporal Server to start a Workflow and waits for its result.
// It does not run Workflow code itself; a Worker does that.
import { randomUUID } from 'node:crypto';
import { Client, Connection } from '@temporalio/client';
// Type-only import: gives a typed start() without loading Workflow code here.
import type { greetingWorkflow } from './workflows.js';

const TEMPORAL_ADDRESS = 'localhost:7233';
const NAMESPACE = 'default';
const TASK_QUEUE = 'forgeops-temporal-smoke-test';

async function run(): Promise<void> {
  const connection = await Connection.connect({ address: TEMPORAL_ADDRESS });

  try {
    const client = new Client({ connection, namespace: NAMESPACE });

    const workflowId = `greeting-${randomUUID()}`;
    const handle = await client.workflow.start<typeof greetingWorkflow>('greetingWorkflow', {
      taskQueue: TASK_QUEUE,
      workflowId,
      args: ['ForgeOps'],
    });

    console.log(`Started workflow. Workflow ID: ${handle.workflowId}`);

    const result = await handle.result();
    console.log(`Workflow result: ${result}`);
  } finally {
    await connection.close();
  }
}

run().catch((err: unknown) => {
  console.error('Client failed:', err);
  process.exit(1);
});
