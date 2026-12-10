# platform/refresh — background refresh

One mechanism for keeping remote data fresh without anyone pressing refresh.
Callers today: the model catalogs (`services/ai-sources`) and the command-line
tool catalog (`store/backend/cli-catalog-sync.ts`). A new background refresher
uses this module instead of its own timer, freshness window or retry rule.

## Pieces

| Export | What it decides |
|---|---|
| `RefreshSchedule` | Whether a refresh is due: fresh for `freshMs` after a success; after a failure retried in `retryMs`, doubling per further failure up to `maxRetryMs` when given (flat otherwise). `run(task)` runs one refresh at a time — a second call while one runs gets the same promise — and settles the schedule from the outcome. |
| `KeyedRefreshSchedule` | The same per key (one per model source), with `retain` to forget removed keys. |
| `watchAppSignals` | The moments worth asking at: a Halo window gains focus, or the machine wakes (signalled 10 s later, repeated wakes collapsed, so the network has reconnected). A signal only asks; the schedule decides whether a request is made. |
| `startRefreshBackstop` | A jittered, unref'd timer for machines whose window rarely gains focus. |

## Rules

- **Event-driven first.** Refreshes happen at startup, focus, wake and when the
  person opens the screen that shows the data. A backstop timer is only for
  data that must arrive on an unattended machine.
- **Nothing for people who do not use the feature.** A caller attaches signals
  and timers only once it knows there is something to refresh (the CLI catalog
  waits for the store to declare one); the module starts nothing on import.
- **The schedule never makes a request.** Callers own the request, its
  logging and what a failure means; the schedule only answers "due?" and
  remembers the outcome.

## Not here (yet)

The updater, announcements and the store's upgrade check keep their own
timing; moving them here is tracked separately.
