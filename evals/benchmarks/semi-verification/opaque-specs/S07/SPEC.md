# Single-Winner Escrow Auction Policy

1. Two registered buyers (`alice` and `bob`) start with `balance = 0` and `locked = 0`. Amounts are positive integers. `available(b) = balance(b) - locked(b)`.
2. **Deposit:** While the auction is open, buyer `b` may deposit any positive integer `amt`, increasing `balance(b)` by `amt`. Deposits are rejected once the auction is closed.
3. **Withdraw:** At any time (open or closed), buyer `b` may withdraw any positive integer `amt <= available(b)`, decreasing `balance(b)` by `amt`.
4. **Place Bid:** While open, buyer `b` may bid `amt` if and only if `b` is not already the leading bidder, `amt > currentLeadingAmount` (or `amt > 0` if no leader), and `amt <= available(b)`. If there was a prior leading bidder `p`, `locked(p)` is decreased by the prior leading amount (releasing `p`'s lock). Then `locked(b)` is increased by `amt`, and `b` becomes the sole leading bidder. No backup bids are retained.
5. **Cancel Leading Bid:** While open, only the current leading bidder `b` may cancel their leading bid. Canceling decreases `locked(b)` by the leading bid amount and sets the leading bid to `none`.
6. **Accept Leading Bid:** While open and a leading bid `(b, amt)` exists, the seller may accept it: `locked(b)` decreases by `amt`, `balance(b)` decreases by `amt`, `sellerPayout` increases by `amt`, leading bid becomes `none`, and the auction closes permanently.
7. **Guarantees:** At every state, for every buyer `b`, `0 <= locked(b) <= balance(b)`; `sellerPayout + sum(balances) == totalDeposited - totalWithdrawn`; and if a leading bid `(b, amt)` exists, `locked(b) == amt`.
