# Payments Refund & Chargeback Policy

1. A captured charge begins with an original amount (default $100) and zero refunded balance.
2. The merchant may initiate one or more partial refunds as long as the sum of settled and pending refunds does not exceed the captured amount. Initiated refunds enter a `pending` state until settled.
3. Settling a pending refund transfers the pending amount to the customer and adds it to the settled refund total.
4. A customer may open a bank chargeback on any captured charge that has not already been fully refunded. The bank disputes the full captured amount.
5. The bank resolves an open chargeback as either `bank_wins` (reversing the full captured amount back to the customer) or `merchant_wins` (no chargeback payout).
6. **Safety invariant:** Total funds returned to the customer (settled refunds plus any won chargeback payout) must never exceed the original captured amount.
