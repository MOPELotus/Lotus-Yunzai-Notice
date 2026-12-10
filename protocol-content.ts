import type { ProtocolIncomingMessage } from "../../lib/adapters/optional-protocol.ts";
import { mayMaintainNotice, noticeCurrent, type NoticeAuthority } from "./authority.ts";
import { parseNoticeInput, type InboundNoticeSegment } from "./content.ts";
import { createTranslator } from "../../packages/i18n/index.ts";
import messageCatalog from "./i18n/zh-CN.json";
const $t = createTranslator("notice", messageCatalog.messages);
interface Context extends NoticeAuthority {
  readonly protocolMessage?: ProtocolIncomingMessage;
  readonly message?: string | readonly InboundNoticeSegment[];
  readonly readCharacterGalleryImages?: () => Promise<readonly (Uint8Array | undefined)[] | "too-many">;
}
const limit = 1024 * 1024;
function inline(value: string): Uint8Array | undefined {
  if (!value.startsWith("base64://")) return;
  const encoded = value.slice(9);
  if (!encoded.length || encoded.length > 1398104 || encoded.length % 4 || !/^[A-Za-z0-9+/]*={0,2}$/u.test(encoded)) return;
  const bytes = Buffer.from(encoded, "base64");
  if (!bytes.length || bytes.length > limit || bytes.toString("base64") !== encoded) return;
  return bytes;
}
/** Stored external image URLs remain links; the adapter never opens arbitrary notice URLs. */
export function protocolNoticeOutput(value: unknown): unknown {
  if (Array.isArray(value)) return value.flatMap(part => {
    if (!part || typeof part !== "object" || part.type !== "image" || typeof part.file !== "string") return [part];
    const file = inline(part.file);
    if (file) return [{ type: "image", file }];
    const url = URL.parse(part.file);
    return [{ type: "text", text: url?.protocol === "https:" && !url.username && !url.password && part.file.length <= 4096
      ? $t("scoped.legacy-image-link", { url: url.href }) : $t("scoped.image-unavailable") }];
  });
  if (value && typeof value === "object" && "type" in value && value.type === "forward" && "nodes" in value && Array.isArray(value.nodes))
    return { ...value, nodes: value.nodes.map(protocolNoticeOutput) };
  return value;
}
export async function protocolNoticeInput(command: string, argument: string, context: Context, adjacent = false) {
  if (!context.protocolMessage) return parseNoticeInput(command, argument, context.message, adjacent);
  const source = Array.isArray(context.message) ? context.message : context.protocolMessage.parts;
  const count = source.filter(part => part.type === "image").length;
  if (!count) return parseNoticeInput(command, argument, source, adjacent);
  if (!mayMaintainNotice(context) || count > 5 || !context.readCharacterGalleryImages) return { error: $t("scoped.attachment-unavailable") };
  try {
    const images = await context.readCharacterGalleryImages();
    if (!mayMaintainNotice(context) || !noticeCurrent(context) || images === "too-many" || images.length !== count ||
        images.some(bytes => !bytes?.byteLength) || images.reduce((total, bytes) => total + (bytes?.byteLength ?? 0), 0) > limit)
      return { error: $t("scoped.attachment-unavailable") };
    let offset = 0;
    const parts: InboundNoticeSegment[] = source.map(part => part.type === "image"
      ? { type: "image", file: `base64://${Buffer.from(images[offset++]!).toString("base64")}` } : part);
    return parseNoticeInput(command, argument, parts, adjacent);
  } catch { return { error: $t("scoped.attachment-unavailable") }; }
}
export function noticeCreatorLabel(owner: string) {
  return /^qqbot_[a-f0-9]{64}$/u.test(owner) ? $t("scoped.operator") : owner;
}
