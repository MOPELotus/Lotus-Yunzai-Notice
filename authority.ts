import { isScopedBusinessIdentity, type ScopedBusinessIdentity } from "../../lib/scoped-business-identity.ts";
export interface NoticeAuthority {
  readonly profileOwner?: ScopedBusinessIdentity;
  readonly isMaster?: boolean;
  readonly isDelegated?: boolean;
}
export function mayMaintainNotice(context: NoticeAuthority | undefined): boolean {
  if (!context) return false;
  if (context.profileOwner !== undefined && context.isDelegated) return false;
  return context.profileOwner !== undefined ? isScopedBusinessIdentity(context.profileOwner) &&
    context.profileOwner.current() && context.profileOwner.allows("host-maintenance") : context.isMaster === true;
}
export function noticeCurrent(context: NoticeAuthority): boolean {
  return context.profileOwner === undefined || isScopedBusinessIdentity(context.profileOwner) && context.profileOwner.current();
}
export function verifyNoticeAuthority(context: NoticeAuthority) {
  if (!mayMaintainNotice(context)) throw new DOMException("notice-authority-revoked", "AbortError");
}
