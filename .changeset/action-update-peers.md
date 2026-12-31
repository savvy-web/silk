---
"@savvy-web/silk-action": minor
---

## Features

An `update` operation now reports the required peer dependencies it leaves unmet that were not unmet before it.

* The report, the log and the job summary name them, or say that the two states could not be compared
* A comparison that cannot be completed, or takes too long, never fails the update
