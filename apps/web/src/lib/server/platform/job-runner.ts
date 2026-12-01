import { DurableObject } from "cloudflare:workers";
import { type AlarmRunner, createAlarmRunner } from "@/lib/server/jobs/alarm-runner";
import type { Enqueued } from "@/lib/server/jobs/queue";

// The job runner as a SQLite-backed Durable Object: storage, the alarm and the RPC surface are the
// platform's, everything else is `createAlarmRunner`.
// Why a DO: a free-plan queue consumer gets 10ms CPU per call, and a `sync-account` takes ~50ms.
// One instance for all users; sharding per user would only change `idFromName`.
export class JobRunner extends DurableObject<Cloudflare.Env> {
  private readonly runner: AlarmRunner;

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    this.runner = createAlarmRunner(ctx.storage.sql, {
      get: () => ctx.storage.getAlarm(),
      set: (at) => ctx.storage.setAlarm(at),
    });
  }

  enqueue(jobs: readonly Enqueued[]): Promise<void> {
    return this.runner.enqueue(jobs);
  }

  poke(): Promise<void> {
    return this.runner.poke();
  }

  alarm(): Promise<void> {
    return this.runner.alarm();
  }
}
