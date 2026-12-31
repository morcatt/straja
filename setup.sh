#!/bin/sh
# Straja: one-step setup for people who are not technical.
# It checks Docker, asks for the bot token (the typing is hidden), starts the bot,
# and gives the link for the next step. Run it from the project folder:  ./setup.sh
# The first question is the language: Russian or English.

set -eu
cd "$(dirname "$0")"

trap 'stty echo 2>/dev/null || true' EXIT INT TERM

# 0. Language. Asked, not guessed: a NAS reports English whatever its owner speaks.
lang=""
while [ -z "$lang" ]; do
  printf '\nВыберите язык / Choose a language\n  1 - Русский\n  2 - English\n> '
  if ! read -r answer; then lang=en; break; fi
  case "$answer" in
    1|ru|RU) lang=ru ;;
    2|en|EN) lang=en ;;
  esac
done

# say "English" "Russian"
say() {
  if [ "$lang" = ru ]; then printf '%s\n' "${2:-$1}"; else printf '%s\n' "$1"; fi
}
line() { printf '\n'; }

line
say "Straja setup" "Установка Straja"
say "============"

# 1. Docker must be installed and running.
# Synology keeps it in /usr/local/bin, which is not searched when this is started directly through ssh.
PATH="$PATH:/usr/local/bin"
export PATH
if ! command -v docker >/dev/null 2>&1; then
  line
  say "Docker is not installed." "Docker не установлен."
  say "Install Docker Desktop from https://www.docker.com/products/docker-desktop/" \
      "Установите Docker Desktop: https://www.docker.com/products/docker-desktop/"
  say "Open it once, wait until it says it is running, then run this again." \
      "Откройте его, дождитесь запуска и запустите эту установку ещё раз."
  exit 1
fi
if ! docker info >/dev/null 2>&1; then
  line
  say "Docker does not answer." "Docker не отвечает."
  say "On a computer: open Docker Desktop, wait until it is running, then run this again." \
      "На компьютере: откройте Docker Desktop, дождитесь запуска и запустите установку ещё раз."
  say "On a server or NAS: run  sudo ./setup.sh" \
      "На сервере или NAS: запустите  sudo ./setup.sh"
  exit 1
fi
if ! docker compose version >/dev/null 2>&1; then
  line
  say "This Docker has no \"docker compose\" command. Update Docker, then run this again." \
      "В этом Docker нет команды «docker compose». Обновите Docker и запустите установку ещё раз."
  exit 1
fi

# 2. Bot token. Keep the one already saved, or ask for a new one.
umask 077
need_token=1
if [ -f .env ] && grep -q '^BOT_TOKEN=.' .env; then
  say "A bot token is already saved. Press Enter to keep it, or type n to enter another one." \
      "Токен бота уже сохранён. Нажмите Enter, чтобы оставить его, или введите n, чтобы указать другой."
  read -r keep || keep=""
  case "$keep" in
    n|N|no|NO) ;;
    *) need_token=0 ;;
  esac
fi

if [ "$need_token" = 1 ]; then
  line
  say "1) In Telegram open @BotFather, send /newbot and follow the steps." \
      "1) В Telegram откройте @BotFather, отправьте /newbot и следуйте шагам."
  say "2) BotFather gives you a token that looks like 123456789:AAE..." \
      "2) BotFather даст вам токен, похожий на 123456789:AAE..."
  say "3) Paste it below and press Enter. You will not see it while you paste." \
      "3) Вставьте его ниже и нажмите Enter. При вставке он не будет виден."
  line
  stty -echo 2>/dev/null || true
  read -r token || token=""
  stty echo 2>/dev/null || true
  token=$(printf '%s' "$token" | tr -d ' \r\n\t')

  if ! printf '%s' "$token" | grep -Eq '^[0-9]+:[A-Za-z0-9_-]{20,}$'; then
    say "This does not look like a bot token. Nothing was saved. Run this again and paste the whole token." \
        "Это не похоже на токен бота. Ничего не сохранено. Запустите установку ещё раз и вставьте токен целиком."
    exit 1
  fi

  # Keep the other settings in .env; replace only the BOT_TOKEN line.
  if [ -f .env ]; then base=$(cat .env); else base=$(cat .env.example); fi
  rest=$(printf '%s\n' "$base" | grep -v '^BOT_TOKEN=' || true)
  printf '%s\nBOT_TOKEN=%s\n' "$rest" "$token" > .env
  say "The token is saved on this computer, in the file .env." "Токен сохранён на этом компьютере, в файле .env."
fi
chmod 600 .env

# The bot must be able to write in ./data. On Linux the folder keeps its real owner inside the container,
# so the container runs as that owner. Started with sudo, the folder goes to the image's own user instead.
mkdir -p data
chmod 700 data
if [ "$(uname -s)" = Linux ]; then
  if [ "$(id -u)" = 0 ]; then
    uid=1000; gid=1000
    chown -R 1000:1000 data
  else
    uid=$(id -u); gid=$(id -g)
  fi
  rest=$(grep -v -e '^STRAJA_UID=' -e '^STRAJA_GID=' .env)
  printf '%s\nSTRAJA_UID=%s\nSTRAJA_GID=%s\n' "$rest" "$uid" "$gid" > .env
fi

# 3. Build and start the bot in the background. A fresh container, so the log below is only about this start.
line
say "Starting the bot. The first start can take a few minutes." "Запускаю бота. Первый запуск может занять несколько минут."
docker compose up -d --build --force-recreate

# 4. Wait for the bot to log in to Telegram, then read the claim code.
line
say "Waiting for the bot to connect to Telegram..." "Жду, пока бот подключится к Telegram..."
started=0
logs=""
i=0
while [ "$i" -lt 60 ]; do
  logs=$(docker compose logs --no-color straja 2>/dev/null || true)
  if printf '%s' "$logs" | grep -q '"event":"started"'; then
    started=1
    break
  fi
  if printf '%s' "$logs" | grep -q -e '401: Unauthorized' -e 'invalid configuration'; then break; fi
  # The same fatal error three times: waiting longer will not help.
  if [ "$(printf '%s\n' "$logs" | grep -c 'fatal: ')" -ge 3 ]; then break; fi
  sleep 2
  i=$((i + 1))
done

if [ "$started" = 0 ]; then
  line
  if printf '%s' "$logs" | grep -q '401: Unauthorized'; then
    docker compose down >/dev/null 2>&1 || true
    say "Telegram did not accept the token. Copy it again from @BotFather, run this again and type n at the first question." \
        "Telegram не принял токен. Скопируйте его ещё раз из @BotFather, запустите установку снова и введите n на первый вопрос."
  else
    say "The bot did not start. The last lines of its log:" "Бот не запустился. Последние строки его журнала:"
    docker compose logs --no-color --tail 20 straja || true
  fi
  exit 1
fi

bot=$(printf '%s\n' "$logs" | grep '"event":"started"' | tail -1 | sed -n 's/.*"bot":"\([^"]*\)".*/\1/p')
code=$(printf '%s\n' "$logs" | grep '"event":"claim_code"' | tail -1 | sed -n 's/.*"code":"\([^"]*\)".*/\1/p')

line
say "The bot is running: @${bot}" "Бот работает: @${bot}"
line
if [ -n "$code" ]; then
  say "Last step: open this link and press Start. The bot will guide you from there." \
      "Последний шаг: откройте эту ссылку и нажмите «Старт». Дальше бот подскажет сам."
  line
  say "    https://t.me/${bot}?start=${code}"
  line
  say "Do not send this link to anyone: whoever opens it first becomes the owner of the bot." \
      "Никому не отправляйте эту ссылку: кто откроет её первым, тот станет владельцем бота."
else
  say "It already has an owner. Settings: https://t.me/${bot}" "Владелец у него уже есть. Настройки: https://t.me/${bot}"
fi
line
# Installed with sudo: the everyday commands need it too.
sudo=""
if [ -n "${SUDO_USER:-}" ]; then sudo="sudo "; fi
say "To stop the bot:   ${sudo}docker compose down" "Остановить бота:   ${sudo}docker compose down"
say "To start it again: ${sudo}docker compose up -d" "Запустить снова:   ${sudo}docker compose up -d"
