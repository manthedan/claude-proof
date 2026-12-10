# Enterprise Payout Approval & Delegation Policy

## Overview
This service governs high-value payout jobs for a treasury team with two users (`admin` and `analyst`).
- **Base roles:** `admin` permanently holds `approver` authority. `analyst` starts with `preparer` authority only.
- **Delegation:** `admin` may delegate temporary `approver` authority to `analyst`, and may revoke that delegation at any time.
- **Break-glass mode:** During an incident, `analyst` may activate time-limited break-glass access for read/triage diagnostics; break-glass does not grant permanent payout approval once expired or closed.
- **Job lifecycle:**
  1. Either user may draft a high-value payout job (`status: 'draft'`).
  2. A user with active `approver` authority may approve a draft job (`status: 'approved'`).
  3. An approved job enters the execution queue (`status: 'queued'`). Execution may either succeed (`status: 'executed'`) or fail transiently (`status: 'failed'`).
  4. Failed jobs may be retried back into the execution queue by an authorized user.
- **Access control expectations:**
  - High-value payouts must only execute with valid authorization.
  - Once `admin` revokes `analyst`'s delegation, `analyst` must not be able to approve or trigger execution of a high-value payout without fresh approval from an active approver.
