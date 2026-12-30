// Maps Telegram objects to the bot's own types. Pure: no network, no grammY import.
// Only the fields that matter for decisions are read (PROMPT.md 4.7: data minimisation).

import type { IncomingMessage } from './types.js';

/** Telegram's id for "anonymous admin" messages sent on behalf of the group. */
export const GROUP_ANONYMOUS_BOT_ID = 1087968824;

export interface TgEntity {
  type: string;
  url?: string;
}

export interface TgUser {
  id: number;
  is_bot?: boolean;
  first_name?: string;
  last_name?: string;
  username?: string;
}

export interface TgMessage {
  message_id: number;
  chat: { id: number; type?: string; title?: string };
  from?: { id: number; is_bot?: boolean; first_name?: string; last_name?: string; username?: string };
  reply_to_message?: { message_id: number; from?: { id: number; is_bot?: boolean; first_name?: string; last_name?: string; username?: string }; text?: string; caption?: string };
  sender_chat?: { id: number; type?: string };
  text?: string;
  caption?: string;
  entities?: TgEntity[];
  caption_entities?: TgEntity[];
  is_automatic_forward?: boolean;
  new_chat_members?: TgUser[];
  left_chat_member?: TgUser;
}

/**
 * Text that a rule may see: the body, the caption, and the hidden address behind
 * every text_link entity (PROMPT.md 4.1 layer 2).
 */
export function extractText(m: TgMessage): string {
  const body = m.text ?? m.caption ?? '';
  const ents = [...(m.entities ?? []), ...(m.caption_entities ?? [])];
  const hidden = ents
    .filter((e) => e.type === 'text_link' && typeof e.url === 'string')
    .map((e) => e.url as string);
  return hidden.length > 0 ? `${body}\n${hidden.join('\n')}` : body;
}

/** "First Last (@username)" as Telegram shows it, for the journal. */
export function displayName(from: { first_name?: string; last_name?: string; username?: string } | undefined): string | undefined {
  if (!from) return undefined;
  const name = [from.first_name, from.last_name].filter(Boolean).join(' ');
  const handle = from.username ? `@${from.username}` : '';
  return [name, handle && `(${handle})`].filter(Boolean).join(' ') || undefined;
}

/** What is checked for spam in a name: the shown name, and the username without "@". */
export function namePartsOf(from: TgUser | undefined): string[] {
  if (!from) return [];
  return [[from.first_name, from.last_name].filter(Boolean).join(' '), from.username ?? ''].filter((x) => x !== '');
}

export function toIncoming(
  m: TgMessage,
  opts: { updateId: number; isEdit: boolean; adminIds: ReadonlySet<number> },
): IncomingMessage {
  const from = m.from;
  const anonymousAdmin = from?.id === GROUP_ANONYMOUS_BOT_ID;
  const sentAsChannel = m.sender_chat !== undefined && m.sender_chat.id !== m.chat.id;
  const isAdmin = from !== undefined && opts.adminIds.has(from.id);
  return {
    updateId: opts.updateId,
    chatId: m.chat.id,
    messageId: m.message_id,
    userId: from?.id ?? m.sender_chat?.id ?? 0,
    userIsBot: from?.is_bot === true,
    userName: displayName(from),
    nameParts: namePartsOf(from),
    isService: m.new_chat_members !== undefined || m.left_chat_member !== undefined,
    chatTitle: m.chat.title,
    text: extractText(m),
    isEdit: opts.isEdit,
    senderIsPrivileged: isAdmin || anonymousAdmin || sentAsChannel,
    isLinkedChannelPost: m.is_automatic_forward === true,
  };
}
