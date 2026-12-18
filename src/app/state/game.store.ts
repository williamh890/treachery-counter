// src/app/state/game.store.ts
import { computed, effect, inject, signal, untracked } from '@angular/core';
import { Deck } from '@models/deck';
import {
  patchState,
  signalStore,
  withComputed,
  withHooks,
  withMethods,
  withProps,
  withState,
} from '@ngrx/signals';
import { withStorageSync } from './with-storage-sync';
import { GroupStore } from './group.store';
import { ProfileStore } from './profile.store';
import { HistoryDb } from './history-db';
import {
  ActionOptionsValue,
  ActionSubmission,
  DEFAULT_ACTION_OPTIONS,
} from '../game/player/action-selector/action-options/action-options.config';

const zeroDmg = (n: number): Record<number, number> =>
  Object.fromEntries(Array.from({ length: n }, (_, seat) => [seat, 0]));

/** The turn as a checkpoint stores it: how long it had run, not when it started. */
const turnSnapshot = (turn: Turn | null, now: number): Snapshot['turn'] =>
  turn && { seat: turn.seat, elapsedMs: Math.max(0, now - turn.startedAt) };

export type PlayerStatus = 'alive' | 'dead' | 'protected' | 'eliminated';
export type LayoutMode = 'classic' | 'rows';

export type PlayerInfo = {
  uid: string | null;
  name: string;
  deck: Deck | null;
  isGuest: boolean;
};

export type PlayerGameState = {
  status: PlayerStatus;
  life: number;
  infect: number;
  commanderDmg: Record<number, number>;
  partnerDmg: Record<number, number>;
};

export type Player = {
  id: number;

  info: PlayerInfo;
  state: PlayerGameState;
};

export type ActionSelect = {
  id: number;
  sourceSeat: number;
  targetSeat: number;
  protectSeats: number[];
};

/** The running turn: whose it is and when it began. */
export type Turn = { seat: number; startedAt: number };

/**
 * The game as it stood just before a user-level action: per-seat state (by seat index)
 * and whose turn it was, with how long that turn had run.
 * Drives undo, and is the game record for post-game stats.
 */
export type Snapshot = {
  states: PlayerGameState[];
  turn: { seat: number; elapsedMs: number } | null;
};

type GameState = {
  gameState: 'SETUP' | 'PLAY' | 'POST';
  layoutMode: LayoutMode;
  playerCount: number;
  startingLife: number;
  players: Player[];
  /** The group this game is played with; limits who can take a seat. */
  groupId: string | null;
  actionSelect: ActionSelect | null;
  actionOptions: ActionOptionsValue | null;
  turn: Turn | null;
  /** Ties the IndexedDB checkpoint log to this game. Persisted. */
  gameId: string | null;
};

/** Per-seat change an open action would cause. */
export type PreviewDelta = { life: number; infect: number };

const initialState: GameState = {
  gameState: 'SETUP',
  layoutMode: 'classic',
  playerCount: 4,
  startingLife: 40,
  players: [],
  groupId: null,
  actionSelect: null,
  actionOptions: null,
  turn: null,
  gameId: null,
};

export type DeathDecision = { kill: number[]; protect: number[] };

export const MIN_PLAYERS = 2;
export const MAX_PLAYERS = 9;

/**
 * NOTE: signalStore only has typed overloads for 15 features. Past that, the store type
 * falls back to an index signature (TS4111). Features of the same kind are merged into
 * single blocks below to stay well under that limit (currently 8).
 */
export const GameStore = signalStore(
  { providedIn: 'root' },
  withState(initialState),
  // Bumped from 5: turnSeat was replaced by turn { seat, startedAt }.
  withStorageSync<GameState>({
    key: 'game-state',
    version: 6,
    // UI-only state: never persist an open selector
    select: ({ actionSelect, actionOptions, ...persisted }) => persisted,
  }),

  // Plain signals, not state, so withStorageSync never persists them.
  withProps(() => ({
    /** Undo history, mirrored to IndexedDB. In memory so undo stays instant. */
    _history: signal<Snapshot[]>([]),
    /** Count currently dialed in on the open action selector (drives the live preview). */
    _actionCount: signal(0),
    /** Whether the options sheet is open. */
    _optionsOpen: signal(false),
    /** Used in post game */
    _winners: signal<number[]>([]),
    /** Ticks once a second during play; only the clock reads it. */
    _now: signal(Date.now()),
  })),

  withComputed((store, groups = inject(GroupStore)) => {
    /** The selected group, or null if none is chosen (or it's gone / not loaded yet). */
    const group = computed(
      () => groups.groupsWithMembers().find((g) => g.id === store.groupId()) ?? null,
    );

    /** Players as the UI should show them: the committed state plus the open action, if any. */
    const displayPlayers = computed(() => {
      const select = store.actionSelect();
      const options = store.actionOptions();
      const count = store._actionCount();
      if (!select || !options || count === 0) return store.players();
      return applyActionTo(store.players(), select, { count, options });
    });

    return {
      group,
      /** The only accounts that can take a seat: members of the selected group. */
      seatUsers: computed(() => group()?.members ?? []),

      /** Uids to keep deck listeners open for: only while seats are being set up. */
      deckUserIds: computed(
        () =>
          store.gameState() === 'SETUP' && store.players().length > 0
            ? (group()?.memberIds ?? [])
            : [],
        { equal: (a, b) => a.length === b.length && a.every((id, i) => id === b[i]) },
      ),

      targetSeats: computed<number[]>(() => {
        const select = store.actionSelect();
        const options = store.actionOptions();
        return select && options ? hitSeats(store.players(), select, options.target) : [];
      }),

      /** Whose turn it is. Unchanged by the clock, so seat UIs don't re-run each second. */
      turnSeat: computed(() => store.turn()?.seat ?? null),

      /** Elapsed ms on the current turn. */
      turnElapsedMs: computed(() => {
        const turn = store.turn();
        return turn ? Math.max(0, store._now() - turn.startedAt) : 0;
      }),

      canUndo: computed(() => store._history().length > 0),
      optionsOpen: store._optionsOpen.asReadonly(),
      winners: computed(() => store._winners()),
      displayPlayers,

      /** Per-seat change the open action would cause. Empty when nothing is previewed. */
      previewDeltas: computed<PreviewDelta[]>(() => {
        const before = store.players();
        const after = displayPlayers();
        if (before === after) return [];
        return after.map((p, seat) => ({
          life: p.state.life - before[seat].state.life,
          infect: p.state.infect - before[seat].state.infect,
        }));
      }),
    };
  }),

  // Undo + options sheet
  withMethods((store, db = inject(HistoryDb)) => {
    /** Rolls back to `snap` and keeps only the first `keep` checkpoints. Info is left alone. */
    const restore = (snap: Snapshot, keep: number) => {
      const history = store._history();
      const gameId = store.gameId();
      store._history.set(history.slice(0, keep));
      if (gameId) db.popLast(gameId, history.length - keep);

      const now = Date.now();
      store._now.set(now);
      // actionSelect is cleared so a restored state can't leave the selector open
      store._actionCount.set(0);
      patchState(store, ({ players, turn }) => ({
        players: players.map((p, seat): Player => ({
          ...p,
          state: snap.states[seat] ?? p.state,
        })),
        turn:
          snap.turn === null
            ? null
            : turn?.seat === snap.turn.seat
              ? turn // same turn: the clock keeps running
              : { seat: snap.turn.seat, startedAt: now - snap.turn.elapsedMs }, // resume where it stopped
        actionSelect: null,
      }));
    };

    return {
      /** Call at the start of every user-level action, before changing anything. */
      _checkpoint() {
        const snapshot: Snapshot = {
          states: store.players().map((p) => p.state),
          turn: turnSnapshot(store.turn(), Date.now()),
        };
        store._history.update((h) => [...h, snapshot]);
        const gameId = store.gameId();
        if (gameId) db.append(gameId, snapshot);
      },
      _clearHistory() {
        store._history.set([]);
        db.clearCheckpoints();
      },
      undo() {
        const history = store._history();
        const last = history.at(-1);
        if (!last) return;
        restore(last, history.length - 1);
      },
      undoTurn() {
        const history = store._history();
        const current = store.turnSeat();
        if (current === null) return;

        // Walk back over the checkpoints taken during the current turn
        let i = history.length;
        while (i > 0 && history[i - 1].turn?.seat === current) i--;

        if (i === history.length) return; // nothing has happened this turn yet

        // history[i] is the state before the first action of this turn
        restore(history[i], i);
      },
      openOptions() {
        store._optionsOpen.set(true);
      },
      closeOptions() {
        store._optionsOpen.set(false);
      },
      toggleWinner(winnerSeat: number) {
        const winners = store._winners();
        store._winners.set(
          winners.includes(winnerSeat)
            ? winners.filter((w) => w !== winnerSeat)
            : [...winners, winnerSeat],
        );
      },
    };
  }),

  // Game setup methods
  withMethods((store, db = inject(HistoryDb)) => ({
    setGroup(groupId: string | null) {
      patchState(store, { groupId });
    },
    setPlayerCount(count: number) {
      const clamped = Math.min(MAX_PLAYERS, Math.max(MIN_PLAYERS, Math.round(count)));
      patchState(store, { playerCount: clamped });
    },
    setStartingLife(life: number) {
      patchState(store, { startingLife: Math.max(1, Math.round(life)) });
    },
    setLayoutMode(mode: LayoutMode) {
      patchState(store, { layoutMode: mode });
    },
    setPlayerDeck(seat: number, deck: Deck | null) {
      patchState(store, ({ players }) => ({
        players: players.map((p, i): Player =>
          i === seat ? { ...p, info: { ...p.info, deck } } : p,
        ),
      }));
    },
    setPlayerName(seat: number, username: string) {
      patchState(store, ({ players }) => ({
        players: players.map((p, i): Player =>
          i === seat ? { ...p, info: { ...p.info, name: username, isGuest: false } } : p,
        ),
      }));
    },
    setPlayerIsGuest(seat: number, isGuest: boolean) {
      patchState(store, ({ players }) => ({
        players: players.map((p, i): Player =>
          i === seat ? { ...p, info: { ...p.info, isGuest } } : p,
        ),
      }));
    },
    /** Reads the display players, so the open action's preview shows up on every seat. */
    playerAt(seat: number): Player | undefined {
      return store.displayPlayers()[seat];
    },
    setPlayerUser(seat: number, user: { uid: string; username: string } | null) {
      patchState(store, ({ players }) => ({
        players: players.map((p, i): Player =>
          i === seat
            ? {
                ...p,
                info: {
                  ...p.info,
                  uid: user?.uid ?? null,
                  name: user?.username ?? `Player ${i + 1}`,
                  isGuest: false,
                },
              }
            : p,
        ),
      }));
    },
    /** Uses the committed players, not the preview. */
    playersReady(): boolean {
      const players = store.players();
      return players.length > 0 && players.every((p) => p.info.uid !== null || p.info.isGuest);
    },
    setActionOptions(value: ActionOptionsValue | null) {
      patchState(store, { actionOptions: value });
    },
    resetSetup() {
      patchState(store, {
        players: store.players().map((p, i): Player => ({
          ...p,
          info: {
            ...p.info,
            name: `Player ${i + 1}`,
            uid: null,
            deck: null,
            isGuest: false,
          },
        })),
      });
    },
    resetGame() {
      store._clearHistory();
      store._winners.set([]);
      store._actionCount.set(0);
      patchState(store, initialState); // gameId and turn back to null
    },
    startGameSetup() {
      store._clearHistory();
      store._winners.set([]);
      store._actionCount.set(0);
      const players = Array.from({ length: store.playerCount() }, (_, i): Player => ({
        id: i + 1,
        info: {
          name: `Player ${i + 1}`,
          uid: null,
          deck: null,
          isGuest: false,
        },
        state: {
          status: 'alive',
          life: store.startingLife(),
          infect: 0,
          commanderDmg: zeroDmg(store.playerCount()),
          partnerDmg: zeroDmg(store.playerCount()),
        },
      }));
      patchState(store, {
        gameState: 'SETUP',
        players,
        turn: null,
        actionSelect: null,
        gameId: crypto.randomUUID(),
      });
    },
    /** Same seats, fresh game: life, counters and statuses reset; stays in PLAY. */
    restartGame() {
      store._clearHistory();
      store._winners.set([]);
      store._actionCount.set(0);
      patchState(store, ({ players, startingLife }) => ({
        gameState: 'PLAY' as const,
        gameId: crypto.randomUUID(),
        turn: null,
        actionSelect: null,
        actionOptions: null,
        players: players.map((p): Player => ({
          ...p,
          state: {
            status: 'alive',
            life: startingLife,
            infect: 0,
            commanderDmg: zeroDmg(players.length),
            partnerDmg: zeroDmg(players.length),
          },
        })),
      }));
    },
    playAgain() {
      store._clearHistory();
      store._winners.set([]);
      store._actionCount.set(0);
      patchState(store, ({ players, startingLife }) => ({
        gameState: 'SETUP' as const,
        gameId: crypto.randomUUID(),
        turn: null,
        actionSelect: null,
        actionOptions: null,
        players: players.map((p): Player => ({
          ...p,
          state: {
            status: 'alive',
            life: startingLife,
            infect: 0,
            commanderDmg: zeroDmg(players.length),
            partnerDmg: zeroDmg(players.length),
          },
        })),
      }));
    },
    playGame() {
      store._clearHistory();
      store._actionCount.set(0);
      patchState(store, { gameState: 'PLAY', turn: null, actionSelect: null });
    },
    postGame() {
      store._actionCount.set(0);
      patchState(store, { gameState: 'POST', actionSelect: null });

      // Keep the finished game for post-game stats. A put, so a later call overwrites it.
      const gameId = store.gameId();
      if (gameId) {
        db.saveGame({
          gameId,
          finishedAt: Date.now(),
          players: store.players(),
          winners: store._winners(),
          history: store._history(),
        });
      }
    },
    continueGame() {
      patchState(store, { gameState: 'PLAY', actionSelect: null });
    },
  })),

  // Turn methods
  withMethods((store) => {
    const advanceTurn = () => {
      if (store.gameState() !== 'PLAY') return;
      store._actionCount.set(0);
      const now = Date.now();
      store._now.set(now);
      patchState(store, ({ turn, players }) => ({
        turn: { seat: ((turn?.seat ?? -1) + 1) % players.length, startedAt: now },
        actionSelect: null,
      }));
    };

    return {
      /** For the turn-skip effect: moves the turn without creating an undo step. */
      _advanceTurn: advanceTurn,
      setTurn(playerSeat: number) {
        store._checkpoint();
        store._actionCount.set(0);
        const now = Date.now();
        store._now.set(now);
        patchState(store, { turn: { seat: playerSeat, startedAt: now }, actionSelect: null });
      },
      passTurn() {
        store._checkpoint();
        advanceTurn();
      },
    };
  }),

  // Gameplay methods
  withMethods((store) => ({
    setActionSelect(sourceSeat: number, targetSeat: number) {
      store._actionCount.set(0);
      patchState(store, {
        actionSelect: { id: Date.now(), sourceSeat, targetSeat, protectSeats: [] },
        actionOptions: DEFAULT_ACTION_OPTIONS,
      });
    },

    /** Called by the action selector as its count changes; drives the live preview. */
    setActionCount(count: number) {
      store._actionCount.set(Math.max(0, count));
    },

    toggleProtectFromAction(seat: number) {
      const actionSelect = store.actionSelect();
      if (!actionSelect) {
        return;
      }

      const { protectSeats } = actionSelect;
      patchState(store, {
        actionSelect: {
          ...actionSelect,
          protectSeats: protectSeats.includes(seat)
            ? protectSeats.filter((s) => s !== seat)
            : [...protectSeats, seat],
        },
      });
    },

    /** Cancel: the preview is derived, so clearing the selection reverts it. */
    clearActionSelect() {
      store._actionCount.set(0);
      patchState(store, { actionSelect: null });
    },

    applyAction(action: ActionSubmission) {
      const select = store.actionSelect();
      if (!select) {
        return;
      }
      store._checkpoint(); // after the guard, so no-ops don't create undo steps

      store._actionCount.set(0);
      patchState(store, ({ players }) => ({
        actionSelect: null,
        players: applyActionTo(players, select, action),
      }));
    },

    applyDeathDescision(decision: DeathDecision) {
      const { kill, protect } = decision;

      patchState(store, ({ players }) => ({
        players: players.map((player, seat): Player => {
          if (kill.includes(seat)) {
            return { ...player, state: { ...player.state, status: 'eliminated' } };
          } else if (protect.includes(seat)) {
            return { ...player, state: { ...player.state, status: 'protected' } };
          } else {
            return player;
          }
        }),
      }));
    },
    protectPlayer(seat: number) {
      store._checkpoint();
      patchState(store, ({ players }) => ({
        players: players.map((p, i): Player =>
          i === seat ? { ...p, state: { ...p.state, status: 'protected' } } : p,
        ),
      }));
    },
    eliminatePlayer(seat: number) {
      store._checkpoint();
      patchState(store, ({ players }) => ({
        players: players.map((p, i): Player =>
          i === seat ? { ...p, state: { ...p.state, status: 'eliminated' } } : p,
        ),
      }));
    },
  })),

  withHooks((store, profiles = inject(ProfileStore), db = inject(HistoryDb)) => ({
    onInit() {
      profiles.watchDecks(store.deckUserIds);

      // Rehydrate undo history for the restored game. Gameplay doesn't wait for this.
      const gameId = store.gameId();
      if (gameId) {
        db.load(gameId).then((saved) => {
          // Ignore the result if a new game started while loading
          if (store.gameId() !== gameId) return;
          // Merge in front, in case a checkpoint was taken before the load finished
          store._history.update((current) => [...saved, ...current]);
        });
      } else {
        db.clearCheckpoints(); // orphaned log with no matching game
      }

      // Drives the turn clock. The store is root-provided, so it needs no cleanup.
      setInterval(() => {
        if (store.gameState() === 'PLAY' && store.turn() !== null) {
          store._now.set(Date.now());
        }
      }, 1000);

      const isLethal = (p: PlayerGameState) =>
        p.life <= 0 ||
        p.infect >= 10 ||
        Object.values(p.commanderDmg).some((d) => d >= 21) ||
        Object.values(p.partnerDmg).some((d) => d >= 21);

      const nextStatus = (p: PlayerGameState): PlayerStatus => {
        const lethal = isLethal(p);
        if (p.status === 'alive' && lethal) return 'dead'; // pending confirm
        if ((p.status === 'dead' || p.status === 'protected') && !lethal) return 'alive';
        return p.status; // 'eliminated' only changes through an explicit action
      };

      // Keeps statuses in line with the counters. Runs after changes and after undo.
      // Reads the committed players, so a previewed lethal hit never triggers a death prompt.
      effect(() => {
        const players = store.players();

        // Nothing to fix: return so our own patch doesn't retrigger forever
        if (players.every((p) => nextStatus(p.state) === p.state.status)) return;

        untracked(() =>
          patchState(store, (s) => ({
            players: s.players.map((p): Player => ({
              ...p,
              state: { ...p.state, status: nextStatus(p.state) },
            })),
          })),
        );
      });

      // Moves the turn off an eliminated player. Part of the same undo step as the
      // elimination, so it must not checkpoint.
      effect(() => {
        const turn = store.turnSeat();
        const players = store.players();

        if (turn !== null && players[turn]?.state?.status === 'eliminated') {
          untracked(() => store._advanceTurn());
        }
      });
    },
  })),
);

/** Seats an action hits. Protected seats are excluded; group targets skip eliminated players. */
function hitSeats(
  players: Player[],
  select: ActionSelect,
  target: ActionOptionsValue['target'],
): number[] {
  const { sourceSeat, targetSeat, protectSeats } = select;
  return players
    .map((_, seat) => seat)
    .filter((seat) => {
      const inGame = players[seat]?.state?.status !== 'eliminated';
      const targeted =
        target === 'Player'
          ? seat === targetSeat
          : target === 'All'
            ? inGame
            : inGame && seat !== sourceSeat;
      return targeted && !protectSeats.includes(seat);
    });
}

/** Pure: the players after `action` lands. Shared by the live preview and the real apply. */
function applyActionTo(
  players: Player[],
  select: ActionSelect,
  action: ActionSubmission,
): Player[] {
  const { targetSeat, sourceSeat, protectSeats } = select;
  const { count, options } = action;

  // Seats the action is aimed at. Group targets skip eliminated players;
  // an explicit single target is always honored.
  const isTargeted = (seat: number): boolean => {
    const inGame = players[seat]?.state.status !== 'eliminated';
    switch (options.target) {
      case 'Player':
        return seat === targetSeat;
      case 'All':
        return inGame;
      case 'Opponents':
        return inGame && seat !== sourceSeat;
    }
  };

  // Protected seats are excluded from the action entirely
  const isExcluded = (seat: number) => protectSeats.includes(seat);
  const isHit = (seat: number) => isTargeted(seat) && !isExcluded(seat);

  const hitCount = players.filter((_, seat) => isHit(seat)).length;

  // What the source gains is tied to harm that actually landed
  const sourceGain = (() => {
    switch (options.type) {
      case 'Extort':
        return count * hitCount;
      case 'Drain':
      case 'Lifelink':
        return hitCount > 0 ? count : 0;
      default:
        return 0;
    }
  })();

  return players.map((player, seat): Player => {
    const hit = isHit(seat);
    const gains = seat === sourceSeat && sourceGain > 0 && !isExcluded(seat);
    if (!hit && !gains) {
      return player;
    }

    let life = player.state.life;
    let infect = player.state.infect;
    const commanderDmg = { ...player.state.commanderDmg };
    const partnerDmg = { ...player.state.partnerDmg };

    if (hit) {
      switch (options.type) {
        case 'Healing':
          life += count;
          break;
        case 'Infect':
          infect += count;
          break;
        default: // Damage, Drain, Extort, Lifelink
          life -= count;
          if (options.tags.includes('Commander')) {
            commanderDmg[sourceSeat] = (commanderDmg[sourceSeat] ?? 0) + count;
          }

          if (options.tags.includes('Partner')) {
            partnerDmg[sourceSeat] = (partnerDmg[sourceSeat] ?? 0) + count;
          }
      }
    }

    if (gains) {
      life += sourceGain;
    }

    return { ...player, state: { ...player.state, life, infect, commanderDmg, partnerDmg } };
  });
}
