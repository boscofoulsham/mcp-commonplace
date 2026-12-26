// Minimal stand-in for the "cloudflare:workers" module so Worker code can be unit tested in plain Node.
export class WorkerEntrypoint {}
export class DurableObject {
  protected ctx: unknown;
  protected env: unknown;
  constructor(ctx: unknown, env: unknown) {
    this.ctx = ctx;
    this.env = env;
  }
}
export const env: Record<string, unknown> = {};
