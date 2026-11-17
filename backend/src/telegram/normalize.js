// GramJS objects → plain rows (pure; no I/O). The only place that knows the
// shape of Telegram's TL objects; everything after this works on plain data.
//
// Peer ids are GramJS "marked" ids as strings: users positive, basic groups
// negative, channels/supergroups -100… (utils.getPeerId), so the three
// namespaces can't collide in tg_peers.

import { Api, utils } from "telegram";

const str = (v) => (v == null ? null : String(v));
const num = (v) => (v == null ? null : Number(v));

/** Marked peer id (string) of a Peer / InputPeer / entity. */
export function peerIdOf(peer) {
  return utils.getPeerId(peer);
}

export function kindOfPeer(peer) {
  if (peer instanceof Api.PeerUser || peer instanceof Api.User || peer instanceof Api.InputPeerUser) return "user";
  if (peer instanceof Api.PeerChat || peer instanceof Api.Chat || peer instanceof Api.ChatForbidden || peer instanceof Api.InputPeerChat) return "group";
  return "channel";
}

export function displayName(entity) {
  if (!entity) return null;
  if (entity instanceof Api.User) {
    const n = [entity.firstName, entity.lastName].filter(Boolean).join(" ").trim();
    return n || (entity.username ? `@${entity.username}` : entity.phone ? `+${entity.phone}` : entity.deleted ? "Deleted account" : null);
  }
  return entity.title || null;
}

/** A User / Chat / Channel entity → tg_peers fields. Null for anything else. */
export function peerFromEntity(entity) {
  if (entity instanceof Api.User) {
    return {
      peerId: peerIdOf(entity),
      kind: "user",
      accessHash: str(entity.accessHash),
      title: displayName(entity) || "",
      username: entity.username || null,
      phone: entity.phone ? `+${entity.phone}` : null,
      isBot: !!entity.bot,
      hasPhoto: !!entity.photo && !(entity.photo instanceof Api.UserProfilePhotoEmpty),
    };
  }
  if (entity instanceof Api.Chat || entity instanceof Api.ChatForbidden) {
    return {
      peerId: peerIdOf(entity),
      kind: "group",
      accessHash: null,
      title: entity.title || "",
      username: null,
      phone: null,
      isBot: false,
      hasPhoto: !!entity.photo && !(entity.photo instanceof Api.ChatPhotoEmpty),
    };
  }
  if (entity instanceof Api.Channel || entity instanceof Api.ChannelForbidden) {
    return {
      peerId: peerIdOf(entity),
      // Supergroups are channels to the API but groups to people.
      kind: entity.megagroup || entity.gigagroup ? "group" : "channel",
      accessHash: str(entity.accessHash),
      title: entity.title || "",
      username: entity.username || null,
      phone: null,
      isBot: false,
      hasPhoto: !!entity.photo && !(entity.photo instanceof Api.ChatPhotoEmpty),
    };
  }
  return null;
}

const ENTITY_TYPES = new Map([
  [Api.MessageEntityBold, "bold"],
  [Api.MessageEntityItalic, "italic"],
  [Api.MessageEntityUnderline, "underline"],
  [Api.MessageEntityStrike, "strike"],
  [Api.MessageEntityCode, "code"],
  [Api.MessageEntityPre, "pre"],
  [Api.MessageEntityUrl, "url"],
  [Api.MessageEntityTextUrl, "text_url"],
  [Api.MessageEntityMention, "mention"],
  [Api.MessageEntityMentionName, "mention_name"],
  [Api.MessageEntityHashtag, "hashtag"],
  [Api.MessageEntityEmail, "email"],
  [Api.MessageEntityPhone, "phone"],
  [Api.MessageEntitySpoiler, "spoiler"],
  [Api.MessageEntityBlockquote, "blockquote"],
]);

/** Formatting entities → plain [{type, offset, length, url?}] (UTF-16 offsets, as Telegram sends them). */
export function entitiesOf(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const e of list) {
    let type = "other";
    for (const [cls, name] of ENTITY_TYPES) {
      if (e instanceof cls) {
        type = name;
        break;
      }
    }
    if (type === "other") continue;
    const item = { type, offset: e.offset | 0, length: e.length | 0 };
    if (type === "text_url" && typeof e.url === "string") item.url = e.url;
    out.push(item);
  }
  return out;
}

function biggestPhotoSize(photo) {
  let best = null;
  for (const s of photo?.sizes || []) {
    if (s instanceof Api.PhotoSize) {
      if (!best || s.w * s.h > best.w * best.h) best = { w: s.w, h: s.h, size: s.size };
    } else if (s instanceof Api.PhotoSizeProgressive) {
      const size = s.sizes?.length ? s.sizes[s.sizes.length - 1] : null;
      if (!best || s.w * s.h > best.w * best.h) best = { w: s.w, h: s.h, size };
    }
  }
  return best;
}

function attr(doc, cls) {
  return (doc?.attributes || []).find((a) => a instanceof cls) || null;
}

/** { type, media, text? } for a message's media. media = null when there is no file. */
export function mediaOf(media) {
  if (!media || media instanceof Api.MessageMediaEmpty || media instanceof Api.MessageMediaWebPage) {
    return { type: "text", media: null };
  }
  if (media instanceof Api.MessageMediaPhoto) {
    const s = biggestPhotoSize(media.photo);
    return {
      type: "photo",
      media: { mime: "image/jpeg", size: s?.size ?? null, name: null, width: s?.w ?? null, height: s?.h ?? null, duration: null },
    };
  }
  if (media instanceof Api.MessageMediaDocument) {
    const doc = media.document;
    if (!(doc instanceof Api.Document)) return { type: "other", media: null, text: "File" };
    const mime = doc.mimeType || null;
    const fileName = attr(doc, Api.DocumentAttributeFilename)?.fileName || null;
    const video = attr(doc, Api.DocumentAttributeVideo);
    const audio = attr(doc, Api.DocumentAttributeAudio);
    const image = attr(doc, Api.DocumentAttributeImageSize);
    const base = {
      mime,
      size: num(doc.size),
      name: fileName,
      width: video?.w ?? image?.w ?? null,
      height: video?.h ?? image?.h ?? null,
      duration: video ? Math.round(video.duration || 0) : audio ? Math.round(audio.duration || 0) : null,
    };
    if (attr(doc, Api.DocumentAttributeSticker)) {
      // Only static WebP stickers render as images; animated (.tgs) and video stickers don't.
      return mime === "image/webp" ? { type: "sticker", media: base } : { type: "other", media: null, text: "Sticker" };
    }
    if (attr(doc, Api.DocumentAttributeAnimated) && video) return { type: "gif", media: base };
    if (audio?.voice) return { type: "voice", media: base };
    if (audio) return { type: "audio", media: base };
    if (video) return { type: "video", media: base };
    return { type: "document", media: base };
  }
  if (media instanceof Api.MessageMediaGeo || media instanceof Api.MessageMediaGeoLive || media instanceof Api.MessageMediaVenue) {
    const g = media.geo;
    const where = g instanceof Api.GeoPoint ? `${g.lat.toFixed(5)}, ${g.long.toFixed(5)}` : "";
    const title = media instanceof Api.MessageMediaVenue ? media.title : "Location";
    return { type: "location", media: null, text: [`📍 ${title}`, where].filter(Boolean).join(" · ") };
  }
  if (media instanceof Api.MessageMediaContact) {
    const name = [media.firstName, media.lastName].filter(Boolean).join(" ");
    return { type: "contact", media: null, text: [`👤 ${name || "Contact"}`, media.phoneNumber ? `+${media.phoneNumber.replace(/^\+/, "")}` : ""].filter(Boolean).join(" · ") };
  }
  if (media instanceof Api.MessageMediaPoll) {
    const q = media.poll?.question;
    const question = typeof q === "string" ? q : q?.text || "";
    return { type: "poll", media: null, text: `📊 ${question || "Poll"}` };
  }
  if (media instanceof Api.MessageMediaDice) return { type: "other", media: null, text: media.emoticon || "🎲" };
  return { type: "other", media: null, text: "Unsupported message" };
}

const SERVICE_TEXT = new Map([
  [Api.MessageActionChatCreate, (a) => `created the group "${a.title}"`],
  [Api.MessageActionChannelCreate, (a) => `created the channel "${a.title}"`],
  [Api.MessageActionChatEditTitle, (a) => `changed the name to "${a.title}"`],
  [Api.MessageActionChatEditPhoto, () => "changed the photo"],
  [Api.MessageActionChatDeletePhoto, () => "removed the photo"],
  [Api.MessageActionChatAddUser, () => "added a member"],
  [Api.MessageActionChatDeleteUser, () => "removed a member"],
  [Api.MessageActionChatJoinedByLink, () => "joined via invite link"],
  [Api.MessageActionChatJoinedByRequest, () => "joined the group"],
  [Api.MessageActionPinMessage, () => "pinned a message"],
  [Api.MessageActionChatMigrateTo, () => "upgraded to a supergroup"],
  [Api.MessageActionChannelMigrateFrom, () => "upgraded from a group"],
  [Api.MessageActionPhoneCall, (a) => (a.video ? "📹 Video call" : "📞 Call")],
  [Api.MessageActionHistoryClear, () => "cleared the history"],
  [Api.MessageActionContactSignUp, () => "joined Telegram"],
  [Api.MessageActionScreenshotTaken, () => "took a screenshot"],
]);

export function serviceText(action) {
  for (const [cls, fn] of SERVICE_TEXT) if (action instanceof cls) return fn(action);
  return "Service message";
}

/**
 * Api.Message / Api.MessageService → the fields upsertMessage stores (minus
 * accountId/peerId-independent extras the caller adds: clientId, sentByUserId).
 * `names` resolves sender / forward names from what the caller has cached.
 */
export function messageRow(accountId, message, { fromName = null, forwardedFrom = null } = {}) {
  const peerId = peerIdOf(message.peerId);
  const fromMe = !!message.out;
  const fromId = message.fromId ? peerIdOf(message.fromId) : fromMe ? null : peerId;
  const base = {
    accountId,
    peerId,
    msgId: String(message.id),
    fromId,
    fromName,
    fromMe,
    ts: (message.date || 0) * 1000,
    replyToMsgId: message.replyTo?.replyToMsgId != null ? String(message.replyTo.replyToMsgId) : null,
    forwardedFrom: message.fwdFrom ? forwardedFrom || message.fwdFrom.fromName || "Unknown" : null,
    editedAt: message.editDate ? message.editDate * 1000 : null,
    status: fromMe ? "sent" : null,
  };
  if (message instanceof Api.MessageService) {
    return { ...base, text: serviceText(message.action), entities: [], type: "service", hasMedia: false, media: null };
  }
  const m = mediaOf(message.media);
  const caption = message.message || "";
  return {
    ...base,
    text: caption || m.text || "",
    entities: caption ? entitiesOf(message.entities) : [],
    type: m.type,
    hasMedia: !!m.media,
    media: m.media,
  };
}

/** True for messages we fetch eagerly (small enough to show inline at once). */
export function eagerMedia(row) {
  if (!row.hasMedia) return false;
  const small = (row.media?.size ?? 0) <= 5 * 1024 * 1024;
  return small && (row.type === "photo" || row.type === "sticker" || row.type === "voice");
}
