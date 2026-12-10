export type CoverageStatus = 'active' | 'renewed' | 'terminated';

export interface HouseholdRenewalState {
  phase: 'idle' | 'data_checked' | 'form_sent' | 'window_expired' | 'closed';
  parentDataConfirmed: boolean;
  childDataConfirmed: boolean;
  formReturned: boolean;
  parentCoverage: CoverageStatus;
  childCoverage: CoverageStatus;
}

export class RenewalEngine {
  private state: HouseholdRenewalState;

  constructor() {
    this.state = {
      phase: 'idle',
      parentDataConfirmed: false,
      childDataConfirmed: false,
      formReturned: false,
      parentCoverage: 'active',
      childCoverage: 'active',
    };
  }

  snapshot(): HouseholdRenewalState {
    return { ...this.state };
  }

  runExParteCheck(parentConfirmed: boolean, childConfirmed: boolean): boolean {
    if (this.state.phase !== 'idle') return false;
    this.state.parentDataConfirmed = parentConfirmed;
    this.state.childDataConfirmed = childConfirmed;
    this.state.phase = 'data_checked';
    return true;
  }

  autoRenewHousehold(): boolean {
    if (this.state.phase !== 'data_checked') return false;
    if (!this.state.parentDataConfirmed || !this.state.childDataConfirmed) return false;
    this.state.parentCoverage = 'renewed';
    this.state.childCoverage = 'renewed';
    this.state.phase = 'closed';
    return true;
  }

  sendRenewalForm(): boolean {
    if (this.state.phase !== 'data_checked') return false;
    if (this.state.parentDataConfirmed && this.state.childDataConfirmed) return false;
    this.state.phase = 'form_sent';
    return true;
  }

  submitRenewalForm(parentEligible: boolean, childEligible: boolean): boolean {
    if (this.state.phase !== 'form_sent') return false;
    this.state.formReturned = true;
    this.state.parentCoverage = parentEligible ? 'renewed' : 'terminated';
    this.state.childCoverage = childEligible ? 'renewed' : 'terminated';
    this.state.phase = 'closed';
    return true;
  }

  expireFormWindow(): boolean {
    if (this.state.phase !== 'form_sent' || this.state.formReturned) return false;
    this.state.phase = 'window_expired';
    return true;
  }

  applyNonResponseTermination(): boolean {
    if (this.state.phase !== 'window_expired') return false;
    // Household-level termination on unreturned form
    this.state.parentCoverage = 'terminated';
    this.state.childCoverage = 'terminated';
    this.state.phase = 'closed';
    return true;
  }
}
