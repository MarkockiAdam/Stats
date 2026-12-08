import type { AlertChannelConfig, AlertRuleConfig, RoomConfig } from "@stats/core";

/** Sends one message to one channel. Returns an error string, or null on success. */
export async function sendToChannel(channel: AlertChannelConfig, text: string): Promise<string | null> {
  try {
    let res: Response;
    if (channel.kind === "telegram") {
      const [token, chatId] = channel.target.split("|");
      if (!token || !chatId) return "Telegram target must be 'botToken|chatId'";
      res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: true }),
        signal: AbortSignal.timeout(8000),
      });
    } else if (channel.kind === "discord") {
      res = await fetch(channel.target, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ content: text.slice(0, 1900) }),
        signal: AbortSignal.timeout(8000),
      });
    } else if (channel.kind === "slack") {
      res = await fetch(channel.target, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text }),
        signal: AbortSignal.timeout(8000),
      });
    } else {
      res = await fetch(channel.target, {
        method: "POST",
        headers: { "content-type": "application/json", "user-agent": "Stats-Alerts/1" },
        body: JSON.stringify({ text, sent_at: new Date().toISOString() }),
        signal: AbortSignal.timeout(8000),
      });
    }
    if (!res.ok) return `${channel.kind} answered ${res.status}`;
    return null;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

/** Sends `text` through every channel of every enabled rule of `kind`. */
export async function dispatch(
  cfg: RoomConfig,
  kind: AlertRuleConfig["kind"],
  text: string,
  accept: (rule: AlertRuleConfig) => boolean = () => true,
): Promise<{ rule: string; channel: string; error: string | null }[]> {
  const out: { rule: string; channel: string; error: string | null }[] = [];
  for (const rule of cfg.rules) {
    if (rule.kind !== kind || !accept(rule)) continue;
    for (const id of rule.channel_ids) {
      const ch = cfg.channels.find((c) => c.id === id);
      if (!ch) continue;
      out.push({ rule: rule.id, channel: ch.id, error: await sendToChannel(ch, `${cfg.project.name}: ${text}`) });
    }
  }
  return out;
}

export function money(usd: number): string {
  return `$${usd.toFixed(2)}`;
}
