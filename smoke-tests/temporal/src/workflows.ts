// Workflow code runs in Temporal's deterministic sandbox.
// It must not do I/O directly; it asks Activities to do that work.
import { proxyActivities } from '@temporalio/workflow';
// Type-only import: erased at compile time, so no Activity code is loaded here.
import type { greet } from './activities.js';

// The Activities this Workflow is allowed to call, and their signatures.
type GreetingActivities = {
  greet: typeof greet;
};

const activities = proxyActivities<GreetingActivities>({
  // Maximum time a single Activity attempt may run before Temporal retries it.
  startToCloseTimeout: '30 seconds',
});

export async function greetingWorkflow(name: string): Promise<string> {
  return await activities.greet(name);
}
