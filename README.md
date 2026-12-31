<p align="center"><img src="docs/banner.en.jpg" width="100%" alt="Straja: anti-spam bot for Telegram groups. A black character shaped like a speech bubble holds a blue shield against a red message that says 300%"></p>

[Install](#install-about-10-minutes) · [**What's next**](#whats-next) · [Commands](#commands) · [Limits](#limits) · [Admin guide (Russian)](docs/ADMIN_GUIDE.ru.md) · [Русский](README.ru.md)

You run the bot yourself, on your own computer, server or NAS. It removes spam, tells people why, and reports everything to a private chat that only you see.

## What it looks like

<p align="center">
<img src="docs/demo-group.en.png" width="400" alt="Example in a group: two people talk about an update, Straja tells Igor that his message was removed, with the buttons Why? and This is a mistake">
<img src="docs/demo-reports.en.png" width="400" alt="Example in the reports chat: spam deleted, member muted, with the reason, the text and the buttons Not spam: undo and Spam: keep it">
</p>

An example with made-up people; the replies and buttons are the bot's real texts.

## What it does

| Who writes obvious spam | What happens |
|---|---|
| Someone new in the group | The message is deleted, the person is banned |
| A regular member | The message is deleted, the person is muted for a few minutes and told why. The bot never bans a regular member on its own |
| An admin | Nothing |

- **It deletes nothing at first.** It only reports what it would do, until you turn it on.
- It understands Russian and English. Its messages are in Russian or English.

## How it decides

1. A new or edited message arrives. Messages from admins are not checked.
2. The bot compares the text, caption and links with its rules and with your own words.
3. It looks at who wrote it. Someone is new if they joined while the bot was there and have written fewer than 5 ordinary messages. Everyone who was in the group before counts as a regular member.
4. It acts as in the table above and sends you a report: who, where, why and what was written.
5. If there are too many removals and mutes within a few minutes, the bot stops deleting, goes back to only watching, and tells you.

## What it catches

| Kind of spam | Example | Someone new | A regular member |
|---|---|---|---|
| Selling VPN and proxies | "Best VPN deal today, promo code FAST50, dm me" | Ban | Mute |
| Free VPN ads | "Best VPN for your phone, free forever" | Ban | Mute |
| Promised daily pay | "Earn 200$ per day from your phone" | Ban | Mute |
| Promised percentages | "Earn 15% per week with us" | Ban | Mute |
| Guaranteed profit | "Guaranteed returns, invest today" | Ban | Mute |
| Casinos and betting | "Best casino bonus" | Ban | Mute |
| Porn ads | "Free porn, click here" | Ban | Mute |
| Your own words | `/kw word` | Ban | Mute |
| Calls to private chat about work or income | "PM me for details, legit income" | Ban | Nothing |
| Easy money | "Easy money from home" | Short mute, you decide | Nothing |
| A link with a call to click or join | "Join us: `https://example.com`" | Short mute, you decide | Nothing |

With a ban or a mute for obvious spam, the message is deleted. With a short mute where you decide, it stays in the group. Ordinary technical talk ("How do I set up VPN on Synology?") is left alone.

**Names are checked too.** As soon as someone joins, the bot looks at their name and @username:

- **Obvious ads** (porn, VPN for sale, casinos, words you added with `/kw`): the newcomer is banned and the "joined the group" note is deleted, so the name does not stay in the chat.
- **A link or a @channel in the name:** the bot only tells you.
- **A regular member** is never banned for a name; the bot tells you once.

A newcomer's name is checked again when they write, because it can be changed after joining.

## When it is wrong

- **You** press "Not spam: undo" under the report. The bot lifts the mute or ban and puts the text back in the group. After a ban, the person comes back on their own through the group link.
- **The member** sees two buttons under the notice: "Why?" and "This is a mistake". The second one asks you to check.
- **A banned newcomer** can open the bot in private, press Start and ask for a check.

## What's next

Straja is growing. Here is what is ready, what is being built now and what comes after.

**✅ Just added**

- **New rules, checked on 132,149 messages from a real group.** The old rules would have deleted 14 ordinary messages there. The new ones delete none of those 14.
- **New kinds of spam:** free VPN ads, VPN bots, "120 dollars a day" offers.
- **Names are checked at the door,** before the person writes anything.
- **A menu of commands** right in Telegram: type `/` and pick one.

**🔨 In progress**

- **Fresh spam, every few days.** Real ads that got past the rules become new rules.
- **The first numbered release,** with a clear list of changes for each update.

**🚀 Coming after that**

- **Known spammers stopped at the door.** Optional: the bot compares newcomers with a public list of spam accounts. The list is copied to your server, so your members' IDs are not sent anywhere.
- **The same ad from many accounts:** once you confirm an ad is spam, close copies of it are caught too.
- **Raids:** many accounts joining within a few minutes.
- **Spam inside pictures:** reading the text on an image.
- **Forwarded ads and posts written as a channel,** including the buttons under them.
- **A simple question at the entrance** for newcomers, before their first message.
- **A weekly summary:** what was removed, what was undone, what to adjust.

The order can change: real spam decides what is most urgent.

**Did an ad get through, or was a good message removed?** [Report it here](https://github.com/morcatt/straja/issues/new) and paste the text, without names or phone numbers. It helps make the next rules better.

## Install (about 10 minutes)

You need a computer, server or NAS that stays on, with [Docker](https://www.docker.com/products/docker-desktop/) running.

**1. Create a bot.** In Telegram open [@BotFather](https://t.me/BotFather), send `/newbot`, choose a name. You get a token: keep it private.

**2. Run this** in Terminal:

```sh
curl -L https://github.com/morcatt/straja/archive/refs/heads/main.tar.gz | tar xz
cd straja-main
./setup.sh
```

It asks for the language (Russian or English) and the token, then starts the bot. If Docker needs admin rights (many servers and NAS), use `sudo ./setup.sh`.

**3. Open the link** it shows and press **Start**. The bot guides you from there, with buttons:

1. Choose the language.
2. **Choose the group**: pick your group and confirm the rights.
3. **Choose the reports chat**: a new private group, only for you.
4. Read the reports for a few days, then press **Turn on: remove spam**.

More detail, updates and problems: [installation guide](docs/INSTALL.md). For group admins: [admin guide (Russian)](docs/ADMIN_GUIDE.ru.md).

## Commands

Commands are written in the group. The bot removes an admin's command from the group and answers in private. So each admin needs to open the bot once and press Start.

**No need to remember them:** type `/` in the group and Telegram shows the list. Members see only their two commands, admins see all of theirs. In private, `/help` shows everything on one screen.

**As a reply to someone's message (admins only)**

| Command | What happens |
|---|---|
| `/spam` | Delete the message and ban its author |
| `/warn` | Warn the author in the group |
| `/mute` | Stop them from writing for an hour |
| `/unmute` | Let them write again |
| `/ban` | Ban |
| `/unban` | Lift the ban |
| `/trust` | Trust the author: the bot does not delete their messages on its own, it only reports to you |

`/mute`, `/unmute`, `/ban` and `/unban` also take the id from a report: `/unmute 1234567890`.

**Words (admins only)**

| Command | What happens |
|---|---|
| `/kw word, another word` | Forbid words in this group |
| `/unkw word` | Remove a word you added |
| `/words` | Show all words, built-in and your own |
| `/skipword word` | Turn off a built-in word in this group |
| `/unskipword word` | Turn it back on |

**For everyone in the group**

| Command | What happens |
|---|---|
| `/rules` | Show the group's rules. A member sees the answer alone; when an admin sends it, everybody sees the rules |
| `/report` | As a reply to a message: ask the admins to check it. The command disappears from the group and only the person who reported sees the answer |

**For the owner of the bot**

| Command | What happens |
|---|---|
| `/start` | In private with the bot: open the menu with buttons |
| `/help` | In private with the bot: all commands on one screen. Works for every admin |
| `/setup` | In the group: connect it, if the button did not work |
| `/journal` | In the reports chat: connect it, if the button did not work |

## A picture for your bot

Pick the one you like and save it: [shield](logo/shield.png) or [guard](logo/guard.png). Then send `/setuserpic` to @BotFather, choose your bot and send the picture.

<img src="logo/shield.png" width="140" alt="White shield with three dots on black"> <img src="logo/guard.png" width="140" alt="Black speech bubble with two blue eyes">

## Limits

- It reads text, captions and links. It does not read text inside pictures, voice messages, or the buttons under a post.
- A forwarded ad is treated as a message of the person who forwarded it, and only its text is checked.
- Messages written in the name of a channel are not checked.
- It does not delete messages of other bots. If another bot greets a newcomer by name, that greeting stays.
- It can be wrong. That is why it starts by only watching.
- So far it has been tried in a small real group, not yet in a large one.

## Privacy

The text of messages is not saved on your server. A deleted message is shown only in your reports chat, so that you can check it and undo a mistake. The bot keeps numeric user IDs, counters, the names of your groups and your settings, in the `data` folder.

## Licence

Required Notice: Copyright 2026 morcatt (https://github.com/morcatt)

Free to use, change and share for any noncommercial purpose, under [PolyForm Noncommercial 1.0.0](LICENSE.md). Selling it is not allowed. The source is available, but this is not "open source" in the OSI sense.
