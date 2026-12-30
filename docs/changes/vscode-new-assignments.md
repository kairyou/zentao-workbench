# New assignment notifications

## Behavior

Notify the signed-in user when a previously absent pending task or Bug appears in their direct assignments. This includes newly created work and existing work assigned to them. Match the normalized assignee account, not its display name; participant-only tasks and other members' or project lists do not qualify. Stories and terminal items are excluded. This detects changes between complete snapshots, not every intermediate assignment event; an item assigned away and back between checks cannot be detected.

The first successful live snapshot per normalized server/account establishes a silent baseline. Persist only the current assignment keys, independently from list caches and deadline notifications. Restarts reuse that baseline. A successful empty snapshot is authoritative; errors, incomplete pagination, cached/offline data and superseded reads never advance it. An item observed leaving and later returning can notify again. Changing identity uses its own baseline and invalidates pending notification actions.

Check every five minutes while the ZenTao module is active, including when its sidebar is hidden. Reuse the existing complete personal assignment read, with no per-item detail requests or new server integration. Coalesce concurrent checks and check on window focus at most once per minute. Keep deadline/status-check reminders on their existing fifteen-minute cadence. Turning off `devToolkit.reminders.newAssignments` stops these background reads and silently updates the baseline on other successful reads, so re-enabling does not replay disabled-period work. VSCode must be running and connected.

Single-item notifications include the type, ID and title and open that detail on request. Multiple new items produce one task/Bug count notification, with a picker to choose a detail. Save the baseline before displaying; notification dismissal must not hold the polling scheduler. Display only safe text. Ignore/snooze remain deadline-reminder controls and do not suppress a new assignment event. Notification actions read only and never submit lifecycle changes.

## Implementation and validation

Keep polling and assignment observation in an Extension Host notifier, separate from deadline rules. Observe live manual/automatic personal refreshes too, so those reads cannot consume a new item silently. Share persisted baselines between windows and reread before comparison; global-state synchronization is best effort across processes, not an atomic exactly-once delivery guarantee. Bound retained identities and serialize local baseline writes. Disposing the module or switching account drops late results and actions.

Regression tests cover initial/empty baselines, new and transferred assignments, identity versus duplicate names, task/Bug ID collisions, aggregation and selection, restart, server/account isolation, failed reads and recovery, concurrent checks, pending notification dismissal, disabled mode, timers, and disposal/identity changes. Host integration verifies hidden-sidebar polling and that member/project lists cannot drive notifications.
