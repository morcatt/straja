# Installing Straja: details

The short way is in the [README](../README.md): create a bot, run `./setup.sh`, open the link. This page is for everything else.

## On a Mac, without Terminal

After you download the project, double-click `Straja.command`. If macOS refuses to open it because it was downloaded from the internet, use Terminal: go to the project folder and run `./setup.sh`.

## On a server or NAS

Connect over SSH, then run the same three commands from the README. If Docker answers only to an administrator, use `sudo ./setup.sh`. You need Docker with the `docker compose` command.

## If the group button does not work

1. Add the bot to your group and make it an admin with two rights: **delete messages** and **ban users**.
2. Write `/setup` in the group. The bot answers you in private.
3. Create a private group for the reports, add the bot, and write `/journal@your_bot_name` in it.

## Everyday commands

Run them in the project folder (with `sudo` if you installed that way).

| What | Command |
|---|---|
| Stop | `docker compose down` |
| Start again | `docker compose up -d` |
| See the log | `docker compose logs -f straja` |
| Check the token and the folders | `docker compose run --rm straja doctor` |

To update, go to the folder that contains `straja-main` and run the three commands from the README again. Your token and settings stay.

Never run two copies of the bot with the same token: Telegram gives messages to only one of them.

## Your data

Everything is in two places in the project folder: `.env` (the token) and `data` (settings and counters). For a backup, stop the bot and copy both. Keep the copy private: whoever has the token controls the bot.

## If something goes wrong

| What you see | What to do |
|---|---|
| The setup says Telegram did not accept the token | Copy the token again from @BotFather, run `./setup.sh`, type `n` at the first question |
| The bot deletes nothing | It is still only watching: press **Turn on: remove spam** in its settings. If it is on, check that it may delete messages |
| The bot does not react to admins | Correct: admins are never checked. Test with another account |
| The link says the code is not right | The bot was restarted. Run `./setup.sh` again and open the new link |
| `unhealthy` in Docker | Read the log: `docker compose logs straja` |

## Without Docker

With Node.js 22 or newer: copy `.env.example` to `.env`, put the token after `BOT_TOKEN=`, then

```sh
npm ci && npm run build
node dist/main.js
```

The first start prints a code. Send the bot `/claim <code>` in private: you become the owner.

## Optional: a second opinion from a language model

Off by default. With `AI_ENDPOINT` and `AI_MODEL` in `.env`, the bot asks a model about unclear messages and adds its answer to the report. It never deletes, mutes or bans because of it. If the model is not on your own network, message text leaves your server, so the bot also asks for `AI_CLOUD_ACK=yes`. The one small model tried so far (qwen2.5:1.5b) called almost every normal message a violation, so we do not recommend it.
