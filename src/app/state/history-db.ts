// src/app/state/history-db.service.ts
import { Injectable } from '@angular/core';
import { DBSchema, IDBPDatabase, openDB } from 'idb';
import type { Player, Snapshot } from './game.store';

/** A finished (or finished-for-now) game, kept for post-game stats. */
export type FinishedGame = {
  gameId: string;
  finishedAt: number;
  players: Player[];
  winners: number[];
  history: Snapshot[];
};

interface GameDb extends DBSchema {
  /** The live game's undo log: one small record per checkpoint. */
  checkpoints: {
    key: number;
    value: { seq?: number; gameId: string; snapshot: Snapshot };
    indexes: { 'by-game': string };
  };
  /** Completed games, read by the stats screens. */
  games: {
    key: string;
    value: FinishedGame;
    indexes: { 'by-finished': number };
  };
}

@Injectable({ providedIn: 'root' })
export class HistoryDb {
  private readonly db: Promise<IDBPDatabase<GameDb>> | null;

  /** Every operation is chained here so reads and writes run in the order they were called. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor() {
    this.db =
      typeof indexedDB === 'undefined'
        ? null
        : openDB<GameDb>('commander-tracker', 1, {
            upgrade(db) {
              const checkpoints = db.createObjectStore('checkpoints', {
                keyPath: 'seq',
                autoIncrement: true,
              });
              checkpoints.createIndex('by-game', 'gameId');

              const games = db.createObjectStore('games', { keyPath: 'gameId' });
              games.createIndex('by-finished', 'finishedAt');
            },
          });

    // Ask the browser not to evict our data under storage pressure
    if (typeof navigator !== 'undefined') {
      navigator.storage?.persist?.().catch(() => {});
    }
  }

  /** Serializes the operation behind earlier ones. Never rejects; failures are logged. */
  private run<T>(fallback: T, op: (db: IDBPDatabase<GameDb>) => Promise<T>): Promise<T> {
    const next = this.queue.then(async () => {
      if (!this.db) return fallback;
      try {
        return await op(await this.db);
      } catch (e) {
        console.warn('HistoryDb operation failed', e);
        return fallback;
      }
    });
    this.queue = next;
    return next;
  }

  /** Adds one checkpoint. Constant cost no matter how long the game is. */
  append(gameId: string, snapshot: Snapshot): Promise<void> {
    return this.run<void>(undefined, async (db) => {
      await db.add('checkpoints', { gameId, snapshot });
    });
  }

  /** Deletes the newest `count` checkpoints of a game (undo / undoTurn). */
  popLast(gameId: string, count = 1): Promise<void> {
    if (count <= 0) return Promise.resolve();
    return this.run<void>(undefined, async (db) => {
      const tx = db.transaction('checkpoints', 'readwrite');
      let cursor = await tx.store.index('by-game').openCursor(IDBKeyRange.only(gameId), 'prev');
      for (let i = 0; cursor && i < count; i++) {
        await cursor.delete();
        cursor = await cursor.continue();
      }
      await tx.done;
    });
  }

  /** All checkpoints of a game, oldest first. */
  load(gameId: string): Promise<Snapshot[]> {
    return this.run<Snapshot[]>([], async (db) =>
      (await db.getAllFromIndex('checkpoints', 'by-game', gameId)).map((r) => r.snapshot),
    );
  }

  /** Empties the live log. Finished games are untouched. */
  clearCheckpoints(): Promise<void> {
    return this.run<void>(undefined, async (db) => {
      await db.clear('checkpoints');
    });
  }

  /** Insert or overwrite by gameId, so calling it again (e.g. once winners are known) is safe. */
  saveGame(game: FinishedGame): Promise<void> {
    return this.run<void>(undefined, async (db) => {
      await db.put('games', game);
    });
  }

  /** Newest first. */
  listGames(): Promise<FinishedGame[]> {
    return this.run<FinishedGame[]>([], async (db) =>
      (await db.getAllFromIndex('games', 'by-finished')).reverse(),
    );
  }
}
