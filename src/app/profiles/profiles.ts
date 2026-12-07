import { Component, computed, effect, inject, linkedSignal, signal } from '@angular/core';
import { RouterLink } from '@angular/router';

import { MatAnchor, MatButton } from '@angular/material/button';
import { MatDialog } from '@angular/material/dialog';
import { MatFormField, MatLabel } from '@angular/material/form-field';
import { MatIcon } from '@angular/material/icon';
import { MatInput } from '@angular/material/input';
import { MatProgressBar } from '@angular/material/progress-bar';
import { MatSnackBar } from '@angular/material/snack-bar';
import { collection, deleteDoc, doc, onSnapshot, setDoc } from 'firebase/firestore';
import { firstValueFrom } from 'rxjs';
import { db } from '@services/firebase';
import { AuthService } from '@services/auth';
import { Deck, NewDeck } from '@models/deck';
import { NewDeckDialog } from './new-deck-dialog/new-deck-dialog';
import { DeckCard } from './deck-card/deck-card';
import { ProfileStore } from '@state/profile.store';

@Component({
  selector: 'app-profiles',
  imports: [
    MatAnchor,
    MatButton,
    MatIcon,
    MatProgressBar,
    MatFormField,
    MatLabel,
    MatInput,
    DeckCard,
    RouterLink,
  ],
  host: { class: 'block h-full' },
  template: `
    <div class="mx-auto flex h-full max-w-6xl flex-col p-4 md:p-6">
      @if (uid()) {
        <div class="mb-6 flex shrink-0 items-start justify-between gap-2">
          <form class="flex items-start gap-2" (submit)="$event.preventDefault(); saveUsername()">
            <mat-form-field appearance="outline" subscriptSizing="dynamic">
              <mat-label>Username</mat-label>
              <input
                matInput
                maxlength="30"
                autocomplete="username"
                [value]="usernameDraft()"
                (input)="usernameDraft.set($any($event.target).value)"
              />
            </mat-form-field>
            <button mat-flat-button type="submit" class="mt-1" [disabled]="!canSaveUsername()">
              Save
            </button>
          </form>

          <a mat-stroked-button class="!h-12" routerLink="/profiles/groups">
            <mat-icon>groups</mat-icon>
            Groups
          </a>
        </div>
      }

      <div class="mb-4 flex shrink-0 items-center justify-between">
        <h1 class="text-xl font-semibold">Decks</h1>
        <button mat-flat-button [disabled]="!uid()" (click)="addNewDeck()">
          <mat-icon>add</mat-icon>
          New deck
        </button>
      </div>

      @if (error(); as message) {
        <p class="shrink-0 text-red-600" role="alert">{{ message }}</p>
      }

      @if (loading()) {
        <mat-progress-bar class="shrink-0" mode="indeterminate" />
      } @else if (!uid()) {
        <p class="opacity-70">Sign in to see your decks.</p>
      } @else {
        <ul
          class="grid min-h-0 flex-1 grid-cols-[repeat(auto-fill,minmax(16rem,1fr))] content-start gap-4 overflow-y-auto pb-4"
        >
          @for (deck of decks(); track deck.id) {
            <li class="h-full">
              <app-deck-card class="h-full" [deck]="deck" (remove)="removeDeck(deck)" />
            </li>
          } @empty {
            <li class="col-span-full py-12 text-center opacity-70">
              No decks yet. Create your first one.
            </li>
          }
        </ul>
      }
    </div>
  `,
})
export class Profiles {
  private auth = inject(AuthService);
  private dialog = inject(MatDialog);
  private snackBar = inject(MatSnackBar);
  private profileStore = inject(ProfileStore);

  protected decks = signal<Deck[]>([]);
  protected loading = signal(true);
  protected error = signal<string | null>(null);

  protected uid = computed(() => this.auth.currentUser()?.uid ?? null);

  // Username editing
  protected savingUsername = signal(false);

  // Follows the stored username, but stays editable; resets when the stored value changes.
  protected usernameDraft = linkedSignal(() => this.profileStore.profile()?.username ?? '');

  protected canSaveUsername = computed(() => {
    const draft = this.usernameDraft().trim();
    return (
      !!draft && draft !== (this.profileStore.profile()?.username ?? '') && !this.savingUsername()
    );
  });

  constructor() {
    effect((onCleanup) => {
      // Wait for auth to resolve so we don't flash "Sign in" on reload.
      if (!this.profileStore.ready()) return;

      const uid = this.uid();

      if (!uid) {
        this.decks.set([]);
        this.loading.set(false);
        return;
      }

      this.loading.set(true);
      // 1. Snapshot callback: don't clear errors from other operations
      const unsubscribe = onSnapshot(
        collection(db, 'users', uid, 'decks'),
        (snapshot) => {
          this.decks.set(snapshot.docs.map((d) => ({ id: d.id, ...d.data() }) as Deck));
          this.loading.set(false);
          // removed: this.error.set(null);
        },
        (err) => {
          this.error.set(err.message);
          this.loading.set(false);
        },
      );

      onCleanup(unsubscribe);
    });
  }

  protected async saveUsername() {
    if (!this.canSaveUsername()) return;

    this.savingUsername.set(true);
    try {
      await this.profileStore.updateUsername(this.usernameDraft());
      this.error.set(null);
      this.snackBar.open('Username updated', undefined, { duration: 3000 });
    } catch (e) {
      this.error.set(e instanceof Error ? e.message : 'Could not update username');
    } finally {
      this.savingUsername.set(false);
    }
  }

  // 2. addNewDeck: surface failures in a snackbar
  protected async addNewDeck(targetUid: string | null = this.uid()) {
    const currentUid = this.uid();
    if (!currentUid || !targetUid) return;

    // Adding for someone else needs a group to authorize the write
    if (targetUid !== currentUid) return;

    const ref = this.dialog.open<NewDeckDialog, void, NewDeck>(NewDeckDialog, {
      width: '32rem',
      maxWidth: '95vw',
    });

    const result = await firstValueFrom(ref.afterClosed());
    if (!result) return;

    try {
      await this.profileStore.saveUserDeck(result, currentUid);
      this.snackBar.open(`Added "${result.name}"`, undefined, { duration: 3000 });
    } catch (e) {
      this.showError(e, 'Could not add deck');
    }
  }

  private showError(e: unknown, fallback: string) {
    const message = e instanceof Error ? e.message : fallback;
    this.snackBar.open(`${fallback}: ${message}`, 'Dismiss', { duration: 8000 });
  }

  protected async removeDeck(deck: Deck) {
    const uid = this.uid();
    if (!uid) return;

    const { id, ...data } = deck;
    const ref = doc(db, 'users', uid, 'decks', id);

    try {
      await deleteDoc(ref);
      this.snackBar.open(`Removed "${deck.name}"`, undefined, { duration: 3000 });
    } catch (e) {
      this.showError(e, 'Could not delete deck');
      return;
    }

    this.snackBar
      .open(`Deleted "${deck.name}"`, 'Undo', { duration: 6000 })
      .onAction()
      .subscribe(() => setDoc(ref, data).catch((e) => this.showError(e, 'Could not restore deck')));
  }
}
