// Entry point: long polling (PROMPT.md 5, option A). Thin: config, storage, start.
// The bot itself is built in src/app.ts.

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type Config, ConfigError, loadConfig } from './config.js';
import { loadRulePack } from './core/rules.js';
import { Bot } from 'grammy';
import { ALLOWED_UPDATES, createApp } from './app.js';
import { formatChecks, runDoctor } from './doctor.js';
import { openStore } from './bot/sqlite-store.js';

function log(event: string, data: Record<string, unknown> = {}): void {
  // One JSON line per event. Never include the token or message text here.
  process.stdout.write(JSON.stringify({ t: new Date().toISOString(), event, ...data }) + '\n');
}

async function main(): Promise<void> {
  // Read .env if present. Variables already set in the environment win.
  if (existsSync('.env')) process.loadEnvFile('.env');

  let config: Config;
  try {
    config = loadConfig(process.env);
  } catch (e) {
    if (e instanceof ConfigError) {
      process.stderr.write(e.message + '\n');
      process.exit(1);
    }
    throw e;
  }

  if (process.argv[2] === 'doctor') {
    const checks = await runDoctor({
      botToken: config.botToken,
      activeChatIds: config.activeChatIds,
      journalChatId: config.journalChatId,
      dataDir: config.dataDir,
      rulePackPath: config.rulePackPath,
    });
    process.stdout.write(formatChecks(checks) + '\n');
    process.exit(checks.every((c) => c.ok) ? 0 : 1);
  }

  const pack = loadRulePack(JSON.parse(readFileSync(config.rulePackPath, 'utf8')));
  // Check the token before touching the disk: a wrong token must not create a database.
  await new Bot(config.botToken).init();
  const store = openStore(join(config.dataDir, 'straja.db'), { backupBeforeMigrate: true });

  // Heartbeat for the container healthcheck: the file's mtime is refreshed every minute.
  const heartbeat = join(config.dataDir, 'heartbeat');
  const beat = (): void => writeFileSync(heartbeat, new Date().toISOString());
  beat();
  const beatTimer = setInterval(beat, 60_000);
  beatTimer.unref();

  const app = await createApp({
    botToken: config.botToken,
    store,
    rules: pack.rules,
    journalChatId: config.journalChatId,
    ownerId: config.ownerId,
    ai: config.ai,
    allowUserIds: config.allowUserIds,
    allowDomains: config.allowDomains,
    activeChatIds: config.activeChatIds,
    defaults: { mode: 'observe', newcomerMessages: 5, muteSecondsShort: 600 },
    log,
  });

  const stop = (): void => {
    log('stopping');
    void app.bot.stop();
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);

  log('started', { bot: app.username, rules: pack.rules.length });
  try {
    await app.bot.start({ allowed_updates: [...ALLOWED_UPDATES] });
  } finally {
    clearInterval(beatTimer);
    // Let queued journal lines and notices go out before the database closes.
    await app.drain();
    store.close();
    log('stopped');
  }
}

main().catch((e) => {
  process.stderr.write(`fatal: ${String((e as Error).message ?? e)}\n`);
  process.exit(1);
});
