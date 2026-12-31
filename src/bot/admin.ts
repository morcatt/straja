// The admin panel, in private chat with the bot (PROMPT.md 4.5). Pure: it takes an input event
// and returns the replies to send. The app does the sending. Only the owner may use it.

import { type CompiledRule, type Level, compileRule } from '../core/rules.js';
import { normalize } from '../core/normalize.js';
import type { Verdict } from '../core/verdict.js';
import { LANGS, isLang, t, type Lang } from '../i18n.js';
import type { Store } from './store.js';
import type { ChatSettings } from './types.js';

/** `lang` is the language of the person's Telegram, used until a group with its own language is connected. */
export type AdminInput = AdminEvent & { lang?: string };

type AdminEvent =
  | { kind: 'text'; userId: number; text: string }
  | { kind: 'forward'; userId: number; fromChatId: number }
  /** The owner typed /journal in a chat (group or channel). */
  | { kind: 'journal_here'; userId: number; chatId: number }
  | { kind: 'button'; userId: number; data: string };

export type Keyboard = Array<Array<{ text: string; data: string } | { text: string; url: string }>>;

/** What the group picker sends to the chosen chat ("/start setup"), so that adding the bot is also setting it up. */
export const START_SETUP = 'setup';
export const START_JOURNAL = 'journal';

export interface AdminReply {
  text: string;
  keyboard?: Keyboard;
}

export interface AdminOutcome {
  replies: AdminReply[];
  /** Answer to a button press (shown as a toast or an alert). */
  answer?: { text: string; alert: boolean };
}

export interface AdminDeps {
  store: Store;
  /** Owner id, or null while nobody has claimed the bot. */
  ownerId(): number | null;
  setOwner(userId: number): void;
  /** One-time claim code, printed in the log. Null once there is an owner. */
  claimCode: string | null;
  /** The words one group has added, and replacing them. Each group has its own list. */
  setCustomWords(chatId: number, words: string[]): void;
  customWords(chatId: number): string[];
  /** Judge a text for a level, with a group's rules (or the pack alone when chatId is null). */
  judge(text: string, level: Level, chatId: number | null): Verdict;
  /** Journal chat effective for a group (its own, or the bot default). */
  journalFor(chatId: number): number | null;
  /** Current bot username for the group command suffix check. */
  username?: string;
}

const PRESETS = {
  relaxed: { newcomerMessages: 3, muteSecondsShort: 300 },
  balanced: { newcomerMessages: 5, muteSecondsShort: 600 },
  strict: { newcomerMessages: 10, muteSecondsShort: 1800 },
} as const;
type Preset = keyof typeof PRESETS;

interface State {
  chatId?: number;
  awaiting?: 'journal' | 'rules' | 'word' | 'test';
  words?: string[];
  /** The group the words are being added to. */
  wordChatId?: number;
}

const CHAT_PREFIX = 'g:';

/**
 * Every command people can write in a group. The one list behind what the bot accepts, Telegram's "/" menu
 * and the "Commands" screen. Descriptions are in i18n.ts as `cmd.<name>`.
 */
export const GROUP_COMMANDS = {
  /** Admins, as a reply to somebody's message. */
  reply: ['spam', 'warn', 'mute', 'unmute', 'ban', 'unban', 'trust'],
  /** Admins, about the words of the group. */
  words: ['kw', 'unkw', 'words', 'skipword', 'unskipword'],
  /** Everybody in the group. */
  everyone: ['report', 'rules'],
  /** Only the owner. Not in the "/" menu: the buttons do the same, these are for when a button did not work. */
  owner: ['setup', 'journal'],
} as const;
const NEEDS_WORD: ReadonlySet<string> = new Set(['kw', 'unkw', 'skipword', 'unskipword']);
const NEEDS_REPLY: ReadonlySet<string> = new Set([...GROUP_COMMANDS.reply, 'report']);
const WRITTEN_IN_GROUP: ReadonlySet<string> = new Set(Object.values(GROUP_COMMANDS).flat());

export interface CommandMenu {
  scope: 'all_private_chats' | 'all_group_chats' | 'all_chat_administrators';
  /** Absent: for everyone whose Telegram is in a language the bot does not speak. */
  language_code?: Lang;
  commands: Array<{ command: string; description: string }>;
}

/** What Telegram shows after "/": members see only their commands, admins see theirs too. */
export function commandMenus(fallback: Lang): CommandMenu[] {
  const forLang = (lang: Lang, language_code?: Lang): CommandMenu[] => {
    const list = (names: readonly string[]): CommandMenu['commands'] =>
      names.map((command) => {
        const what = t(lang, `cmd.${command}`);
        return { command, description: NEEDS_REPLY.has(command) ? t(lang, 'cmd.as_reply', { what }) : what };
      });
    const { reply, words, everyone } = GROUP_COMMANDS;
    const base = language_code === undefined ? {} : { language_code };
    return [
      { scope: 'all_private_chats', ...base, commands: list(['start', 'help']) },
      { scope: 'all_group_chats', ...base, commands: list(everyone) },
      { scope: 'all_chat_administrators', ...base, commands: list([...reply, ...words, ...everyone]) },
    ];
  };
  return [...forLang(fallback), ...LANGS.flatMap((lang) => forLang(lang, lang))];
}

export function langOf(store: Store, chatId: number): Lang {
  const v = store.getMeta(`lang:${chatId}`) ?? 'en';
  return isLang(v) ? v : 'en';
}

/** The language the owner picked at the first start, for the private menu and for new groups. */
export function ownerLang(store: Store): Lang | undefined {
  const v = store.getMeta('owner_lang');
  return v !== undefined && isLang(v) ? v : undefined;
}

/** Words a rule is tested with, to show the admin what the bot will catch (PROMPT 4.5). */
export function wordVariants(word: string): string[] {
  const w = word.trim().toLowerCase();
  const letters = [...w].filter((c) => c !== ' ');
  const candidates = [
    w,
    w.toUpperCase(),
    letters.join(' '),
    letters.join('.'),
    letters.join('-'),
    letters.join('_'),
  ];
  return [...new Set(candidates)];
}

/** Which of the variants a single-word rule catches. */
export function previewCatches(word: string): string[] {
  const rule: CompiledRule = compileRule({
    id: 'preview',
    title: 'preview',
    severity: 'clear',
    levels: ['new'],
    pattern: { type: 'words', words: [word] },
    positives: [{ text: word }],
    negatives: [{ text: 'x' }],
  });
  return wordVariants(word).filter((v) => rule.matches(normalize(v)));
}

export const MIN_WORD_LENGTH = 2;
export const MAX_WORD_LENGTH = 60;

/**
 * Words an admin typed in one go, separated by commas, semicolons or new lines. A phrase stays one entry.
 * `bad` holds what cannot be used: too short, too long, or nothing the bot can recognise in a message.
 */
export function parseWords(text: string): { good: string[]; bad: string[] } {
  const all = [...new Set(text.split(/[,;\n]+/).map((w) => w.trim().toLowerCase()).filter((w) => w !== ''))];
  const usable = (w: string): boolean => {
    if (w.length < MIN_WORD_LENGTH || w.length > MAX_WORD_LENGTH) return false;
    try {
      return previewCatches(w).length > 0;
    } catch {
      return false;
    }
  };
  const good = all.filter(usable);
  return { good, bad: all.filter((w) => !good.includes(w)) };
}

export function managedChats(store: Store): number[] {
  const raw = store.getMeta('managed_chats');
  return raw ? (JSON.parse(raw) as number[]) : [];
}

/** The group's name as Telegram shows it, saved whenever the bot sees the group. Falls back to the id. */
export function titleOf(store: Store, chatId: number): string {
  return store.getMeta(`title:${chatId}`) ?? String(chatId);
}

/** The group got a new id (it became a supergroup): everything kept under the old id moves along. */
export function moveChatSettings(store: Store, from: number, to: number): void {
  for (const kind of ['lang', 'preset', 'rules', 'title', 'custom_words', 'skip_words']) {
    const value = store.getMeta(`${kind}:${from}`);
    if (value !== undefined && store.getMeta(`${kind}:${to}`) === undefined) store.putMeta(`${kind}:${to}`, value);
  }
  const list = managedChats(store);
  if (list.includes(from)) store.putMeta('managed_chats', JSON.stringify([...new Set(list.map((id) => (id === from ? to : id)))]));
  const owner = store.getMeta('owner_id');
  if (owner !== undefined && store.getMeta(`selected:${owner}`) === String(from)) store.putMeta(`selected:${owner}`, String(to));
}

export function addManaged(store: Store, chatId: number): void {
  const list = managedChats(store);
  if (!list.includes(chatId)) {
    list.push(chatId);
    store.putMeta('managed_chats', JSON.stringify(list));
  }
}

function chatSettingsOrDefault(store: Store, chatId: number): ChatSettings {
  return store.getChat(chatId) ?? { chatId, mode: 'observe', journalChatId: null, newcomerMessages: 5, muteSecondsShort: 600 };
}

export function createAdmin(deps: AdminDeps): (input: AdminInput) => AdminOutcome {
  const states = new Map<number, State>();
  const stateOf = (userId: number): State => {
    let s = states.get(userId);
    if (!s) {
      s = {};
      states.set(userId, s);
    }
    // The group the owner picked is kept in the store: it survives a restart and a change of the group's id.
    const saved = deps.store.getMeta(`selected:${userId}`);
    if (saved !== undefined) s.chatId = Number(saved);
    return s;
  };
  const selectGroup = (userId: number, s: State, chatId: number): void => {
    s.chatId = chatId;
    deps.store.putMeta(`selected:${userId}`, String(chatId));
  };

  /** The panel speaks the language of the owner's group; before there is one, the language they picked, or that of their Telegram. */
  const panelLang = (userId: number, hint?: string): Lang => {
    const selected = stateOf(userId).chatId;
    const ids = [...(selected === undefined ? [] : [selected]), ...managedChats(deps.store)];
    const known = ids.find((id) => deps.store.getMeta(`lang:${id}`) !== undefined);
    if (known !== undefined) return langOf(deps.store, known);
    return ownerLang(deps.store) ?? (hint?.toLowerCase().startsWith('ru') ? 'ru' : 'en');
  };

  const journalName = (chatId: number): string | null => {
    const journal = deps.journalFor(chatId);
    return journal === null ? null : titleOf(deps.store, journal);
  };

  /** Opens Telegram's group picker. Without a bot name (tests) there is no link, only the written steps. */
  const pickGroup = (label: string, start: string, rights = ''): Keyboard =>
    deps.username ? [[{ text: label, url: `https://t.me/${deps.username}?startgroup=${start}${rights}` }]] : [];

  const howToConnect = (lang: Lang): AdminReply => ({
    text: t(lang, 'menu.forward_chat'),
    keyboard: pickGroup(t(lang, 'menu.pick_group'), START_SETUP, '&admin=delete_messages+restrict_members'),
  });

  /** The very first question. In both languages, because the answer is not known yet. */
  const askLanguage = (before: 'menu.claimed' | null = null): AdminReply => ({
    text: (['ru', 'en'] as const).map((l) => `${before === null ? '' : `${t(l, before)} `}${t(l, 'menu.pick_language')}`).join('\n\n'),
    keyboard: [[{ text: 'Русский', data: 'first:ru' }, { text: 'English', data: 'first:en' }]],
  });

  /** All commands, grouped by who can use them. The owner also sees their own. */
  const commandsScreen = (lang: Lang, isOwner: boolean): AdminReply => {
    const block = (title: string, names: readonly string[]): string =>
      [t(lang, title), ...names.map((n) => `/${n}${NEEDS_WORD.has(n) ? ` ${t(lang, 'help.word')}` : ''} — ${t(lang, `cmd.${n}`)}`)].join('\n');
    return {
      text: [
        t(lang, 'help.intro'),
        block('help.reply', GROUP_COMMANDS.reply),
        block('help.words', GROUP_COMMANDS.words),
        block('help.everyone', GROUP_COMMANDS.everyone),
        ...(isOwner ? [block('help.owner', GROUP_COMMANDS.owner)] : []),
      ].join('\n\n'),
      ...(isOwner ? { keyboard: [[{ text: t(lang, 'chat.back'), data: 'menu' }]] } : {}),
    };
  };

  /** What each group is doing now, then one button per thing the owner can do. */
  const menu = (lang: Lang): AdminReply => {
    const groups = managedChats(deps.store);
    const lines = groups.map((id) => {
      const group = titleOf(deps.store, id);
      if (chatSettingsOrDefault(deps.store, id).mode !== 'active') return t(lang, 'menu.group_observe', { group });
      const journal = journalName(id);
      return journal === null ? t(lang, 'menu.group_active_nojournal', { group }) : t(lang, 'menu.group_active', { group, journal });
    });
    const test = [{ text: t(lang, 'menu.test'), data: 't' }];
    if (groups.length === 0) {
      return {
        text: `${t(lang, 'menu.title')}\n\n${t(lang, 'menu.none')}`,
        keyboard: [[{ text: t(lang, 'menu.setup'), data: 'setup' }], test],
      };
    }
    return {
      text: `${t(lang, 'menu.title')}\n\n${lines.join('\n')}`,
      keyboard: [
        ...groups.map((id) => [{ text: t(lang, 'menu.open_group', { group: titleOf(deps.store, id) }), data: `${CHAT_PREFIX}${id}` }]),
        [{ text: t(lang, 'menu.words'), data: 'w' }],
        test,
        [{ text: t(lang, 'menu.setup_more'), data: 'setup' }],
        [{ text: t(lang, 'menu.commands'), data: 'help' }],
      ],
    };
  };

  const chatScreen = (chatId: number): AdminReply => {
    const lang = langOf(deps.store, chatId);
    const s = chatSettingsOrDefault(deps.store, chatId);
    const preset = (deps.store.getMeta(`preset:${chatId}`) ?? 'balanced') as Preset;
    const text = [
      t(lang, 'chat.title', { group: titleOf(deps.store, chatId) }),
      '',
      t(lang, s.mode === 'active' ? 'chat.mode_active' : 'chat.mode_observe'),
      t(lang, 'chat.journal_line', { journal: journalName(chatId) ?? t(lang, 'setup.journal_none') }),
      t(lang, 'chat.preset_line', { preset: t(lang, `preset.${preset}`), messages: s.newcomerMessages, minutes: Math.round(s.muteSecondsShort / 60) }),
      ...(journalName(chatId) === null ? ['', t(lang, 'next.journal')] : s.mode === 'active' ? [] : ['', t(lang, 'next.activate')]),
    ].join('\n');
    // The current choice is marked, so the buttons also show the state.
    const mark = (on: boolean, label: string): string => (on ? `✓ ${label}` : label);
    const keyboard: Keyboard = [
      ...(journalName(chatId) === null ? pickGroup(t(lang, 'next.pick_journal'), START_JOURNAL) : []),
      s.mode === 'active'
        ? [{ text: t(lang, 'chat.observe_button'), data: 'o' }]
        : [{ text: t(lang, 'chat.activate'), data: 'a' }],
      (['relaxed', 'balanced', 'strict'] as const).map((p) => ({ text: mark(p === preset, t(lang, `preset.${p}`)), data: `p:${p}` })),
      [
        { text: t(lang, 'chat.journal'), data: 'j' },
        { text: t(lang, 'chat.rules'), data: 'r' },
      ],
      [
        { text: mark(lang === 'en', 'English'), data: 'l:en' },
        { text: mark(lang === 'ru', 'Русский'), data: 'l:ru' },
      ],
      [{ text: t(lang, 'chat.back'), data: 'menu' }],
    ];
    return { text, keyboard };
  };

  const askWord = (s: State, chatId: number, lang: Lang): AdminReply => {
    s.wordChatId = chatId;
    s.awaiting = 'word';
    const words = deps.customWords(chatId).join(', ') || t(lang, 'group.words_none');
    return { text: t(lang, 'words.ask', { group: titleOf(deps.store, chatId), words }), keyboard: [[{ text: t(lang, 'chat.back'), data: 'menu' }]] };
  };

  /** What the bot would do with a text, with the words of the owner's group if there is one. */
  const testResult = (s: State, text: string, lang: Lang): AdminReply => {
    const groups = managedChats(deps.store);
    const chatId = s.chatId !== undefined && groups.includes(s.chatId) ? s.chatId : (groups[0] ?? null);
    const asNew = deps.judge(text, 'new', chatId);
    const asMember = deps.judge(text, 'member', chatId);
    const ids = [...new Set([...asNew.matches, ...asMember.matches].map((m) => m.ruleId))];
    const ruleName = (id: string): string => (t(lang, `rule.${id}`) === `rule.${id}` ? id : t(lang, `rule.${id}`));
    const lines = [
      t(lang, 'test.result', {
        newVerdict: t(lang, `test.do.${asNew.action}`),
        memberVerdict: t(lang, `test.do.${asMember.action}`),
        why: ids.map(ruleName).join('; ') || t(lang, 'test.none'),
      }),
    ];
    if (chatId !== null) {
      lines.push(t(lang, 'test.with_group', { group: titleOf(deps.store, chatId) }));
      if (chatSettingsOrDefault(deps.store, chatId).mode !== 'active') lines.push(t(lang, 'test.observe'));
    }
    return { text: lines.join('\n'), keyboard: [[{ text: t(lang, 'chat.back'), data: 'menu' }]] };
  };

  function handleText(userId: number, text: string, lang: Lang): AdminOutcome {
    const s = stateOf(userId);
    const trimmed = text.trim();
    // Link from "/setup" in the group: /start g<chatId> selects that group.
    const link = /^\/start\s+g(-?\d+)$/.exec(trimmed);
    if (link) {
      const chatId = Number(link[1]);
      if (!managedChats(deps.store).includes(chatId)) {
        return { replies: [howToConnect(lang), menu(lang)] };
      }
      selectGroup(userId, s, chatId);
      s.awaiting = undefined;
      return { replies: [chatScreen(chatId)] };
    }
    if (trimmed === '/start' || trimmed === '/menu') {
      if (ownerLang(deps.store) === undefined && managedChats(deps.store).length === 0) return { replies: [askLanguage()] };
      s.awaiting = undefined;
      return { replies: [menu(lang)] };
    }
    if (s.awaiting === 'rules' && s.chatId !== undefined) {
      deps.store.putMeta(`rules:${s.chatId}`, trimmed.slice(0, 4000));
      s.awaiting = undefined;
      return { replies: [{ text: t(langOf(deps.store, s.chatId), 'chat.rules_saved', { group: titleOf(deps.store, s.chatId) }) }, chatScreen(s.chatId)] };
    }
    if (s.awaiting === 'word') {
      if (s.wordChatId === undefined) return { replies: [{ text: t(lang, 'words.choose_group') }, menu(lang)] };
      const { good, bad } = parseWords(trimmed);
      s.awaiting = undefined;
      if (good.length === 0) return { replies: [{ text: t(lang, 'words.no_catch') }, menu(lang)] };
      s.words = good;
      const lines = [
        good.length === 1
          ? t(lang, 'words.preview', { word: good[0]!, variants: previewCatches(good[0]!).map((c) => `• ${c}`).join('\n') })
          : t(lang, 'words.preview_many', { words: good.map((w) => `• ${w}`).join('\n') }),
      ];
      if (bad.length > 0) lines.push(t(lang, 'group.kw_skipped', { words: bad.join(', ').slice(0, 300) }));
      return {
        replies: [
          {
            text: lines.join('\n\n').slice(0, 3500),
            keyboard: [[{ text: t(lang, good.length === 1 ? 'words.save' : 'words.save_many'), data: 'sw' }], [{ text: t(lang, 'chat.back'), data: 'menu' }]],
          },
        ],
      };
    }
    if (s.awaiting === 'test') return { replies: [testResult(s, trimmed, lang)] };
    return { replies: [menu(lang)] };
  }

  function handleForward(userId: number, fromChatId: number): AdminOutcome {
    const s = stateOf(userId);
    if (s.awaiting === 'journal' && s.chatId !== undefined) {
      deps.store.putChat({ ...chatSettingsOrDefault(deps.store, s.chatId), journalChatId: fromChatId });
      s.awaiting = undefined;
      return { replies: [{ text: journalSavedText(s.chatId, s.chatId) }, chatScreen(s.chatId)] };
    }
    // Any forwarded message from a group selects that group for setup.
    selectGroup(userId, s, fromChatId);
    s.awaiting = undefined;
    addManaged(deps.store, fromChatId);
    deps.store.putChat({ ...chatSettingsOrDefault(deps.store, fromChatId) });
    return { replies: [chatScreen(fromChatId)] };
  }

  function handleButton(userId: number, data: string, ui: Lang): AdminOutcome {
    const s = stateOf(userId);
    const expired = (): AdminOutcome => ({ replies: [], answer: { text: t(ui, 'cb.expired'), alert: true } });
    const ok = (replies: AdminReply[] = []): AdminOutcome => ({ replies, answer: { text: t(ui, 'cb.done'), alert: false } });

    if (data === 'menu') {
      s.awaiting = undefined;
      return ok([menu(ui)]);
    }
    const first = /^first:(en|ru)$/.exec(data);
    if (first) {
      deps.store.putMeta('owner_lang', first[1]!);
      return ok([howToConnect(first[1] as Lang)]);
    }
    if (data === 'setup') {
      s.awaiting = undefined;
      return ok([howToConnect(ui)]);
    }
    if (data === 'help') {
      s.awaiting = undefined;
      return ok([commandsScreen(ui, true)]);
    }
    if (data === 'groups') {
      const list = managedChats(deps.store);
      if (list.length === 0) return ok([howToConnect(ui)]);
      return ok([
        {
          text: t(ui, 'menu.your_groups'),
          keyboard: [...list.map((id) => [{ text: titleOf(deps.store, id), data: `${CHAT_PREFIX}${id}` }]), [{ text: t(ui, 'chat.back'), data: 'menu' }]],
        },
      ]);
    }
    if (data === 'w') {
      const list = managedChats(deps.store);
      if (list.length === 0) return ok([howToConnect(ui)]);
      s.awaiting = undefined;
      if (list.length === 1) return ok([askWord(s, list[0]!, ui)]);
      return ok([
        {
          text: t(ui, 'words.choose_group'),
          keyboard: [...list.map((id) => [{ text: titleOf(deps.store, id), data: `wg:${id}` }]), [{ text: t(ui, 'chat.back'), data: 'menu' }]],
        },
      ]);
    }
    if (data.startsWith('wg:')) {
      const chatId = Number(data.slice(3));
      if (!managedChats(deps.store).includes(chatId)) return expired();
      return ok([askWord(s, chatId, ui)]);
    }
    if (data === 't') {
      s.awaiting = 'test';
      return ok([{ text: t(ui, 'test.ask') }]);
    }
    if (data === 'sw') {
      if (!s.words || s.wordChatId === undefined) return expired();
      const added = s.words;
      const chatId = s.wordChatId;
      deps.setCustomWords(chatId, [...new Set([...deps.customWords(chatId), ...added])]);
      s.words = undefined;
      s.wordChatId = undefined;
      return ok([{ text: t(ui, 'group.kw_added', { group: titleOf(deps.store, chatId), words: added.join(', ').slice(0, 3000) }) }, menu(ui)]);
    }

    const g = /^g:(-?\d+)$/.exec(data);
    if (g) {
      const picked = Number(g[1]);
      selectGroup(userId, s, picked);
      s.awaiting = undefined;
      return ok([chatScreen(picked)]);
    }
    if (s.chatId === undefined) return expired();
    const chatId = s.chatId;
    const lang = langOf(deps.store, chatId);

    const lang2 = /^l:(en|ru)$/.exec(data);
    if (lang2) {
      deps.store.putMeta(`lang:${chatId}`, lang2[1]!);
      return ok([{ text: t(lang2[1] as Lang, 'chat.lang_saved', { group: titleOf(deps.store, chatId) }) }, chatScreen(chatId)]);
    }
    const preset = /^p:(relaxed|balanced|strict)$/.exec(data);
    if (preset) {
      const p = PRESETS[preset[1] as Preset];
      deps.store.putChat({ ...chatSettingsOrDefault(deps.store, chatId), ...p });
      deps.store.putMeta(`preset:${chatId}`, preset[1]!);
      return ok([{ text: t(lang, 'chat.preset_saved', { group: titleOf(deps.store, chatId) }) }, chatScreen(chatId)]);
    }
    if (data === 'j') {
      s.awaiting = 'journal';
      return ok([{
        text: t(lang, 'chat.forward_journal', { bot: deps.username ? `@${deps.username}` : '' }),
        keyboard: pickGroup(t(lang, 'next.pick_journal'), START_JOURNAL),
      }]);
    }
    if (data === 'r') {
      s.awaiting = 'rules';
      return ok([{ text: t(lang, 'chat.rules_ask') }]);
    }
    if (data === 'a') {
      if (deps.journalFor(chatId) === null) return ok([{ text: t(lang, 'chat.no_journal') }, chatScreen(chatId)]);
      return ok([
        {
          text: t(lang, 'chat.activate_confirm'),
          keyboard: [[{ text: t(lang, 'chat.activate_yes'), data: 'a!' }], [{ text: t(lang, 'chat.back'), data: `${CHAT_PREFIX}${chatId}` }]],
        },
      ]);
    }
    if (data === 'a!') {
      deps.store.putChat({ ...chatSettingsOrDefault(deps.store, chatId), mode: 'active' });
      return ok([{ text: t(lang, 'chat.activated', { group: titleOf(deps.store, chatId) }) }, chatScreen(chatId)]);
    }
    if (data === 'o') {
      // Back to observe mode: nothing is removed or muted; the journal says what would have happened.
      deps.store.putChat({ ...chatSettingsOrDefault(deps.store, chatId), mode: 'observe' });
      return ok([{ text: t(lang, 'chat.observed', { group: titleOf(deps.store, chatId) }) }, chatScreen(chatId)]);
    }
    if (data === 's') return ok([chatScreen(chatId)]);
    return expired();
  }

  /** What was saved, by name, so the owner can see it is the right group and the right journal. */
  const journalSavedText = (groupId: number, journalId: number): string =>
    t(langOf(deps.store, groupId), 'chat.journal_set', { group: titleOf(deps.store, groupId), journal: titleOf(deps.store, journalId) });

  /** `/journal` typed by the owner in a chat: that chat becomes the journal of the group the owner selected. */
  function journalHere(userId: number, chatId: number, lang: Lang): AdminOutcome {
    const s = stateOf(userId);
    if (s.chatId === undefined) return { replies: [{ text: t(lang, 'chat.journal_no_group') }] };
    // The journal is where the bot reports. In the group itself, friends would see the reports.
    if (chatId === s.chatId) return { replies: [{ text: t(lang, 'chat.journal_same') }] };
    deps.store.putChat({ ...chatSettingsOrDefault(deps.store, s.chatId), journalChatId: chatId });
    s.awaiting = undefined;
    return { replies: [{ text: journalSavedText(s.chatId, chatId) }, chatScreen(s.chatId)] };
  }

  return (input: AdminInput): AdminOutcome => {
    const lang = panelLang(input.userId, input.lang);
    // "/start" with nothing after it: who the bot is, for anyone who has never used it. The owner gets the menu.
    if (input.kind === 'text' && /^\/start\s*$/.test(input.text.trim()) && deps.ownerId() !== input.userId) {
      // Both languages: the bot does not know which one the reader uses.
      const claim = deps.ownerId() === null ? `\n\n${t(lang, 'menu.claim_needed')}` : '';
      return { replies: [{ text: `${t('en', 'welcome.intro')}\n\n${t('ru', 'welcome.intro')}${claim}` }] };
    }
    if (input.kind === 'text') {
      const typed = /^\/([a-z]+)$/i.exec(input.text.trim())?.[1]?.toLowerCase();
      if (typed === 'help') {
        const isOwner = deps.ownerId() === input.userId;
        if (isOwner) stateOf(input.userId).awaiting = undefined;
        return { replies: [commandsScreen(lang, isOwner)] };
      }
      // Tapped in the list above, or typed here by mistake: say where it works instead of doing nothing.
      if (typed !== undefined && WRITTEN_IN_GROUP.has(typed)) return { replies: [{ text: t(lang, 'help.in_group', { command: `/${typed}` }) }] };
    }
    if (input.kind === 'journal_here') {
      if (deps.ownerId() !== input.userId) return { replies: [{ text: t(lang, 'menu.not_owner') }] };
      return journalHere(input.userId, input.chatId, lang);
    }
    if (deps.ownerId() === null) {
      // No owner yet: only the claim command works.
      if (input.kind === 'text') {
        // "/start <code>" is what the link printed by setup.sh sends.
        const m = /^\/(?:claim|start)\s+(\S+)/.exec(input.text.trim());
        if (m) {
          if (deps.claimCode !== null && m[1] === deps.claimCode) {
            deps.setOwner(input.userId);
            return { replies: [askLanguage('menu.claimed')] };
          }
          return { replies: [{ text: t(lang, 'menu.bad_code') }] };
        }
        return { replies: [{ text: t(lang, 'menu.claim_needed') }] };
      }
      return { replies: [], answer: { text: t(lang, 'menu.claim_needed'), alert: true } };
    }
    if (input.userId !== deps.ownerId()) {
      if (input.kind === 'button') return { replies: [], answer: { text: t(lang, 'cb.only_owner'), alert: true } };
      return { replies: [{ text: t(lang, 'menu.not_owner') }] };
    }
    switch (input.kind) {
      case 'text':
        return handleText(input.userId, input.text, lang);
      case 'forward':
        return handleForward(input.userId, input.fromChatId);
      case 'button':
        return handleButton(input.userId, input.data, lang);
    }
  };
}
