---
paths:
  - "src/adapters/ui/notification-*.ts"
  - "src/application/notification-routes/**"
  - "src/application/notification-delivery.ts"
  - "src/application/presentation/**"
---

# Notification Routes (#1250)

Split out of `ui-panels.md` (#2005), whose Notifications section holds the delivery rules (queue, log,
`deliver(civId, …)` with an explicit recipient).

`src/adapters/ui/notification-routing.ts` no longer exists — there is no barrel; import the router for the event family you need (direction pinned by the `notification-*` rules in `architecture/module-rules.mjs`, exports by `tests/adapters/ui/notification-routes-modules.test.ts`). Five leaves sit below eight independent domain routers in `src/application/notification-routes/`:

| Module | Owns |
|---|---|
| `notification-sink` | The `NotificationSink` type every router writes through. It also names the toast stingers (`CrisisToastCue`, `WonderLossToastCue`) that `src/adapters/audio/sfx-catalog.ts` must define. |
| `notification-audience` | `getNotificationTargetsForEvent` — **the audience authority** for events whose recipients are derived from state. One asker today (`map-routes`); adding another is a reviewed edit to the `notification-audience-has-one-asker` rule. |
| `espionage-notification-audience` | The recipients and roles of each espionage event (#1201); read by `espionage-routes`. |
| `legendary-wonder-notifications` · `strategic-warning-presentation` | Copy that `world-routes` delivers. |
| `map-routes` · `empire-routes` · `diplomacy-routes` · `combat-routes` · `crisis-routes` · `religion-routes` · `espionage-routes` · `world-routes` | Copy and recipients for their own event family. They never import each other (a shared audience or wording rule belongs in a leaf), never import `app`/`renderer`/`input`/`presentation`, and no system imports them. |

A new notification goes in the router for its domain; it states its recipient rule in a comment, passes the viewer-safety harness (`ui-panels.md` → Viewer Safety Contract) if it names a foreign actor, and is delivered through `deliver(civId, …)`. `describeWarReason` and `TREATY_LABELS` live in `diplomacy-routes` because the diplomacy panel reads the same strings.

