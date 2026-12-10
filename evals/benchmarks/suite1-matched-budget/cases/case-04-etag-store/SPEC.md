# Conditional Request Preconditions (RFC 9110 §13.1.1 — `If-Match`)

Excerpt from RFC 9110 Section 13.1.1:
- The `If-Match` header field makes the request method conditional on the recipient origin server either having at least one current representation of the target resource, when the field value is `*`, or having a current representation of the target resource that has an entity tag matching a member of the list of entity tags provided in the field value.
- An origin server MUST use the **strong comparison** function when comparing entity tags for `If-Match`, since the client intends this precondition to prevent the method from being applied if there have been any changes to the representation data.
- If the field value is `*`, the condition is false if the origin server does not have a current representation for the target resource.
- If the condition evaluates to false on a state-changing method (such as `PUT` or `DELETE`), the origin server MUST NOT perform the requested method and instead MUST respond with `412 Precondition Failed` (unless the state change has already succeeded and the server elects to respond with `2xx`).
- A server MAY ignore `If-Match` or evaluate it on safe methods like `GET`; clients primarily use `If-Match` with state-changing methods to prevent lost updates under concurrent writers.
- **Safety invariant:** Two concurrent `PUT` updates carrying the same `If-Match` ETag must never both succeed and silently overwrite each other (no lost update), and weak ETags (`W/"..."`) must never satisfy `If-Match`.
