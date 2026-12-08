import type { NormalizedPayment, SubscriptionState } from "@stats/core";

export interface CustomerBinding {
  customerId: string;
  visitorId?: string | null;
  userId?: string | null;
  emailHash?: string | null;
}

/** What a connector makes of one webhook. Nothing here touches the database. */
export interface WebhookResult {
  eventId: string | null;
  eventType: string;
  payments: NormalizedPayment[];
  /** Amounts in `currency`, monthly-normalized in `mrr_usd` *before* conversion; the caller converts to USD. */
  subscriptions: (SubscriptionState & { mrr_local: number })[];
  bindings: CustomerBinding[];
  test?: boolean;
  ignored?: string;
}

export const empty = (eventId: string | null, eventType: string, ignored?: string): WebhookResult => ({
  eventId,
  eventType,
  payments: [],
  subscriptions: [],
  bindings: [],
  ignored,
});

export class WebhookAuthError extends Error {}
