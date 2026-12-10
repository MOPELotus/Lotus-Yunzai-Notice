import type { ProtocolIncomingMessage } from "../../lib/adapters/optional-protocol.ts";
import { isScopedBusinessIdentity, matchesScopedBusinessIdentity, type ScopedBusinessIdentity } from "../../lib/scoped-business-identity.ts";
export interface NoticeAuthority {
  readonly profileOwner?: ScopedBusinessIdentity;
  readonly protocolMessage?: ProtocolIncomingMessage;
  readonly isMaster?: boolean;
  readonly isDelegated?: boolean;
}
export function mayMaintainNotice(context: NoticeAuthority | undefined): boolean {
  if (!context) return false;
  if (context.profileOwner !== undefined && context.isDelegated) return false;
  return context.profileOwner !== undefined ? isScopedBusinessIdentity(context.profileOwner) &&
    context.profileOwner.current() && (!context.protocolMessage || matchesScopedBusinessIdentity(context.profileOwner, context.protocolMessage)) && context.profileOwner.allows("host-maintenance") : context.isMaster === true;
}
export function noticeCurrent(context: NoticeAuthority): boolean {
  return context.profileOwner === undefined || isScopedBusinessIdentity(context.profileOwner) && context.profileOwner.current() && (!context.protocolMessage || matchesScopedBusinessIdentity(context.profileOwner, context.protocolMessage));
}
export function verifyNoticeAuthority(context: NoticeAuthority) {
  if (!mayMaintainNotice(context)) throw new DOMException("notice-authority-revoked", "AbortError");
}
