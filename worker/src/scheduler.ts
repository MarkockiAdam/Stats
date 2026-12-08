import { DurableObject } from "cloudflare:workers";
import type { Env } from "./env.js";
import { roomFor } from "./env.js";

/**
 * Remembers which projects have uptime monitors, so the every-minute cron can tick
 * just those rooms without waking the database.
 */
export class Scheduler extends DurableObject<Env> {
  async setMonitored(projectId: string, monitored: boolean): Promise<void> {
    const set = new Set((await this.ctx.storage.get<string[]>("monitored")) ?? []);
    if (monitored) set.add(projectId);
    else set.delete(projectId);
    await this.ctx.storage.put("monitored", [...set]);
  }

  async monitored(): Promise<string[]> {
    return (await this.ctx.storage.get<string[]>("monitored")) ?? [];
  }

  async tick(): Promise<{ projects: number; checked: number }> {
    const ids = await this.monitored();
    let checked = 0;
    // Free plan allows 50 subrequests per invocation: tick at most 40 projects a minute.
    for (const id of ids.slice(0, 40)) {
      try {
        const r = await roomFor(this.env, id).tick();
        checked += r.checked;
      } catch (e) {
        console.error("tick failed for", id, e);
      }
    }
    return { projects: ids.length, checked };
  }
}
