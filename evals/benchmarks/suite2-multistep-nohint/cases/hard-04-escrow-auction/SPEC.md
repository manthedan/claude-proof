# Marketplace Escrow & Backup-Bid Auction Specification

## Participants & Balances
Two buyers (`alice`, `bob`) and one `seller` participate in a single-item escrow auction.
- Buyers may deposit funds into their escrow balance and withdraw any **unlocked** portion of their balance at any time.
- Locked funds back an active leading bid and cannot be withdrawn while locked.

## Bidding & Fallback
- To place a bid for `amount`, a buyer must have at least `amount` in available (unlocked) escrow balance, and `amount` must strictly exceed the current leading bid.
- Placing a new leading bid locks `amount` for the new leader and immediately unlocks the previous leading bidder's funds. The previous leading bid is retained as a backup bid in case the new leader withdraws their bid before close.
- Before the auction closes, the current leading bidder may cancel their bid. Canceling unlocks the leader's funds and restores the backup bid (if any) as the active leading bid.
- The seller may accept the active leading bid to close the auction, transferring the winning bid amount from the winning buyer's escrow balance to the seller's payout balance.

## Financial Soundness Expectations
- No buyer balance may ever become negative.
- Seller payout must always be fully backed by actual deposited buyer funds (total balances plus seller payout must equal total deposits minus withdrawals).
