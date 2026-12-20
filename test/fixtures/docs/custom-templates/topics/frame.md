### `frame`

A frame. Fixed `width`/`height` apply first, then the flexible bounds.

| Field | Type | Default | Range | Notes |
|---|---|---|---|---|
| `width` | number |  | 0...10000 | Fixed width in points. |
| `height` | number |  | 0...10000 | Fixed height in points. |
| `min_width` | number |  | 0...10000 |  |
| `max_width` | number |  | 0...10000 |  |
| `min_height` | number |  | 0...10000 |  |
| `max_height` | number |  | 0...10000 |  |
| `expand_width` | bool | `false` |  | Take all offered width (an unbounded maximum). Conflicts with `max_width`. |
| `expand_height` | bool | `false` |  | Take all offered height. Conflicts with `max_height`. |
| `align` | enum: `center`, `leading`, `trailing`, `top`, `bottom`, `top_leading`, `top_trailing`, `bottom_leading`, `bottom_trailing` | `"center"` |  | Where the content sits inside the frame. |
