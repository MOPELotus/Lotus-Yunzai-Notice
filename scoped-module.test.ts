import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProfileStore } from "@lotus-yunzai/account";
import { lockFile } from "../../lib/file-lock.ts";
import { issueScopedBusinessIdentity } from "../../lib/scoped-business-identity.ts";
import type { MessageReply } from "../../lib/messages.ts";
import { CommandRegistry, type CommandContext } from "../../lib/commands.ts";
import type { ProtocolBusinessSubscription } from "../../lib/protocol-business-tasks.ts";
import { createScopedNoticeModule } from "./scoped-module.ts";

test("scoped notice subscriptions deliver only new official posts, persist attempts, and stop on cancellation", async () => {
  const directory = await mkdtemp(join(tmpdir(), "notice-subscriptions-"));
  const principal = "d".repeat(64), storageOwnerKey = `qqbot_${principal}`;
  let current = true, time = 1800000000000, requests = 0, notified = 0;
  const protocolMessage = { scope: { adapter: "qqbot", instance: "bot", account: "app" }, conversation: { kind: "private" as const, id: "recipient" },
    actor: "owner", messageId: "trigger", parts: [] };
  const { protocolConversationKey } = await import("../../lib/adapters/optional-protocol.ts");
  const scope = issueScopedBusinessIdentity({ principal, storageOwnerKey, realmKey: "a".repeat(64), conversationKey: protocolConversationKey(protocolMessage), authRevision: "v1", protocolActor: protocolMessage.actor,
    dataRoot: directory, store: createProfileStore(join(directory, "profiles")), signal: new AbortController().signal, current: () => current });
  let subscription: ProtocolBusinessSubscription | undefined;
  const context = { profileOwner: scope, protocolMessage, message_type: "private", isMaster: false, isBotMaster: () => false,
    protocolDelivery: { available: true, async subscribe(value) { subscription = value; return true; }, async unsubscribe() { return true; } } } as CommandContext;
  let identifier = "123456";
  const options: Parameters<typeof createScopedNoticeModule>[1] = { lockFile, now: () => time,
    source: async (_game, active, kind) => { expect(active.aborted).toBe(false); expect(kind).toBe("notice"); requests++;
      return [{ id: identifier, title: "synthetic official post", created: Math.floor(time / 1000) }, { id: "100", title: "old", created: 1 }]; } };
  let module = createScopedNoticeModule(scope, options);
  new CommandRegistry().registerModule(module);
  try {
    expect(await module.commands["#原神开启公告推送"]!("", { ...context, profileOwner: { ...scope }, isMaster: true })).toContain("管理员");
    expect(subscription).toBeUndefined();
    expect(await module.commands["#原神开启公告推送"]!("", { ...context, protocolMessage: { ...protocolMessage, actor: "other" }, isMaster: true })).toContain("管理员");
    expect(await module.commands["#原神开启公告推送"]!("", context)).toContain("开启");
    expect(subscription).toMatchObject({ type: "notice.official-feed", scope: "conversation", intervalMs: 600000 });
    const task = { payload: subscription!.payload, signal: new AbortController().signal, async notify(message: MessageReply) {
      expect(String(message)).toContain("https://www.miyoushe.com/ys/article/"); notified++; return { status: "accepted" as const, messageId: "receipt" }; } };
    await module.protocolTasks["notice.official-feed"](task);
    await module.protocolTasks["notice.official-feed"](task);
    expect(notified).toBe(1);
    await module.dispose?.(); module = createScopedNoticeModule(scope, options);
    await module.protocolTasks["notice.official-feed"](task);
    expect(notified).toBe(1);
    identifier = "234567";
    const unknown = { ...task, async notify() { notified++; return { status: "unknown" as const }; } };
    await module.protocolTasks["notice.official-feed"](unknown);
    await module.protocolTasks["notice.official-feed"](unknown);
    expect(notified).toBe(2);
    identifier = "345678";
    let manual = 0;
    const withReply: CommandContext = { ...context, async reply(_message, _quote, options) {
      manual++;
      await options?.onProtocolDelivered?.({ ...protocolMessage, id: `manual-${manual}`, conversationKey: scope.conversationKey });
      return true;
    } };
    expect(await module.commands["#推送米游社全部"]!("", withReply)).toContain("已确认 1 条");
    expect(await module.commands["#推送米游社全部"]!("", withReply)).toContain("已确认 0 条");
    expect(manual).toBe(1);
    expect(await module.commands["#公告账号启用"]!("", context)).toContain("开启");
    expect(await module.commands["#公告账号状态"]!("", context)).toContain("当前公告订阅：开启");
    expect(await module.commands["#公告账号禁用"]!("", context)).toContain("关闭");
    expect(await module.commands["#原神关闭公告推送"]!("", context)).toContain("关闭");
    const before = requests;
    await module.protocolTasks["notice.official-feed"](task);
    expect(requests).toBe(before);
    current = false;
    expect(await module.commands["#原神开启公告推送"]!("", context)).toContain("管理员");
    await expect(module.protocolTasks["notice.official-feed"](task)).rejects.toThrow();
  } finally { await module.dispose?.(); await rm(directory, { recursive: true, force: true }); }
});
