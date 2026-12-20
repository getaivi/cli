### `progress_bar`

A progress bar, segmented or not, as the built-in progress templates draw it: with `segments`, the fill runs through one segment and then the next, also between a widget's timeline entries. The pair of `progress_ring`.

Group: `core`. Modifiers: yes. Surfaces: widget and activity.

| Field | Type | Default | Range | Notes |
|---|---|---|---|---|
| `value` | number |  | -1000000000000.0...1000000000000.0 | **Required.** A value in the sender's units. A fraction; drawn as 0 below 0 and as 1 above 1. |
| `bar_fill` | paint | `"tint"` |  |  |
| `height` | number |  | 1...40 |  |
| `shows_labels` | bool | `false` |  |  |
| `spacing` | number |  | 0...10000 |  |
| `style` | enum: `progress`, `remote` | `"progress"` |  |  |
| `segments` | list of object: `bar_segment` (1 to 4) |  |  | May be computed as a whole. Splits the bar as the built-in progress activity does; with it `value` is the overall progress. |
| `display` | enum: `split`, `layered` | `"split"` |  | How `segments` are laid out. |
| `label_fill` | paint |  |  | The segment labels' colour. Default: the surface's foreground, in light and dark. |
