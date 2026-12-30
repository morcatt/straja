<p align="center"><img src="docs/banner.en.jpg" width="100%" alt="Straja: anti-spam bot for Telegram groups. A black character shaped like a speech bubble holds a blue shield against a red message that says 300%"></p>

[Install](#install-about-10-minutes) · [Limits](#limits) · [Admin guide (Russian)](docs/ADMIN_GUIDE.ru.md) · [Русский](README.ru.md)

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

- A link from someone new: a short mute, and you decide.
- Obvious spam means: selling VPN and other goods, "write me in private", betting, "guaranteed profit". You can add your own words with `/kw word`.
- It understands Russian and English. Its messages are in Russian or English.
- **It deletes nothing at first.** It only reports what it would do, until you turn it on.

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

## A picture for your bot

Pick the one you like and save it: [shield](logo/shield.png) or [guard](logo/guard.png). Then send `/setuserpic` to @BotFather, choose your bot and send the picture.

<img src="logo/shield.png" width="140" alt="White shield with three dots on black"> <img src="logo/guard.png" width="140" alt="Black speech bubble with two blue eyes">

## Limits

- It reads text, captions and links. It does not read text inside pictures, voice messages, or the buttons under a post.
- A forwarded ad is treated as a message of the person who forwarded it, and only its text is checked.
- Messages written in the name of a channel are not checked.
- It can be wrong. That is why it starts by only watching.
- So far it has been tried in a small real group, not yet in a large one.

## Privacy

The text of messages is not saved on your server. A deleted message is shown only in your reports chat, so that you can check it and undo a mistake. The bot keeps numeric user IDs, counters, the names of your groups and your settings, in the `data` folder.

## Licence

Required Notice: Copyright 2026 morcatt (https://github.com/morcatt)

Free to use, change and share for any noncommercial purpose, under [PolyForm Noncommercial 1.0.0](LICENSE.md). Selling it is not allowed. The source is available, but this is not "open source" in the OSI sense.
