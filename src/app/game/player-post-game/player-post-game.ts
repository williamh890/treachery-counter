import { Component, computed, inject, input, signal } from '@angular/core';
import { ArtKind } from '@models/deck';
import { GameStore } from '@state/game.store';

@Component({
  imports: [],
  selector: 'app-player-post-game',
  styleUrl: './player-post-game.css',
  host: {
    class:
      'relative block h-full w-full select-none overflow-hidden bg-neutral-800 text-white [-webkit-touch-callout:none]',
    '(contextmenu)': '$event.preventDefault()',
  },
  template: `
    <div class="pointer-events-none absolute inset-0 flex" aria-hidden="true">
      @for (art of arts(); track art.kind) {
        <div class="relative h-full min-w-0 flex-1 overflow-hidden">
          <img
            class="h-full w-full select-none object-cover object-top [-webkit-touch-callout:none]"
            decoding="async"
            [src]="art.url"
            alt=""
            draggable="false"
          />

          <div class="absolute inset-0 bg-black/55"></div>
        </div>
      }
    </div>

    @if (!arts().length) {
      <div class="absolute inset-0 bg-black/55"></div>
    }

    <div class="relative z-10 h-full">
      <!-- No one has the turn yet: this player can claim it -->
      <div class="flex h-full w-full flex-col items-center justify-center gap-[4cqmin] px-[8cqmin]">
        <button
          type="button"
          class="min-h-20 w-full touch-manipulation rounded-2xl border-2 border-slate-300 bg-slate-600 text-3xl font-bold text-white shadow-xl transition active:scale-95 [-webkit-tap-highlight-color:transparent]"
          [class.bg-slate-600]="!isWinner()"
          [class.border-slate-300]="!isWinner()"
          [class.bg-yellow-600]="isWinner()"
          [class.border-yellow-900]="isWinner()"
          (click)="toggle()"
        >
        {{ isWinner() ? 'Winner' : 'Loser'  }}
        </button>
      </div>
    </div>
  `,
})
export class PlayerPostGame {
  // border-indigo-300 bg-indigo-500
  private game = inject(GameStore);
  seat = input.required<number>();

  isWinner = computed(() => this.game.winners().includes(this.seat()));
  player = computed(() => this.game.playerAt(this.seat()));

  arts = computed(() => {
    const deck = this.player()?.info?.deck;
    const all: { kind: ArtKind; url: string | null }[] = [
      { kind: 'commander', url: deck?.commander?.url ?? null },
      { kind: 'partner', url: deck?.partner?.url ?? null },
    ];
    return all.filter((a): a is { kind: ArtKind; url: string } => a.url !== null);
  });

  toggle() {
    this.game.toggleWinner(this.seat());
  }
}
