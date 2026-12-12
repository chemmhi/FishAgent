export type AutoReplyAdmissionCode = 'AUTO_REPLY_DISABLED' | 'AUTO_REPLY_BEFORE_ENABLE' | 'PRODUCT_AUTO_REPLY_DISABLED';

export interface AutoReplyAdmissionInput {
  enabled: boolean;
  /** Server time recorded when the account switch last transitioned to enabled. */
  enabledAt?: string;
  messageAt: string;
  /** False only when the linked product exists and its switch is off. Missing products stay eligible. */
  productAutoReplyEnabled?: boolean;
}

export function autoReplyAdmissionCode(input: AutoReplyAdmissionInput): AutoReplyAdmissionCode | undefined {
  if (!input.enabled) return 'AUTO_REPLY_DISABLED';
  if (input.productAutoReplyEnabled === false) return 'PRODUCT_AUTO_REPLY_DISABLED';
  if (!input.enabledAt) return undefined;
  const messageTime = Date.parse(input.messageAt);
  const enabledTime = Date.parse(input.enabledAt);
  if (!Number.isFinite(messageTime) || !Number.isFinite(enabledTime) || messageTime < enabledTime) return 'AUTO_REPLY_BEFORE_ENABLE';
  return undefined;
}

export function resolveAutoReplyEnabledAt(current: { enabled: boolean; enabledAt?: string }, nextEnabled: boolean, now: string): string | undefined {
  if (!nextEnabled) return undefined;
  if (!current.enabled) return now;
  return current.enabledAt;
}
