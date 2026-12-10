import { protocolNoticeOutput } from "./protocol-content.ts";
import { createTranslator } from "../../packages/i18n/index.ts";
import messageCatalog from "./i18n/zh-CN.json";
const $t = createTranslator("notice", messageCatalog.messages);
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { createRoleJsonArchive, type AcquireRoleArchiveLock } from "@lotus-yunzai/storage";
import { isScopedBusinessIdentity, matchesScopedBusinessIdentity, type ScopedBusinessIdentity } from "../../lib/scoped-business-identity.ts";
import type { CommandContext, CommandModule, CommandHandler, ProtocolDeliveryCommandReply } from "../../lib/commands.ts";
import type { ProtocolBusinessTaskHandler } from "../../lib/protocol-business-tasks.ts";
import { replyConfirmationOptions } from "../../lib/reply-confirmation.ts";
import type { MessageReply } from "../../lib/messages.ts";
import { createModule } from "./index.ts";
import { announcementArticleLink, announcementGameKeys, announcementGames, announcementLabels, createAnnouncementSource,
  type AnnouncementGame, type AnnouncementKind } from "./mys-announcement-source.ts";
import { createActivityExpirySource } from "./mys-activity-source.ts";
import { createNoticeStore, type NoticeRedis } from "./store.ts";
import { legacyMysSubscription } from "./mys-public-query.ts";

type Kind = AnnouncementKind | "expiry" | "custom";
type Payload = { readonly game: AnnouncementGame; readonly kind: Kind; readonly generation: string };
type Subscription = { readonly generation: string; readonly since: number };
type State = { subscriptions: Record<string, Subscription>; attempted: Record<string, number> };
const kinds = ["notice", "info", "activity"] as const;
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const row = (value: unknown): Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

/** Per-authorized-conversation official subscriptions; public queries share the native implementation. */
export function createScopedNoticeModule(scope: ScopedBusinessIdentity, options: {
  readonly lockFile: AcquireRoleArchiveLock; readonly signal?: AbortSignal;
  readonly source?: ReturnType<typeof createAnnouncementSource>; readonly expirySource?: ReturnType<typeof createActivityExpirySource>;
  readonly now?: () => number;
}) {
  if (!isScopedBusinessIdentity(scope) || !scope.current()) throw new DOMException("notice-scope-invalid", "AbortError");
  const signal = AbortSignal.any([scope.signal, ...(options.signal ? [options.signal] : [])]), now = options.now ?? Date.now;
  // Scope factories must not start another copy of host-wide scheduled broadcasts.
  const base = createModule({ groups: { onlineBots: () => [], async listGroups() { return []; },
    async sendGroup() { throw new Error("numeric-notice-transport-unavailable"); }, async deleteMessage() { throw new Error("numeric-notice-transport-unavailable"); } }, signal, whenNoticeActive: () => () => undefined });
  const archive = createRoleJsonArchive(join(scope.dataRoot, "notice", hash(JSON.stringify([scope.authRevision, scope.conversationKey]))), options.lockFile,
    { subject: "notice subscriptions", lockSuffix: "official", maxBytes: 512 * 1024, rejectNull: true, scopedOwner: scope });
  const source = options.source ?? createAnnouncementSource(), expirySource = options.expirySource ?? createActivityExpirySource();
  const stream = (game: AnnouncementGame, kind: Kind) => `${game}.${kind}`;
  function read(value: unknown): State {
    const raw = row(value), subscriptions: Record<string, Subscription> = {};
    for (const [key, value] of Object.entries(row(raw.subscriptions))) {
      const saved = row(value);
      if (/^(?:gs|sr|zzz|bbb|bb|wd)\.(?:notice|info|activity|expiry|custom)$/u.test(key) && typeof saved.generation === "string" &&
          /^[a-f0-9-]{36}$/u.test(saved.generation) && typeof saved.since === "number" && Number.isSafeInteger(saved.since) && saved.since >= 0)
        subscriptions[key] = { generation: saved.generation, since: saved.since };
    }
    const attempted = Object.fromEntries(Object.entries(row(raw.attempted)).filter(([key, at]) => /^[a-f0-9]{64}$/u.test(key) &&
      typeof at === "number" && Number.isSafeInteger(at) && at > 0).sort((a, b) => Number(a[1]) - Number(b[1])).slice(-2000)) as Record<string, number>;
    return { subscriptions, attempted };
  }
  const load = async () => { signal.throwIfAborted(); await scope.verify(); return read(await archive.read(scope.owner, "1")); };
  async function update<T>(change: (state: State) => T): Promise<T> {
    return archive.update({ qq: scope.owner, uid: "1" }, async () => { signal.throwIfAborted(); await scope.verify(); }, value => {
      const state = read(value), result = change(state);
      return { document: state, result };
    });
  }
  function bound(context: CommandContext) {
    const cap = context.profileOwner;
    return !context.isDelegated && !signal.aborted && cap && isScopedBusinessIdentity(cap) && cap.current() && !!context.protocolMessage && matchesScopedBusinessIdentity(cap, context.protocolMessage) &&
      cap.owner === scope.owner && cap.realmKey === scope.realmKey && cap.authRevision === scope.authRevision && cap.conversationKey === scope.conversationKey;
  }
  function mayConfigure(context: CommandContext) {
    if (!bound(context)) return false;
    const kind = context.protocolMessage?.conversation.kind;
    return kind === "private" || context.profileOwner!.allows("host-maintenance") || context.member?.is_admin === true || context.member?.is_owner === true;
  }
  const subscriptionKey = (game: AnnouncementGame, kind: Kind) => `notice-${game}-${kind}`;
  async function toggle(game: AnnouncementGame, kind: Kind, enable: boolean, argument: string, context: CommandContext): Promise<string> {
    if (argument.trim()) return $t("scoped.arguments");
    if (!mayConfigure(context)) return $t("scoped.permission");
    const delivery = context.protocolDelivery;
    if (!delivery?.available) return $t("scoped.unavailable");
    const key = stream(game, kind), previous = (await load()).subscriptions[key];
    const next = enable ? { generation: randomUUID(), since: now() } : undefined;
    await update(state => { if (next) state.subscriptions[key] = next; else delete state.subscriptions[key]; });
    if (!mayConfigure(context)) return $t("scoped.changed");
    const saved = enable ? await delivery.subscribe({ key: subscriptionKey(game, kind), type: "notice.official-feed", intervalMs: 10 * 60_000,
      scope: "conversation", payload: { game, kind, generation: next!.generation } }) : await delivery.unsubscribe(subscriptionKey(game, kind), "conversation");
    if (!saved && enable) {
      await update(state => { if (previous) state.subscriptions[key] = previous; else delete state.subscriptions[key]; });
      return $t("scoped.save-failed");
    }
    return $t("scoped.subscribed", { game: kind === "custom" ? "" : announcementGames[game].name, kind: kind === "custom" ? "当前公告" : kind === "expiry" ? "到期活动" : announcementLabels[kind], state: enable ? "开启" : "关闭" });
  }
  async function posts(game: AnnouncementGame, kind: Kind, active: AbortSignal, since: number) {
    if (kind === "custom") {
      const redis = (globalThis as { redis?: NoticeRedis }).redis;
      if (!redis) return [];
      const notice = await createNoticeStore(redis).current();
      if (!notice) return [];
      return [{ id: notice.id, text: protocolNoticeOutput(await base.commands["#公告"]!()) as MessageReply }];
    }
    if (kind === "expiry") {
      if (game !== "gs" && game !== "sr") return [];
      return (await expirySource(game, active, now())).map(event => ({ id: hash(`${event.end}:${event.title}`),
        text: `【${announcementGames[game].name}到期活动】\n${event.title}\n${event.subtitle}\n结束时间：${new Date(event.end).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false })}` }));
    }
    return (await source(game, active, kind, 10)).filter(post => post.created * 1000 >= since).reverse().slice(0, 10)
      .map(post => ({ id: post.id, text: $t("scoped.feed-post", { game: announcementGames[game].name, kind: announcementLabels[kind], title: post.title, url: announcementArticleLink(game, post.id) }) }));
  }
  const worker: ProtocolBusinessTaskHandler = async task => {
    const payload = row(task.payload);
    if (!announcementGameKeys.includes(payload.game as AnnouncementGame) || ![...kinds, "expiry", "custom"].includes(payload.kind as Kind) || typeof payload.generation !== "string") return;
    const { game, kind, generation } = payload as Payload, key = stream(game, kind);
    const active = AbortSignal.any([signal, task.signal]);
    const initial = (await load()).subscriptions[key];
    if (!initial || initial.generation !== generation) return;
    for (const post of await posts(game, kind, active, initial.since)) {
      active.throwIfAborted(); await scope.verify();
      const identity = hash(JSON.stringify([key, post.id]));
      const claimed = await update(state => {
        if (state.subscriptions[key]?.generation !== generation || state.attempted[identity]) return false;
        state.attempted[identity] = now(); return true;
      });
      if (!claimed) continue;
      active.throwIfAborted(); await scope.verify();
      // Persist the attempt before delivery. Unknown gateway outcomes must not cause duplicates.
      const result = await task.notify(post.text);
      if (result.status === "rejected" || result.status === "unsupported") await update(state => { delete state.attempted[identity]; });
    }
  };
  async function push(game: AnnouncementGame, kind: AnnouncementKind, argument: string, context: CommandContext): Promise<string | ProtocolDeliveryCommandReply> {
    if (argument.trim() || !mayConfigure(context)) return $t("scoped.direct-permission");
    const candidates = await posts(game, kind, signal, 0);
    const pending = await update(state => candidates.filter(post => {
      const identity = hash(JSON.stringify([stream(game, kind), post.id]));
      if (state.attempted[identity]) return false;
      state.attempted[identity] = now(); return true;
    }));
    if (!mayConfigure(context)) return $t("scoped.push-changed");
    if (!pending.length) return $t("scoped.empty-feed");
    return { type: "protocol-delivery", message: pending.map(item => item.text).join("\n\n") as MessageReply,
      async onDelivered() { if (!bound(context)) return; await scope.verify(); } };
  }
  const commands: Record<string, CommandHandler> = { ...base.commands };
  const aliases: Record<string, string> = { ...base.aliases };
  for (const game of announcementGameKeys) for (const kind of kinds) {
    const name = announcementGames[game].name, label = announcementLabels[kind];
    for (const [action, enabled] of [["开启", true], ["关闭", false]] as const) {
      const canonical = `#${name}${action}${label}推送`;
      commands[canonical] = (argument, context) => toggle(game, kind, enabled, argument, context);
      for (const spelling of [name, ...announcementGames[game].aliases, ...(game === "gs" ? [""] : [])]) {
        aliases[`#${spelling}${action}${label}`] = canonical; aliases[`${spelling}${action}${label}`] = canonical;
        aliases[`#${spelling}${action}${label}推送`] = canonical; aliases[`${spelling}${action}${label}推送`] = canonical;
      }
    }
    commands[`#${name}推送${label}`] = (argument, context) => push(game, kind, argument, context);
    if (game === "gs" && kind === "info") commands["#推送资讯"] = (argument, context) => push(game, kind, argument, context);
  }
  for (const game of ["gs", "sr"] as const) for (const [action, enabled] of [["开启", true], ["关闭", false]] as const)
    for (const ending of ["", "预警", "推送", "预警推送", "提醒", "通知"]) commands[`#${announcementGames[game].name}${action}到期活动${ending}`] =
      (argument, context) => toggle(game, "expiry", enabled, argument, context);
  commands["#公告账号启用"] = (argument, context) => toggle("gs", "custom", true, argument, context);
  commands["#公告账号禁用"] = (argument, context) => toggle("gs", "custom", false, argument, context);
  for (const command of ["#公告账号列表", "#公告账号状态", "#公告账号统计"]) commands[command] = async (argument, context) => {
    if (argument.trim() || !bound(context)) return $t("scoped.permission");
    const state = await load();
    return `QQBot · 当前会话\n当前公告订阅：${state.subscriptions["gs.custom"] ? "开启" : "关闭"}\n已开启订阅：${Object.keys(state.subscriptions).length}`;
  };
  commands["#推送米游社全部"] = async (argument, context) => {
    if (argument.trim() || !mayConfigure(context) || !context.reply) return $t("scoped.direct-permission");
    const state = await load(), subscriptions = Object.entries(state.subscriptions).filter(([key]) => !key.endsWith(".custom"));
    if (!subscriptions.length) return $t("scoped.no-subscriptions");
    let sent = 0;
    for (const [key, subscription] of subscriptions) {
      const [game, kind] = key.split(".") as [AnnouncementGame, Kind];
      if (!mayConfigure(context)) return $t("scoped.push-changed");
      await worker({ payload: { game, kind, generation: subscription.generation }, signal,
        async notify(message) {
          let delivered = false;
          const accepted = await context.reply!(message, false, replyConfirmationOptions(context, () => { delivered = true; }));
          if (accepted && delivered) { sent++; return { status: "accepted" }; }
          return { status: "unknown" };
        } });
    }
    return $t("scoped.push-summary", { sent });
  };
  commands["#推送公告"] = async (argument, context) => {
    if (argument.trim() || !mayConfigure(context) || !context.reply) return $t("scoped.direct-permission");
    const redis = (globalThis as { redis?: NoticeRedis }).redis;
    if (!redis) return $t("scoped.storage-unavailable");
    const notice = await createNoticeStore(redis).current();
    if (!notice) return $t("scoped.no-current");
    const identity = hash(JSON.stringify(["gs.custom", notice.id]));
    const claimed = await update(state => { if (state.attempted[identity]) return false; state.attempted[identity] = now(); return true; });
    if (!claimed) return $t("scoped.custom-attempted");
    const message = await base.commands["#公告"]!();
    await scope.verify();
    let delivered = false;
    await context.reply(protocolNoticeOutput(message) as MessageReply, false, replyConfirmationOptions(context, () => { delivered = true; }));
    return delivered ? $t("scoped.custom-delivered") : $t("scoped.custom-unknown");
  };
  for (const alias of Object.keys(aliases)) if (alias in commands || aliases[alias] === alias) delete aliases[alias];
  return { ...base, name: "@lotus-yunzai/notice", commands, aliases, protocolTasks: { "notice.official-feed": worker },
    async fallback(message, context) {
      const subscription = legacyMysSubscription(context.normalizedMessage);
      if (subscription) {
        const canonical = aliases[subscription] ?? subscription, handler = commands[canonical];
        if (handler) return handler("", context);
      }
      return base.fallback(message, context);
    },
  } satisfies CommandModule & { readonly protocolTasks: Readonly<Record<string, ProtocolBusinessTaskHandler>> };
}
