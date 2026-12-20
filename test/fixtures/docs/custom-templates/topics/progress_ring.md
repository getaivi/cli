### `progress_ring`

A small progress ring with an optional icon.

Group: `activity`. Modifiers: yes. Surfaces: activity.

| Field | Type | Default | Range | Notes |
|---|---|---|---|---|
| `value` | number |  | -1000000000000.0...1000000000000.0 | **Required.** A value in the sender's units. A fraction; drawn as 0 below 0 and as 1 above 1. |
| `stroke` | paint | `"tint"` |  |  |
| `icon` | icon |  |  |  |
| `size` | number | `24` | 8...200 |  |
