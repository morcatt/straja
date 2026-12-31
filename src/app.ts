// Builds the bot: grammY wired to the pure pipeline, the admin panel, group commands and the
// journal buttons. Used by main.ts (real Telegram) and by the scenario tests (fake Bot API via `apiRoot`).

import { createHash, randomBytes } from 'node:crypto';
import { Bot } from 'grammy';
import { redact } from './config.js';
import { compileRule, loadRulePack, type CompiledRule, type Level, type Pattern, type RuleFile } from './core/rules.js';
import { evaluate } from './core/verdict.js';
import { displayName, namePartsOf, type TgMessage, type TgUser, toIncoming } from './bot/adapter.js';
import { addManaged, commandMenus, createAdmin, langOf, managedChats, moveChatSettings, ownerLang, START_JOURNAL, START_SETUP, titleOf, type AdminInput, type AdminOutcome, type Keyboard } from './bot/admin.js';
import { describeRefusal, execute, undoButtons } from './bot/executor.js';
import { groupCommand, parseCommand } from './bot/group-commands.js';
import { NaiveBayes, type Label } from './core/classifier.js';
import { AiJudge } from './ai/judge.js';
import { ChatQueue } from './bot/chat-queue.js';
import { byNameKey, checkJoin, createEnv, isFresh, nameOkKey, NEXT_NAME, onJoin, processMessage, ruleText, wasBannedAtDoor, type Env } from './bot/pipeline.js';
import { telegramPort, CALLBACK_RE } from './bot/telegram-port.js';
import { levelOf, type Store } from './bot/store.js';
import type { ChatSettings, Intent, JoinEvent, UndoRecord } from './bot/types.js';
import { t as translate } from './i18n.js';

export const ADMIN_CACHE_MS = 10 * 60_000;

/**
 * Update types the bot asks Telegram for. callback_query is required: without it, button presses
 * never reach the bot and the button spins forever. Keep this list and the handlers in step.
 */
export const ALLOWED_UPDATES = ['message', 'edited_message', 'chat_member', 'callback_query'] as const;

export interface AppOptions {
  botToken: string;
  /** Base URL of the Bot API. Default: grammY's official server. Tests use a fake. */
  apiRoot?: string;
  store: Store;
  rules: CompiledRule[];
  journalChatId: number | null;
  allowUserIds: number[];
  allowDomains: string[];
  activeChatIds: number[];
  /** Owner from configuration. If absent, a claim code is printed to the log. */
  ownerId?: number | null;
  /** Optional AI second opinion for the grey zone (off when null). */
  ai?: { endpoint: string; model: string; timeoutMs: number } | null;
  defaults: Omit<ChatSettings, 'chatId' | 'journalChatId'>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  log?: (event: string, data: Record<string, unknown>) => void;
}

export interface App {
  bot: Bot;
  env: Env;
  /** The bot's own id, which is never processed. */
  botId: number;
  username: string | undefined;
  /** Claim code while the bot has no owner (null afterwards). */
  claimCode: string | null;
  /** Waits for background work (journal lines, notices, admin list refresh). Tests and shutdown use it. */
  drain: () => Promise<void>;
}

/** Actions against a message or a member: these are the time-critical ones. */
function isEnforcement(i: Intent): boolean {
  return i.kind === 'delete' || i.kind === 'ban' || i.kind === 'mute' || i.kind === 'unban' || i.kind === 'unmute';
}

/**
 * The bot's own custom-words rule: words an admin added with "Add a word". Runs with the
 * same matcher as the pack rules; severity clear, for newcomers and members.
 */
/**
 * The rules with some built-in words removed. A rule whose words are all removed, or that needs a removed
 * word (all_of), cannot match any more and is left out.
 */
export function pruneRules(rules: CompiledRule[], skip: Set<string>): CompiledRule[] {
  const files: RuleFile[] = [];
  for (const r of rules) {
    const pattern = prunePattern(r.file.pattern, skip);
    if (pattern !== null) files.push({ ...r.file, pattern });
  }
  return loadRulePack({ id: 'pruned', title: 'pruned', language: 'ru', rules: files }).rules;
}

function prunePattern(p: Pattern, skip: Set<string>): Pattern | null {
  if (p.type === 'words') {
    const words = p.words.filter((w) => !skip.has(w));
    return words.length > 0 ? { type: 'words', words } : null;
  }
  if (p.type === 'regex') return p;
  const parts = p.patterns.map((x) => prunePattern(x, skip));
  return parts.every((x) => x !== null) ? { type: 'all_of', patterns: parts as Pattern[] } : null;
}

/** Every plain word in a rule's pattern, for /words. Regex patterns have none to show. */
function wordsIn(pattern: unknown): string[] {
  if (typeof pattern !== 'object' || pattern === null) return [];
  const p = pattern as { type?: string; words?: unknown; patterns?: unknown[] };
  if (p.type === 'words' && Array.isArray(p.words)) return p.words.filter((w): w is string => typeof w === 'string');
  if (Array.isArray(p.patterns)) return p.patterns.flatMap(wordsIn);
  return [];
}

function customWordsRule(words: string[]): CompiledRule {
  const file: RuleFile = {
    id: 'custom_words',
    title: 'Words added by the admins',
    severity: 'clear',
    levels: ['new', 'member'],
    pattern: { type: 'words', words },
    positives: [{ text: words[0] ?? 'x' }],
    negatives: [{ text: 'zzz-unrelated' }],
  };
  return compileRule(file);
}

function toKeyboard(kb: Keyboard): Array<Array<{ text: string; callback_data: string } | { text: string; url: string }>> {
  return kb.map((row) => row.map((b) => ('url' in b ? { text: b.text, url: b.url } : { text: b.text, callback_data: b.data })));
}

export async function createApp(opts: AppOptions): Promise<App> {
  const bot = new Bot(opts.botToken, opts.apiRoot ? { client: { apiRoot: opts.apiRoot } } : undefined);
  const now = opts.now ?? (() => Date.now());
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const log = opts.log ?? (() => {});
  const safeLog = (event: string, data: Record<string, unknown>): void => log(event, data);
  const store = opts.store;

  await bot.init();
  const me = bot.botInfo;

  // ---- language per group -------------------------------------------------
  const t = (chatId: number, key: string, vars?: Record<string, string | number>): string =>
    translate(langOf(store, chatId), key, vars);

  // ---- rules: the pack, plus each group's own words --------------------------
  const baseRules = opts.rules;
  const wordsKey = (chatId: number): string => `custom_words:${chatId}`;
  const customWordsOf = (chatId: number): string[] => JSON.parse(store.getMeta(wordsKey(chatId)) ?? '[]') as string[];
  const ruleCache = new Map<number, CompiledRule[]>();
  // Built-in words an admin switched off for one group (/skipword). The pack itself is not changed.
  const skipKey = (chatId: number): string => `skip_words:${chatId}`;
  const skippedOf = (chatId: number): string[] => JSON.parse(store.getMeta(skipKey(chatId)) ?? '[]') as string[];
  const rulesFor = (chatId: number): CompiledRule[] => {
    const hit = ruleCache.get(chatId);
    if (hit) return hit;
    const words = customWordsOf(chatId);
    const skipped = skippedOf(chatId);
    let base = baseRules;
    if (skipped.length > 0) {
      try {
        base = pruneRules(baseRules, new Set(skipped));
      } catch (e) {
        safeLog('skip_words_failed', { error: redact(String((e as Error).message), opts.botToken) });
      }
    }
    const rules = words.length > 0 ? [...base, customWordsRule(words)] : base;
    ruleCache.set(chatId, rules);
    return rules;
  };
  const env = createEnv({
    t,
    store,
    rules: [],
    allowDomains: opts.allowDomains,
    allowUserIds: new Set(opts.allowUserIds),
    defaults: { ...opts.defaults, journalChatId: opts.journalChatId },
    now,
  });
  env.rules = baseRules;
  env.rulesFor = rulesFor;
  // Local classifier, trained only from admin decisions. Stored as counts, never as text.
  const model = NaiveBayes.fromJSON(store.getMeta('classifier'));
  env.classifier = model;
  const learn = (text: string | undefined, label: Label): void => {
    if (!text || text.trim().length === 0) return;
    model.learn(text, label);
    store.putMeta('classifier', model.toJSON());
    safeLog('classifier_learned', { label, counts: model.counts() });
  };
  env.allowUserIds.add(me.id);
  // ACTIVE_CHAT_IDS only switches these chats to active. Settings already in the store (the journal
  // chat the admin picked, language, strictness) are kept; a restart must not reset them.
  for (const chatId of opts.activeChatIds) {
    const current = store.getChat(chatId);
    store.putChat(current ? { ...current, mode: 'active' } : { chatId, ...opts.defaults, journalChatId: opts.journalChatId, mode: 'active' });
  }

  // ---- owner and claim code ---------------------------------------------------
  if (opts.ownerId !== undefined && opts.ownerId !== null && store.getMeta('owner_id') === undefined) {
    store.putMeta('owner_id', String(opts.ownerId));
  }
  let claimCode: string | null = null;
  if (store.getMeta('owner_id') === undefined) {
    claimCode = randomBytes(4).toString('hex');
    safeLog('claim_code', { code: claimCode, hint: 'send /claim <code> in private chat with the bot' });
  }
  const ownerId = (): number | null => {
    const v = store.getMeta('owner_id');
    return v === undefined ? null : Number(v);
  };

  // ---- journal per group -------------------------------------------------------
  const journalFor = (chatId: number): number | null => store.getChat(chatId)?.journalChatId ?? opts.journalChatId;

  const port = telegramPort(bot.api);

  const ai = opts.ai ? new AiJudge({ endpoint: opts.ai.endpoint, model: opts.ai.model, timeoutMs: opts.ai.timeoutMs }) : null;
  const admin = createAdmin({
    store,
    username: me.username,
    ownerId,
    setOwner: (id) => store.putMeta('owner_id', String(id)),
    claimCode,
    setCustomWords: (chatId, words) => {
      store.putMeta(wordsKey(chatId), JSON.stringify(words));
      ruleCache.delete(chatId);
    },
    customWords: (chatId) => customWordsOf(chatId),
    judge: (text: string, level: Level, chatId: number | null) =>
      evaluate({ text, level }, chatId === null ? baseRules : rulesFor(chatId), { allowDomains: opts.allowDomains, classifier: model }),
    journalFor,
  });

  // Background work: journal lines, notices, admin-list refreshes. It never holds up moderation
  // or the polling loop (a flood wait here must not stall every other group).
  const background = new Set<Promise<void>>();
  function later(work: Promise<void>): void {
    const tracked: Promise<void> = work
      .catch((e) => safeLog('background_failed', { error: redact(String((e as Error).message), opts.botToken) }))
      .finally(() => background.delete(tracked));
    background.add(tracked);
  }
  // Moderation runs in a queue per chat: in order within a chat, independent across chats.
  const chatQueue = new ChatQueue((e) => safeLog('chat_queue_failed', { error: redact(String((e as Error).message), opts.botToken) }));
  const drain = async (): Promise<void> => {
    while (background.size > 0) await Promise.all([...background]);
  };

  // Admin list. Served from cache at once, even when old; an old list is refreshed in the
  // background. Only a chat we have never seen waits for the first read. If that read fails the
  // message is skipped (fail-open): we do not delete something that may come from an admin.
  const admins = new Map<number, { at: number; ids: Set<number> }>();
  const refreshing = new Set<number>();
  async function readAdmins(chatId: number): Promise<Set<number> | null> {
    try {
      const list = await bot.api.getChatAdministrators(chatId);
      const ids = new Set(list.map((m) => m.user.id));
      admins.set(chatId, { at: now(), ids });
      return ids;
    } catch (e) {
      safeLog('admin_list_failed', { chatId, error: redact(String((e as Error).message), opts.botToken) });
      return null;
    }
  }
  async function adminIds(chatId: number): Promise<Set<number> | null> {
    const hit = admins.get(chatId);
    if (hit) {
      if (now() - hit.at >= ADMIN_CACHE_MS && !refreshing.has(chatId)) {
        refreshing.add(chatId);
        later(readAdmins(chatId).then(() => undefined).finally(() => refreshing.delete(chatId)));
      }
      return hit.ids;
    }
    return readAdmins(chatId);
  }
  // Warm the cache for the chats that are already active, so their first message is not slowed down.
  for (const chatId of opts.activeChatIds) later(readAdmins(chatId).then(() => undefined));

  // ---- the "/" menu in Telegram ---------------------------------------------------
  /** Tells Telegram which commands to show. Only when they changed, so a restart sends nothing. Never blocks the bot. */
  async function registerCommands(): Promise<void> {
    const menus = commandMenus(ownerLang(store) ?? 'en');
    const mark = createHash('sha256').update(JSON.stringify(menus)).digest('hex');
    if (store.getMeta('command_menu') === mark) return;
    try {
      for (const { scope, language_code, commands } of menus) {
        await bot.api.setMyCommands(commands, { scope: { type: scope }, ...(language_code ? { language_code } : {}) });
      }
      store.putMeta('command_menu', mark);
    } catch (e) {
      // Not saved as done: the next start tries again. The commands work without the menu.
      safeLog('command_menu_failed', { error: redact(String((e as Error).message), opts.botToken) });
    }
  }
  later(registerCommands());

  // Where the messages of one undo record are: the journal entry, its appeal, and the notice in the group.
  // Only ids are kept, never text. Used to take the buttons away once an admin has decided.
  type SentRef = { kind: 'journal' | 'notice'; chat: number; id: number };
  const sentKey = (undoId: string): string => `sent:${undoId}`;
  const sentFor = (undoId: string): SentRef[] => JSON.parse(store.getMeta(sentKey(undoId)) ?? '[]') as SentRef[];
  const onSent = (undoId: string, kind: SentRef['kind'], chat: number, id: number): void => {
    store.putMeta(sentKey(undoId), JSON.stringify([...sentFor(undoId), { kind, chat, id }]));
  };

  const execOpts = { journalFor, now, sleep, log: safeLog, t, onSent };

  /** Sends to the owner in private. Returns false if Telegram refused (for example: the owner never pressed Start). */
  async function sendPanel(userId: number, replies: AdminOutcome['replies']): Promise<boolean> {
    let all = true;
    for (const r of replies) {
      try {
        await bot.api.sendMessage(userId, r.text, {
          link_preview_options: { is_disabled: true },
          reply_markup: r.keyboard ? { inline_keyboard: toKeyboard(r.keyboard) } : undefined,
        });
      } catch (e) {
        all = false;
        safeLog('panel_send_failed', { error: redact(String((e as Error).message), opts.botToken) });
      }
    }
    return all;
  }

  // ---- group messages -------------------------------------------------------------
  async function secondOpinion(chatId: number, userId: number, messageId: number, text: string): Promise<void> {
    if (!ai) return;
    const settings = store.getChat(chatId);
    const level = levelOf(store.getUser(chatId, userId), settings?.newcomerMessages ?? 5);
    const verdict = await ai.judge({ text, rules: store.getMeta(`rules:${chatId}`) ?? '', level });
    const line = [
      `AI second opinion · chat ${chatId} · user ${userId} · msg ${messageId}`,
      `verdict: ${verdict.verdict} · rule: ${verdict.rule ?? '-'} · confidence: ${verdict.confidence.toFixed(2)} · source: ${verdict.source}`,
      `reason: ${verdict.reason || '-'}`,
      'nothing was done automatically',
    ].join('\n');
    await execute(port, [{ kind: 'journal', chatId, text: line }], execOpts);
  }

  /**
   * Checks what the bot can really do in a group and in its journal, and tells the owner the result.
   * "Done" is never claimed without this: a group can be set up and still not be acted on.
   */
  async function checkSetup(ownerId: number, chatId: number): Promise<void> {
    const lang = langOf(store, chatId);
    const group = titleOf(store, chatId);
    const lines: string[] = [];
    try {
      const m = (await bot.api.getChatMember(chatId, me.id)) as unknown as { status?: string; can_delete_messages?: boolean; can_restrict_members?: boolean };
      const isAdmin = m.status === 'administrator' || m.status === 'creator';
      const missing = [!isAdmin ? translate(lang, 'right.admin') : '', isAdmin && !m.can_delete_messages ? translate(lang, 'right.delete') : '', isAdmin && !m.can_restrict_members ? translate(lang, 'right.restrict') : ''].filter(Boolean);
      lines.push(missing.length === 0 ? translate(lang, 'check.rights_ok', { group }) : translate(lang, 'check.rights_missing', { group, missing: missing.join(', ') }));
    } catch (e) {
      lines.push(translate(lang, 'check.error', { reason: describeRefusal(e) }));
    }
    const journal = journalFor(chatId);
    if (journal === null) {
      lines.push(translate(lang, 'chat.journal_line', { journal: translate(lang, 'setup.journal_none') }));
    } else {
      try {
        const j = (await bot.api.getChatMember(journal, me.id)) as unknown as { status?: string };
        const inside = j.status === 'member' || j.status === 'administrator' || j.status === 'creator';
        const journalName = titleOf(store, journal);
        lines.push(inside ? translate(lang, 'check.journal_ok', { journal: journalName }) : translate(lang, 'check.journal_missing', { journal: journalName }));
      } catch (e) {
        lines.push(translate(lang, 'check.error', { reason: describeRefusal(e) }));
      }
    }
    await sendPanel(ownerId, [{ text: lines.join('\n') }]);
  }

  /** Keep the group's name, so the panel can show it instead of only the id. */
  function rememberTitle(chatId: number, title: string | undefined): void {
    if (title && store.getMeta(`title:${chatId}`) !== title) store.putMeta(`title:${chatId}`, title);
  }

  async function handleGroupMessage(raw: TgMessage, updateId: number, isEdit: boolean): Promise<void> {
    rememberTitle(raw.chat.id, raw.chat.title);
    // Owner commands come first, and do not need the admin list: a journal chat may not let the bot read it.
    // Replies go to the owner in private, so the group does not see them.
    const from = raw.from?.id;
    if (!isEdit && from !== undefined && from === ownerId() && isFresh(env, updateId)) {
      const typed = (raw.text ?? raw.caption ?? '').trim();
      // Telegram's group picker adds the bot and sends "/start setup" or "/start journal" to the chosen chat.
      const picked = parseCommand(typed, me.username) === 'start' ? typed.split(/\s+/)[1] : undefined;
      const cmd = picked === START_SETUP || picked === START_JOURNAL ? picked : parseCommand(typed, me.username);
      if (cmd === 'setup') {
        // Known means set up before: a record alone can come from the "bot was added" message a moment ago.
        const existed = managedChats(store).includes(raw.chat.id);
        addManaged(store, raw.chat.id);
        if (!existed) {
          if (!store.getChat(raw.chat.id)) store.putChat({ chatId: raw.chat.id, ...opts.defaults, journalChatId: opts.journalChatId });
          // Start in the language the owner picked, else that of their Telegram; the settings screen can change it.
          if (store.getMeta(`lang:${raw.chat.id}`) === undefined) {
            const telegram = (raw.from as { language_code?: string }).language_code?.startsWith('ru') ? 'ru' : 'en';
            store.putMeta(`lang:${raw.chat.id}`, ownerLang(store) ?? telegram);
          }
        }
        const link = `https://t.me/${me.username}?start=g${raw.chat.id}`;
        const chat = store.getChat(raw.chat.id)!;
        // A new group opens its settings at once, with the next step; one already set up gets its status.
        const replies = existed
          ? [{ text: t(raw.chat.id, 'setup.status', {
              group: titleOf(store, raw.chat.id),
              mode: t(raw.chat.id, chat.mode === 'active' ? 'setup.mode_active' : 'setup.mode_observe'),
              journal: chat.journalChatId === null ? t(raw.chat.id, 'setup.journal_none') : titleOf(store, chat.journalChatId),
              lang: langOf(store, raw.chat.id),
              link,
            }) }]
          : admin({ kind: 'button', userId: from, data: `g:${raw.chat.id}` }).replies;
        const delivered = await sendPanel(from, replies);
        if (!delivered) {
          // The owner has not pressed Start with the bot in private, so nothing could be delivered there.
          await execute(port, [{ kind: 'say', chatId: raw.chat.id, text: t(raw.chat.id, 'admin.dm_failed', { admin: from }) }], execOpts);
        }
        later(checkSetup(from, raw.chat.id));
        return;
      }
      if (cmd === 'journal') {
        const selected = Number(store.getMeta(`selected:${from}`) ?? NaN);
        await sendPanel(from, admin({ kind: 'journal_here', userId: from, chatId: raw.chat.id }).replies);
        if (Number.isFinite(selected)) later(checkSetup(from, selected));
        return;
      }
    }
    const ids = await adminIds(raw.chat.id);
    if (ids === null) return;
    const incoming = toIncoming(raw, { updateId, isEdit, adminIds: ids });
    const fresh = isFresh(env, updateId);
    // Telegram's own notes show the person's name: "X joined the group", "X was removed".
    const atDoor: Intent[] = [];
    if (fresh && !isEdit) {
      for (const u of raw.new_chat_members ?? []) atDoor.push(...checkJoin(env, joinOf(raw.chat, u, raw.from?.id, ids, raw.message_id)));
      const left = raw.left_chat_member;
      if (left && wasBannedAtDoor(env, raw.chat.id, left.id)) atDoor.push({ kind: 'delete', chatId: raw.chat.id, messageId: raw.message_id });
    }
    const intents: Intent[] = [...atDoor, ...processMessage(env, incoming)];
    if (ai && !isEdit && intents.some((i) => i.kind === 'journal' && i.grey)) {
      // Background: the message stays where it is, the newcomer stays muted, and the answer goes to the journal.
      later(secondOpinion(raw.chat.id, incoming.userId, raw.message_id, incoming.text));
    }
    if (fresh && !isEdit && incoming.text.trimStart().startsWith('/')) {
      const reply = raw.reply_to_message?.from ? { messageId: raw.reply_to_message.message_id, userId: raw.reply_to_message.from.id, isBot: raw.reply_to_message.from.is_bot === true, userName: displayName(raw.reply_to_message.from), text: raw.reply_to_message.text ?? raw.reply_to_message.caption } : undefined;
      // An admin's /spam on a message is a label: that message was spam.
      if (incoming.senderIsPrivileged && parseCommand(incoming.text, me.username) === 'spam') {
        learn(raw.reply_to_message?.text ?? raw.reply_to_message?.caption, 'spam');
      }
      intents.push(
        ...groupCommand(
          { chatId: raw.chat.id, fromId: incoming.userId, fromName: incoming.userName, isAdmin: incoming.senderIsPrivileged, text: incoming.text, reply, botUsername: me.username, messageId: raw.message_id },
          {
            store,
            t,
            rules: (chat) => store.getMeta(`rules:${chat}`),
            now,
            hasJournal: (chat) => journalFor(chat) !== null,
            customWords: customWordsOf,
            setCustomWords: (chat, words) => {
              store.putMeta(wordsKey(chat), JSON.stringify(words));
              ruleCache.delete(chat);
            },
            skipWords: (chat) => skippedOf(chat),
            setSkipWords: (chat, words) => {
              store.putMeta(skipKey(chat), JSON.stringify(words));
              ruleCache.delete(chat);
            },
            builtInWords: () => [...new Set(baseRules.flatMap((r) => wordsIn(r.file.pattern)))],
            wordList: (chat) => ({
              title: titleOf(store, chat),
              built: baseRules.map((r) => {
                const all = wordsIn(r.file.pattern);
                const off = new Set(skippedOf(chat));
                const shown = all.map((w) => (off.has(w) ? `${w} ${t(chat, 'words.off')}` : w)).join(', ');
                return `• ${ruleText(t, chat, r.id)}: ${shown || t(chat, 'words.pattern', { example: r.file.positives[0]?.text ?? r.id })}`;
              }),
              own: customWordsOf(chat),
            }),
          },
        ),
      );
    }
    dispatch(raw.chat.id, intents);
  }

  /**
   * Enforcement goes to this chat's queue: it does not block the polling loop, and a flood wait
   * here delays only this chat. Notes go to the background.
   */
  function dispatch(chatId: number, intents: Intent[]): void {
    const enforce = intents.filter(isEnforcement);
    const notes = intents.filter((i) => !isEnforcement(i));
    if (enforce.length > 0) later(chatQueue.enqueue(chatId, () => execute(port, enforce, execOpts)));
    if (notes.length > 0) later(execute(port, notes, execOpts));
  }

  /** Someone who came in. Bots, admins and people an admin added are left alone. */
  function joinOf(chat: { id: number; title?: string }, u: TgUser, addedBy: number | undefined, adminList: ReadonlySet<number>, noteId?: number): JoinEvent {
    const byAdmin = addedBy !== undefined && addedBy !== u.id && adminList.has(addedBy);
    return {
      chatId: chat.id,
      userId: u.id,
      userName: displayName(u),
      nameParts: namePartsOf(u),
      chatTitle: chat.title,
      noteId,
      exempt: u.is_bot === true || adminList.has(u.id) || byAdmin,
    };
  }

  /**
   * Someone the bot banned opens it in private: say so, and offer the appeal button. A bot cannot write first,
   * so this is the only way to reach them. Only automatic bans no admin has decided on, and only if Telegram
   * says the ban is still there. The word that was caught is not shown.
   */
  async function tellBanned(userId: number): Promise<boolean> {
    const seen = new Set<number>();
    const replies: AdminOutcome['replies'] = [];
    for (const rec of store.undoForUser(userId)) {
      if (!rec.actions.includes('ban') || seen.has(rec.chatId)) continue;
      seen.add(rec.chatId);
      try {
        if ((await bot.api.getChatMember(rec.chatId, userId)).status !== 'kicked') continue;
      } catch (e) {
        safeLog('ban_check_failed', { error: describeRefusal(e) });
        continue;
      }
      replies.push({
        text: t(rec.chatId, store.getMeta(byNameKey(rec.id)) === undefined ? 'ban.private' : 'ban.private_name', { group: titleOf(store, rec.chatId) }),
        keyboard: [[{ text: t(rec.chatId, 'btn.appeal'), data: `a:${rec.id}` }]],
      });
    }
    if (replies.length > 0) await sendPanel(userId, replies);
    return replies.length > 0;
  }

  // ---- private chat: admin panel ------------------------------------------------------
  async function handlePrivate(raw: TgMessage & { forward_origin?: { type: string; chat?: { id: number } }; forward_from_chat?: { id: number } }): Promise<void> {
    const userId = raw.from?.id;
    if (userId === undefined) return;
    let input: AdminInput;
    const fromChat = raw.forward_origin?.type === 'chat' ? raw.forward_origin.chat?.id : raw.forward_from_chat?.id;
    if (fromChat !== undefined) input = { kind: 'forward', userId, fromChatId: fromChat };
    else if (raw.text !== undefined) input = { kind: 'text', userId, text: raw.text };
    else return;
    if (input.kind === 'text' && /^\/start(\s|$)/.test(input.text.trim()) && userId !== ownerId() && (await tellBanned(userId))) return;
    const outcome = admin({ ...input, lang: (raw.from as { language_code?: string }).language_code });
    await sendPanel(raw.chat.id, outcome.replies);
  }

  bot.on('message', async (ctx) => {
    const raw = ctx.message as TgMessage & { migrate_to_chat_id?: number; migrate_from_chat_id?: number };
    if (raw.chat.type === 'private') {
      await handlePrivate(raw as never);
      return;
    }
    // Group -> supergroup: the old id sends migrate_to_chat_id, the new one migrate_from_chat_id.
    if (raw.migrate_to_chat_id !== undefined) {
      store.moveChat(raw.chat.id, raw.migrate_to_chat_id);
      moveChatSettings(store, raw.chat.id, raw.migrate_to_chat_id);
      ruleCache.clear();
      safeLog('chat_migrated', { from: raw.chat.id, to: raw.migrate_to_chat_id });
      return;
    }
    if (raw.migrate_from_chat_id !== undefined) {
      store.moveChat(raw.migrate_from_chat_id, raw.chat.id);
      moveChatSettings(store, raw.migrate_from_chat_id, raw.chat.id);
      ruleCache.clear();
      safeLog('chat_migrated', { from: raw.migrate_from_chat_id, to: raw.chat.id });
      return;
    }
    await handleGroupMessage(raw, ctx.update.update_id, false);
  });

  bot.on('edited_message', async (ctx) => {
    if (ctx.editedMessage.chat.type === 'private') return;
    await handleGroupMessage(ctx.editedMessage as TgMessage, ctx.update.update_id, true);
  });

  bot.on('chat_member', async (ctx) => {
    rememberTitle(ctx.chat.id, ctx.chat.title);
    const u = ctx.chatMember;
    const wasOut = u.old_chat_member.status === 'left' || u.old_chat_member.status === 'kicked';
    const isIn = u.new_chat_member.status === 'member' || u.new_chat_member.status === 'restricted';
    if (!wasOut || !isIn) return;
    onJoin(env, ctx.chat.id, u.new_chat_member.user.id);
    const ids = await adminIds(ctx.chat.id);
    // Fail-open: without the admin list nobody is judged by their name.
    if (ids !== null) dispatch(ctx.chat.id, checkJoin(env, joinOf(ctx.chat, u.new_chat_member.user, u.from.id, ids)));
  });

  // ---- buttons -----------------------------------------------------------------------------
  /** Set once the person has asked for a check; says where they asked, so they get the answer there. */
  const askedKey = (undoId: string): string => `asked:${undoId}`;

  /** A banned person who asked in private gets the decision in private. */
  function tellDecision(rec: UndoRecord, lifted: boolean): void {
    if (!rec.actions.includes('ban') || store.getMeta(askedKey(rec.id)) !== 'private') return;
    const text = t(rec.chatId, lifted ? 'ban.lifted' : 'ban.kept', { group: titleOf(store, rec.chatId) });
    later(sendPanel(rec.userId, [{ text }]).then(() => undefined));
  }

  /** The member's notice: "Why?" (anyone can ask) and "This is a mistake" (only the person it is about). */
  async function appealPress(cb: { id: string; from: { id: number; first_name?: string; last_name?: string; username?: string }; message?: { chat: { type?: string } } }, kind: 'w' | 'a', id: string): Promise<void> {
    const rec = store.getUndo(id);
    const lang = langOf(store, rec?.chatId ?? 0);
    const answer = async (text: string, alert = false): Promise<void> => {
      try {
        await bot.api.answerCallbackQuery(cb.id, { text, show_alert: alert });
      } catch (e) {
        safeLog('callback_answer_failed', { error: redact(String((e as Error).message), opts.botToken) });
      }
    };
    if (kind === 'w') {
      const why = store.getMeta(`why:${id}`);
      const names = why ? why.split(', ').map((r) => ruleText(t, rec?.chatId ?? 0, r)).join('; ') : '';
      return void (await answer(why ? translate(lang, 'group.why', { rules: names }) : translate(lang, 'cb.why_gone'), true));
    }
    if (!rec) return void (await answer(translate(lang, 'cb.expired'), true));
    if (cb.from.id !== rec.userId) return void (await answer(translate(lang, 'cb.only_target'), true));
    // One request per action: pressing again does not fill the journal.
    if (store.getMeta(askedKey(id)) !== undefined) return void (await answer(translate(lang, 'cb.appeal_again'), true));
    // Goes to the journal with the same undo buttons: the admins decide, the bot does not.
    const to = journalFor(rec.chatId);
    if (to === null) return void (await answer(translate(lang, 'cb.appeal_failed'), true));
    // The person pressing is the one the notice is about (checked above), so their name is the member's name.
    const name = displayName(cb.from) ?? '';
    const who = name ? `${name} (id ${rec.userId})` : `id ${rec.userId}`;
    // A reply to the journal entry: the admin sees the message text, and "undo" can read it from there.
    const entry = sentFor(id).find((r) => r.kind === 'journal' && r.chat === to);
    try {
      const sent = await port.sendMessage(to, t(rec.chatId, rec.messageId === 0 ? 'journal.appeal_name' : 'journal.appeal', { who, message: rec.messageId }), undoButtons(t, rec.chatId, id), entry?.id);
      if (typeof sent === 'number') onSent(id, 'journal', to, sent);
    } catch (e) {
      safeLog('appeal_failed', { error: describeRefusal(e) });
      return void (await answer(translate(lang, 'cb.appeal_failed'), true));
    }
    store.putMeta(askedKey(id), cb.message?.chat.type === 'private' ? 'private' : 'group');
    return void (await answer(translate(lang, 'cb.appeal_sent')));
  }

  type JournalMessage = { message_id: number; chat: { id: number }; text?: string; reply_to_message?: { message_id: number; text?: string } };

  /** The decision is made: every journal message about it loses its buttons, and says what was decided. */
  async function closeJournal(undoId: string, pressed: JournalMessage | undefined, status: string): Promise<void> {
    const targets = new Map<string, { chat: number; id: number; text?: string }>();
    const add = (chat: number, id: number, text?: string): void => {
      const key = `${chat}:${id}`;
      targets.set(key, { chat, id, text: text ?? targets.get(key)?.text });
    };
    for (const r of sentFor(undoId)) if (r.kind === 'journal') add(r.chat, r.id);
    if (pressed) {
      const parent = pressed.reply_to_message;
      if (parent && targets.has(`${pressed.chat.id}:${parent.message_id}`)) add(pressed.chat.id, parent.message_id, parent.text);
      add(pressed.chat.id, pressed.message_id, pressed.text);
    }
    for (const m of targets.values()) {
      try {
        if (m.text) await bot.api.editMessageText(m.chat, m.id, `${m.text}\n\n${status}`, { link_preview_options: { is_disabled: true } });
        else await bot.api.editMessageReplyMarkup(m.chat, m.id);
      } catch (e) {
        safeLog('journal_close_failed', { error: describeRefusal(e) });
      }
    }
  }

  async function undoPress(cb: { id: string; from: { id: number; first_name?: string; last_name?: string; username?: string }; message?: JournalMessage }, kind: 'u' | 'c', id: string): Promise<void> {
    const answer = async (text: string, alert = false): Promise<void> => {
      try {
        await bot.api.answerCallbackQuery(cb.id, { text, show_alert: alert });
      } catch (e) {
        safeLog('callback_answer_failed', { error: redact(String((e as Error).message), opts.botToken) });
      }
    };
    const rec = store.getUndo(id);
    if (!rec) {
      // Logged so that a real case can be traced: the record is gone (already used, or never saved).
      safeLog('undo_missing', { button: kind, id_prefix: id.slice(0, 3) });
      const here = cb.message?.chat.id;
      const group = managedChats(store).find((c) => journalFor(c) === here) ?? 0;
      await answer(translate(langOf(store, group), 'cb.already'), true);
      // A button that does nothing should not stay on the screen.
      const stale = cb.message;
      if (stale) {
        later(
          bot.api.editMessageReplyMarkup(stale.chat.id, stale.message_id).then(
            () => undefined,
            () => undefined,
          ),
        );
      }
      return;
    }
    const ids = await adminIds(rec.chatId);
    const lang = langOf(store, rec.chatId);
    if (ids === null || !ids.has(cb.from.id)) return void (await answer(translate(lang, 'cb.only_admins'), true));
    const admin = displayName(cb.from) ?? `id ${cb.from.id}`;
    // The admin's button is a label too: "keep" = the bot was right, "undo" = it was not.
    // On an appeal the text is in the entry it answers to.
    const entry = originalTextOf(cb.message) !== undefined ? cb.message : cb.message?.reply_to_message;
    const original = originalTextOf(entry);
    // A ban for the name says nothing about the text, so there is nothing to learn from it.
    const byName = store.getMeta(byNameKey(id)) !== undefined;
    if (kind === 'c') {
      if (!byName) learn(original, 'spam');
      store.deleteUndo(id);
      await answer(translate(lang, 'cb.noted'));
      tellDecision(rec, false);
      later(closeJournal(id, cb.message, translate(lang, 'journal.closed_keep', { admin })));
      return;
    }
    if (!byName) learn(original, 'ham');
    const done: string[] = [];
    try {
      if (rec.actions.includes('ban')) {
        await port.unbanMember(rec.chatId, rec.userId);
        // They come back through the group link: the same name must not get them banned again.
        store.putMeta(nameOkKey(rec.chatId, rec.userId), store.getMeta(byNameKey(id)) ?? NEXT_NAME);
        done.push(translate(lang, 'journal.done_ban'));
      }
      if (rec.actions.includes('mute')) {
        await port.unmuteMember(rec.chatId, rec.userId);
        done.push(translate(lang, 'journal.done_mute'));
      }
      if (rec.actions.includes('delete')) {
        if (original) {
          // Plain text. The name comes from the journal entry: the bot does not store names.
          const user = nameInJournal(entry) ?? rec.userId;
          await port.sendMessage(rec.chatId, `${translate(lang, 'group.restored', { user })}\n${original}`);
        }
        done.push(translate(lang, original ? 'journal.done_text' : 'journal.done_no_text'));
      }
    } catch (e) {
      safeLog('undo_failed', { error: redact(String((e as Error).message), opts.botToken) });
      return void (await answer(translate(lang, 'cb.undo_failed'), true));
    }
    store.deleteUndo(id);
    safeLog('undo_done', { chatId: rec.chatId, userId: rec.userId, actions: rec.actions });
    // Say exactly what was done; an alert if a part of it was not possible.
    const lost = rec.actions.includes('delete') && !original;
    await answer(lost ? `${done.join(', ')}.` : translate(lang, 'cb.undone'), lost);
    later(closeJournal(id, cb.message, translate(lang, 'journal.closed_undo', { admin, done: done.join(', ') })));
    tellDecision(rec, true);
    // The notice "your message was removed" is no longer true, so it goes too.
    for (const n of sentFor(id)) {
      if (n.kind === 'notice') later(port.deleteMessage(n.chat, n.id).catch((e) => safeLog('notice_delete_failed', { error: describeRefusal(e) })));
    }
  }

  bot.on('callback_query:data', async (ctx) => {
    const cb = ctx.callbackQuery;
    const data = cb.data ?? '';
    const undo = CALLBACK_RE.exec(data);
    if (undo) {
      if (undo[1] === 'w' || undo[1] === 'a') await appealPress(cb, undo[1], undo[2]!);
      else await undoPress(cb, undo[1] as 'u' | 'c', undo[2]!);
      return;
    }
    // Everything else belongs to the admin panel, which is private-chat only.
    const outcome = admin({ kind: 'button', userId: cb.from.id, data, lang: cb.from.language_code });
    if (data === 'a!') {
      const selected = Number(store.getMeta(`selected:${cb.from.id}`) ?? NaN);
      if (Number.isFinite(selected)) later(checkSetup(cb.from.id, selected));
    }
    // The owner picked the language: people whose Telegram is in neither language see the menu in it.
    if (data.startsWith('first:') && cb.from.id === ownerId()) later(registerCommands());
    if (outcome.answer) {
      try {
        await bot.api.answerCallbackQuery(cb.id, { text: outcome.answer.text, show_alert: outcome.answer.alert });
      } catch (e) {
        safeLog('callback_answer_failed', { error: redact(String((e as Error).message), opts.botToken) });
      }
    }
    if (outcome.replies.length > 0 && ctx.callbackQuery.message) {
      await sendPanel(ctx.callbackQuery.message.chat.id, outcome.replies);
    }
  });

  bot.catch((err) => {
    const e = err.error;
    safeLog('update_error', { error: redact(String(e instanceof Error ? e.message : e), opts.botToken) });
  });

  return { bot, env, botId: me.id, username: me.username, claimCode, drain };
}

/**
 * The deleted text, read back from the journal message. The journal line is
 * "Text: <message>" (in the group's language) and is the last part of the message (see pipeline.ts journalLine).
 */
export function originalTextOf(journalMessage: { text?: string } | undefined): string | undefined {
  const t = journalMessage?.text;
  if (!t) return undefined;
  // One label per language (journal.text in i18n.ts); older builds wrote "text: ...".
  const m = /\n(?:Text|text|Текст): /.exec(t);
  if (!m) return undefined;
  const text = t.slice(m.index + m[0].length);
  return text.length > 0 ? text : undefined;
}

/** The member's name as written in the journal entry ("User: Name (id 123), member"). */
export function nameInJournal(journalMessage: { text?: string } | undefined): string | undefined {
  return /\n(?:User|Участник): (.+) \(id \d+\), /.exec(journalMessage?.text ?? '')?.[1];
}
