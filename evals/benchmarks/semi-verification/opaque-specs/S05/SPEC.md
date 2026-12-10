# Dual-Custody Wire Transfer Rule

1. Three distinct operators exist: `alice`, `bob`, and `carol`. A single wire transfer starts in `draft` with `createdBy = null`, `approvedBy = null`, `revoked = {}`, and `executed = false`.
2. **Revoke(`user`):** Marks `user` as permanently revoked for the lifetime of this transfer.
3. **CreateDraft(`user`):** Valid only when status is `draft` and `createdBy == null` and `user` is not revoked. Sets `createdBy = user`.
4. **Approve(`user`):** Valid only when status is `draft`, `createdBy != null`, `approvedBy == null`, `user != createdBy`, and `user` is not revoked. Sets `approvedBy = user` and transitions status to `approved`.
5. **Execute(`user`):** Valid only when status is `approved`, `user` is not revoked, `createdBy` is not revoked, `approvedBy` is not revoked, and `user == createdBy || user == approvedBy`. Transitions status to `executed` and sets `executed = true`.
6. **Guarantees:** (a) No transfer is ever executed unless two distinct operators created and approved it (`createdBy != approvedBy`). (b) No transfer is ever executed if the creator, approver, or executor has been revoked prior to execution. (c) Once executed, the transfer cannot be executed again.
