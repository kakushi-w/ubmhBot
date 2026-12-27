import { writeAmc } from "./ajax.js";
import { isProtected } from "./config.js";
import type { Session, UserRef } from "./types.js";

export async function banUser(session: Session, user: UserRef, reason: string): Promise<string> {
  if (user.deleted) return "该账号已注销，无需封禁";
  if (!user.id || isProtected(user)) return "该用户受保护或无法获取用户 ID，未执行封禁";
  const block = () =>
    writeAmc(
      session,
      { action: "ManageSiteBlockAction", event: "blockUser", userId: user.id, reason },
      ["already_blocked"]
    );
  const first = await block();
  if (first.ok) return "已封禁";
  if (["no_permission", "no_response", "no_user"].includes(first.status)) return `封禁失败（${first.status}）`;

  const removed = await writeAmc(session, {
    action: "ManageSiteMembershipAction",
    event: "removeMember",
    user_id: user.id,
  });
  if (!removed.ok) return `封禁失败（${first.status}，移出成员：${removed.status}）`;
  const second = await block();
  return second.ok ? "已移出成员并封禁" : `封禁失败（${second.status}），该用户已被移出成员`;
}

export async function unbanUser(session: Session, user: UserRef): Promise<string> {
  const result = await writeAmc(session, {
    action: "ManageSiteBlockAction",
    event: "deleteBlock",
    userId: user.id,
  });
  return result.ok ? "已解封" : `解封失败（${result.status}）`;
}
