# Stopping sandboxes after authority loss

An ordinary sandbox already in `stopping` with a durable stop request can lose
its owner's membership or its original provider credential. Automatic reconciliation
then records **Operator cleanup required** in `lifecycle_error` and closes the
automatic retry loop (`reconcile_after = infinity`). This is an actionable
operator hold, not a successful stop. Status, stop request, generation, retained
machine identity and physical-outcome timestamps remain unchanged.

This does not grant the removed owner any new authority. Do not restore membership,
borrow another user's credentials, create a replacement machine, or discover a
machine by a mutable name to clear this condition.

A staged Modal stop also enters this hold if allocation or physical identity
evidence still conflicts at the dispatch deadline. **Keep the actor attached and
the stop pending until the stop worker settles the job.** Recording exit
early lets a durable wake detach the actor and invalidate the staged job.
Use the staged recovery path below even if an operator has confirmed physical exit.

## Trusted operator procedure

This procedure requires an authorized infrastructure operator; it is not a user API
or permission bypass. Do not execute it as part of a PR or an audit.

1. Record the sandbox UUID, lifecycle generation, stop generation, exact persisted
   provider machine ID and original provider binding. For Modal include the immutable
   workspace/environment/App; for Boat include the original account. Confirm there
   is no active activity or reconciliation lease. For a shared stop job also
   record its ID, generation, deadline, checkpoint, staged output and any actor
   attachment. Check its lease too. Keep the retained data.
   If allocation or physical evidence conflicts, or normal authority is
   unavailable for a staged Modal stop, leave the hold in place and
   escalate to the original provider/account operator before taking any action.
2. Use separately authorized operator access to **that original provider identity**
   to observe and, if needed, stop only that exact machine. If that identity cannot
   be recovered, leave the hold and escalate to the provider/account operator.
   Transport failures, missing credentials and SQL status are not proof of exit.
3. Record provider evidence of confirmed stop or definitive absence for that exact
   identity in the operator incident record. Do not infer absence across accounts.
   Before publishing a Boat stop, obtain an archived observation for that exact
   machine in its original account. Require snapshot availability, no current
   stop or pending or failed snapshot attempt, and a snapshot verification time
   at or after the reported stop time (use the successful completion time when
   Boat omits the verification time). Confirm that the data has not expired and
   snapshots are enabled. If any of this evidence is unknown, leave the hold.
4. In one transaction lock the original sandbox and any corresponding stop job.
   Compare the recorded lifecycle generation, stop generation, provider binding,
   exact machine ID and pending stop request. Require status still `stopping` or
   `failed` with a pending stop and no live activity, reconciliation or job lease.
   Recheck the job and its evidence and verify any actor is still attached to
   the same sandbox and generation. Abort and investigate any change. Never
   publish an old observation over a resumed generation. Choose one path below.

### Staged Modal recovery

For a queued Modal stop with staged output or completed capture, require verified
original allocation and physical evidence and legitimately restored normal
authority. If any proof, attachment or authority is missing, preserve the hold
and escalate to the original provider/account operator. Never recreate the job.

Under the step 4 guards, clear the hold diagnostic and set `reconcile_after` and
that same job's `run_after` to now. Preserve status, pending request, actor
attachment, exit timestamps, attempts, deadline, checkpoint and output. Do not
mark the sandbox stopped or detach the actor. After expiry the worker can only
observe and settle. Verify that the worker confirmed exit and completed the
original job. Check the capture evidence recorded in step 1.

- With staged `outcome.output`, verify that settlement queued exactly one
  output publication in the same transaction.
- With `modal_capture_complete=true` and no `outcome.output`, expect no
  publication from this job. A missing output directory or an exhausted capture
  budget can leave only the completion marker.

### Other stops, including Modal without a staged capture

With confirmed evidence set status stopped (for Boat, definitive absence never
authorizes this transition), stopped_at to the evidence time, stop_requested_at
null, lifecycle_error null, and clear reconciliation leases. On a failed sandbox
with live compute, preserve its failure status and record the confirmed exit
instead. If a Modal stop job is parked at that generation, set its `run_after`
to now in the same transaction so it can retire. Keep retained identity and data.

For Modal with legitimately restored normal authority, the operator may instead
requeue under the same step 4 guards without manually recording exit. Clear the
hold diagnostic and set `reconcile_after` and any corresponding queued stop job's
`run_after` to now. Preserve generation, deadline and checkpoint evidence.
Requeueing alone never proves physical exit.

Boat stops run as one generation-bound job. The absolute deadline for that job does not restart when provider authority changes. For a held Boat job, follow the exact-identity procedure above. Check the shared job lease as well as activity and reconciliation leases before using operator authority.

Docker-host reservations use their separate authenticated host mailbox/TTL cleanup
path and are never claimed by this Boat/Modal worker. This change neither grants
removed-user access on Docker nor substitutes a different host identity.
