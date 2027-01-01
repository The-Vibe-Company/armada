# Held Modal volume creation

A launch with `outcome.result = modal_volume_settlement_required` has exhausted its
budget without proof that every volume create settled. The launch and dependent
wake jobs park with a future `run_after`. The actor stays attached, including
after archive. Check the launch outcome and actor `last_error` after a lost
commit reply. A log alone cannot confirm a committed hold.

Only an authorized infrastructure operator can release this hold.

1. Record the job, lease epoch, full machine checkpoint, sandbox and lifecycle
   generation, actor and attachment generation, volume and mount, and original
   owner, workspace, environment, App, deployment and physical key. Verify the
   allocation intent. Fence all earlier workers and establish that no compute
   was dispatched. Preserve the data.
2. Obtain and record operation-specific evidence from the original provider
   account that **every** possible create finished or was definitively refused,
   or prove that none could have been dispatched. Legacy journals may have
   multiple writers. Verify storage ownership before permitting cleanup.
   Name presence, absence, cancellation and elapsed time prove none of this.
   If evidence is incomplete, leave the hold and escalate to the provider.
3. Under an authorized incident repair transaction, lock and recheck the actor,
   sandbox and affected jobs. Require the same attachment, placement, identity,
   generations, lease epoch and exact provisioning checkpoint, a starting
   sandbox without a machine or enrolment, the queued hold and no live leases.
   Abort on any change. With the evidence above, retire only the settled
   provisioning checkpoint, retain the incident evidence, and requeue the same
   launch for reconciliation with `outcome.result = modal_launch_reconciling`.
   Wake the matching parked actor jobs in the same transaction and clear only
   this diagnostic. Preserve attempts and deadlines. Let normal launch failure
   and archive handling perform cleanup. Never detach or delete by hand.
