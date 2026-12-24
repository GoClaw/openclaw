import { parseInboundMediaUri } from "../media/media-reference.js";

/** Keeps a media reference the UI can load, without credentials or query strings. */
export function projectChatHistoryMediaReference(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const reference = value.trim();
  if (/^\/(?:api\/chat\/media\/outgoing|media|__openclaw__)\//u.test(reference)) {
    return reference.split(/[?#]/u, 1)[0];
  }
  try {
    if (/^media:/iu.test(reference)) {
      return parseInboundMediaUri(reference)?.normalizedSource;
    }
    const url = new URL(reference);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return undefined;
    }
    url.username = url.password = url.search = url.hash = "";
    return url.toString();
  } catch {
    return undefined;
  }
}
