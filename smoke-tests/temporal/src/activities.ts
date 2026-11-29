// Activities run inside the Worker process as normal Node.js code.
// This is where real side effects (network, files, databases) would go.
// For the smoke test, the output depends only on the input name.
export async function greet(name: string): Promise<string> {
  return `Hello, ${name}! Temporal Activity executed successfully.`;
}
