import { ComponentFixture, TestBed } from '@angular/core/testing';
import { PlayerPostGame } from './player-post-game';

describe('PlayerPostGame', () => {
  let component: PlayerPostGame;
  let fixture: ComponentFixture<PlayerPostGame>;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [PlayerPostGame],
    }).compileComponents();

    fixture = TestBed.createComponent(PlayerPostGame);
    component = fixture.componentInstance;
    await fixture.whenStable();
  });

  it('should create', () => {
    expect(component).toBeTruthy();
  });
});
