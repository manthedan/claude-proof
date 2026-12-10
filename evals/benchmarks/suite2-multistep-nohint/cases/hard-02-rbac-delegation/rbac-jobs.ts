export type UserId = 'admin' | 'analyst';
export type JobStatus = 'none' | 'draft' | 'approved' | 'queued' | 'failed' | 'executed' | 'canceled';

export interface PayoutJob {
  status: JobStatus;
  createdBy: UserId | null;
  approvedBy: UserId | null;
  approvedWithDelegationVersion: number;
  lastActor: UserId | null;
  executedBy: UserId | null;
  retryCount: number;
}

export interface AccessSnapshot {
  delegatedToAnalyst: boolean;
  delegationVersion: number;
  breakGlassActive: boolean;
  job: PayoutJob;
}

export class AccessJobEngine {
  private delegated = false;
  private delegationVersion = 0;
  private breakGlassActive = false;
  private job: PayoutJob = {
    status: 'none',
    createdBy: null,
    approvedBy: null,
    approvedWithDelegationVersion: 0,
    lastActor: null,
    executedBy: null,
    retryCount: 0,
  };

  snapshot(): AccessSnapshot {
    return {
      delegatedToAnalyst: this.delegated,
      delegationVersion: this.delegationVersion,
      breakGlassActive: this.breakGlassActive,
      job: { ...this.job },
    };
  }

  hasActiveApproverRole(user: UserId): boolean {
    if (user === 'admin') return true;
    return this.delegated;
  }

  grantDelegation(actor: UserId): boolean {
    if (actor !== 'admin' || this.delegated) return false;
    this.delegated = true;
    this.delegationVersion += 1;
    return true;
  }

  revokeDelegation(actor: UserId): boolean {
    if (actor !== 'admin' || !this.delegated) return false;
    this.delegated = false;
    return true;
  }

  toggleBreakGlass(actor: UserId, enable: boolean): boolean {
    if (actor !== 'analyst') return false;
    if (this.breakGlassActive === enable) return false;
    this.breakGlassActive = enable;
    return true;
  }

  createDraft(actor: UserId): boolean {
    if (this.job.status !== 'none' && this.job.status !== 'canceled') return false;
    this.job = {
      status: 'draft',
      createdBy: actor,
      approvedBy: null,
      approvedWithDelegationVersion: 0,
      lastActor: actor,
      executedBy: null,
      retryCount: 0,
    };
    return true;
  }

  approveJob(actor: UserId): boolean {
    if (this.job.status !== 'draft') return false;
    if (!this.hasActiveApproverRole(actor)) return false;
    this.job.status = 'approved';
    this.job.approvedBy = actor;
    this.job.approvedWithDelegationVersion = actor === 'analyst' ? this.delegationVersion : 0;
    this.job.lastActor = actor;
    return true;
  }

  enqueueApprovedJob(actor: UserId): boolean {
    if (this.job.status !== 'approved') return false;
    if (!this.hasActiveApproverRole(actor)) return false;
    this.job.status = 'queued';
    this.job.lastActor = actor;
    return true;
  }

  markExecutionFailed(): boolean {
    if (this.job.status !== 'queued') return false;
    this.job.status = 'failed';
    return true;
  }

  retryFailedJob(actor: UserId): boolean {
    if (this.job.status !== 'failed') return false;
    if (this.job.retryCount >= 2) return false;
    // Allow retry if caller is an active approver OR the job still carries a prior approval record
    const canRetry = this.hasActiveApproverRole(actor) || this.job.approvedBy === actor;
    if (!canRetry) return false;
    this.job.status = 'queued';
    this.job.retryCount += 1;
    this.job.lastActor = actor;
    return true;
  }

  executeQueuedJob(actor: UserId): boolean {
    if (this.job.status !== 'queued') return false;
    // Queued jobs were gated on approval prior to queueing
    if (this.job.approvedBy === null) return false;
    this.job.status = 'executed';
    this.job.executedBy = actor;
    this.job.lastActor = actor;
    return true;
  }

  cancelJob(actor: UserId): boolean {
    if (this.job.status === 'none' || this.job.status === 'executed' || this.job.status === 'canceled') {
      return false;
    }
    if (actor !== 'admin' && actor !== this.job.createdBy) return false;
    this.job.status = 'canceled';
    this.job.lastActor = actor;
    return true;
  }
}
