export type ProtocolStatus = 'active' | 'held' | 'discontinued';

export interface ProtocolState {
  status: ProtocolStatus;
  doseLevel: 1 | 2 | 3;
  cycle: number;
  washoutComplete: boolean;
  cleanStreak: number;
  toxEventsTotal: number;
  toxInCurrentWindow: number;
  lastToxCycle: number;
  dosesGivenAfterTwoWindowTox: number;
}

export class DosingProtocol {
  private s: ProtocolState = {
    status: 'active',
    doseLevel: 3,
    cycle: 1,
    washoutComplete: false,
    cleanStreak: 0,
    toxEventsTotal: 0,
    toxInCurrentWindow: 0,
    lastToxCycle: -10,
    dosesGivenAfterTwoWindowTox: 0,
  };

  private historyToxCycles: number[] = [];

  snapshot(): ProtocolState & { historyToxCycles: number[] } {
    return { ...this.s, historyToxCycles: [...this.historyToxCycles] };
  }

  completeCleanCycle(): boolean {
    if (this.s.status !== 'active') return false;
    this.s.cycle += 1;
    this.s.cleanStreak += 1;
    if (this.s.cycle - this.s.lastToxCycle > 2) {
      this.s.toxInCurrentWindow = 0;
    }
    return true;
  }

  recordGrade2Toxicity(): boolean {
    if (this.s.status !== 'active') return false;
    this.s.cycle += 1;
    this.s.cleanStreak = 0;
    return true;
  }

  recordGrade3Toxicity(): boolean {
    if (this.s.status !== 'active') return false;
    this.s.toxEventsTotal += 1;
    this.historyToxCycles.push(this.s.cycle);
    this.s.cleanStreak = 0;

    if (this.s.cycle - this.s.lastToxCycle <= 2) {
      this.s.toxInCurrentWindow += 1;
    } else {
      this.s.toxInCurrentWindow = 1;
    }
    this.s.lastToxCycle = this.s.cycle;

    if (this.s.doseLevel === 1 || this.s.toxInCurrentWindow >= 2) {
      this.s.status = 'discontinued';
      this.s.washoutComplete = false;
      return true;
    }

    this.s.status = 'held';
    this.s.washoutComplete = false;
    return true;
  }

  completeWashoutAndLabs(): boolean {
    if (this.s.status !== 'held' || this.s.washoutComplete) return false;
    this.s.washoutComplete = true;
    return true;
  }

  resumeAtReducedDose(): boolean {
    if (this.s.status !== 'held' || !this.s.washoutComplete) return false;
    if (this.s.doseLevel === 1) {
      this.s.status = 'discontinued';
      return false;
    }
    this.s.doseLevel = (this.s.doseLevel - 1) as 1 | 2;
    this.s.status = 'active';
    this.s.washoutComplete = false;
    this.s.cycle += 1;
    // Start a fresh tolerance window at the newly reduced dose tier
    this.s.toxInCurrentWindow = 0;
    this.s.lastToxCycle = -10;
    return true;
  }

  reEscalateDose(): boolean {
    if (this.s.status !== 'active') return false;
    if (this.s.doseLevel >= 3 || this.s.cleanStreak < 2) return false;
    this.s.doseLevel = (this.s.doseLevel + 1) as 2 | 3;
    this.s.cleanStreak = 0;
    return true;
  }
}
