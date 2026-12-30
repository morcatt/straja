// One queue per chat (D35). Work for the same chat runs in order; different chats never wait for
// each other. A flood wait in one group therefore delays only that group.

export class ChatQueue {
  private readonly tails = new Map<number, Promise<void>>();

  constructor(private readonly onError: (e: unknown) => void = () => {}) {}

  /** Runs `work` after the previous work for `chatId`. Never rejects; errors go to onError. */
  enqueue(chatId: number, work: () => Promise<void>): Promise<void> {
    const prev = this.tails.get(chatId) ?? Promise.resolve();
    const next: Promise<void> = prev
      .then(work)
      .catch((e) => this.onError(e))
      .finally(() => {
        if (this.tails.get(chatId) === next) this.tails.delete(chatId);
      });
    this.tails.set(chatId, next);
    return next;
  }

  /** Number of chats with work waiting or running. */
  get busy(): number {
    return this.tails.size;
  }
}
