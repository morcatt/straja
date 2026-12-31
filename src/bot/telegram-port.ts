// The real TelegramPort, backed by grammY's Api. Kept thin on purpose: all logic is in pipeline.ts.

import type { Api } from 'grammy';
import type { TelegramPort } from './executor.js';

/** Permissions that a mute removes. */
const NO_SEND = {
  can_send_messages: false,
  can_send_audios: false,
  can_send_documents: false,
  can_send_photos: false,
  can_send_videos: false,
  can_send_video_notes: false,
  can_send_voice_notes: false,
  can_send_polls: false,
  can_send_other_messages: false,
  can_add_web_page_previews: false,
} as const;

/**
 * Telegram lifts a restriction only when every permission is true; with any of them missing the person
 * stays "restricted" for good. The group's own default permissions still apply on top of this.
 */
const ALL_PERMISSIONS = {
  can_send_messages: true,
  can_send_audios: true,
  can_send_documents: true,
  can_send_photos: true,
  can_send_videos: true,
  can_send_video_notes: true,
  can_send_voice_notes: true,
  can_send_polls: true,
  can_send_other_messages: true,
  can_add_web_page_previews: true,
  can_react_to_messages: true,
  can_edit_tag: true,
  can_change_info: true,
  can_invite_users: true,
  can_pin_messages: true,
  can_manage_topics: true,
} as const;

/**
 * callback_data: "u:<id>" (mistake, undo), "c:<id>" (correct) on the journal; "w:<id>" (why) and
 * "a:<id>" (this is a mistake) on the notice to a member. Anything else is ignored.
 */
export const CALLBACK_RE = /^([ucwa]):([A-Za-z0-9_-]{8,32})$/;

/** Button labels for the member's notice. Plain text, as the journal buttons are. */
export function telegramPort(
  api: Pick<Api, 'deleteMessage' | 'banChatMember' | 'unbanChatMember' | 'restrictChatMember' | 'sendMessage' | 'answerCallbackQuery'>,
): TelegramPort {
  return {
    deleteMessage: async (chatId, messageId) => {
      await api.deleteMessage(chatId, messageId);
    },
    banMember: async (chatId, userId) => {
      await api.banChatMember(chatId, userId);
    },
    muteMember: async (chatId, userId, untilUnix) => {
      // Restricting every send permission is how a mute works in the Bot API.
      await api.restrictChatMember(chatId, userId, { ...NO_SEND }, { until_date: untilUnix });
    },
    sendMessage: async (chatId, text, undo, replyTo) => {
      // Plain text, no parse_mode: user-supplied text must not inject formatting.
      const reply_markup = undo
        ? {
            inline_keyboard: [
              [
                { text: undo.undo, callback_data: `u:${undo.id}` },
                { text: undo.keep, callback_data: `c:${undo.id}` },
              ],
            ],
          }
        : undefined;
      // If the message answered to is gone, the text is still sent.
      const reply_parameters = replyTo === undefined ? undefined : { message_id: replyTo, allow_sending_without_reply: true };
      const sent = await api.sendMessage(chatId, text, { link_preview_options: { is_disabled: true }, reply_markup, reply_parameters });
      return sent.message_id;
    },
    sendOnlyTo: async (chatId, userId, text) => {
      const sent = await api.sendMessage(chatId, text, {
        link_preview_options: { is_disabled: true },
        ephemeral_message_parameters: { receiver_user_id: userId },
      });
      return sent.message_id;
    },
    sendNotice: async (chatId, text, appealId, labels) => {
      const reply_markup = {
        inline_keyboard: [
          [
            { text: labels.why, callback_data: `w:${appealId}` },
            { text: labels.appeal, callback_data: `a:${appealId}` },
          ],
        ],
      };
      const sent = await api.sendMessage(chatId, text, { link_preview_options: { is_disabled: true }, reply_markup });
      return sent.message_id;
    },
    unbanMember: async (chatId, userId) => {
      // only_if_banned: never lift a restriction that was not ours.
      await api.unbanChatMember(chatId, userId, { only_if_banned: true });
    },
    unmuteMember: async (chatId, userId) => {
      await api.restrictChatMember(chatId, userId, { ...ALL_PERMISSIONS });
    },
    answerCallback: async (callbackId, text, showAlert) => {
      await api.answerCallbackQuery(callbackId, { text, show_alert: showAlert });
    },
  };
}
