// Minimal stand-in for the "cloudflare:workers" module so Worker code can be unit tested in plain Node.
export class WorkerEntrypoint {}
export class DurableObject {}
export const env: Record<string, unknown> = {};
