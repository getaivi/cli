### Paints

A paint is a string or an object.

**Strings:**

- A **role**, resolved by the renderer for the mode and appearance: `primary`, `secondary`, `tertiary`, `quaternary` (the system's foreground levels), `tint` (the template's accent, root `tint`), `hero`, `state`, `name`, `meta`, `chip_glyph`, `chip_fill`, `bar`, `track` (the paints the built-in templates use for those parts), and `clear`.
- A **palette name**: `red`, `orange`, `yellow`, `green`, `mint`, `teal`, `cyan`, `blue`, `indigo`, `purple`, `pink`, `brown`, `gray`, `gray2` to `gray6`, `white`, `black`.
- `#RRGGBB` or `#RRGGBBAA`: sRGB, hex digits in either case.

Nothing else is a paint string: not `grey`, not `#FFF`, not `rgb(...)`. A literal that is not one is `field.paint`; a computed string that is not one is a field failure.

**Objects** (shape `paint_object`), with exactly one of:

- `color` with `opacity`, and optionally `over` (an opaque colour to pre-mix on, for surfaces that do not blend);
- `gradient` (`linear`, `radial` or `angular`) with `stops` and its geometry fields.

`color` and `over` are **colour strings**: a role, a palette name or hex, written literally or computed. An object there is `field.type`, and a string that is not a colour `field.paint`, for a literal and for a computed value alike.

A stop is a colour string, a `gradient_stop` (`{fill, at}`), or a paint object of the `color` form. The `fill` of a `gradient_stop` is a colour string or a paint object of the `color` form (`{color, opacity}`, its `color` a colour string), so a stop can have a role or palette name, an opacity and an explicit position at once: `{"fill": {"color": "tint", "opacity": 0.6}, "at": 0.5}`. A gradient is never a stop and never a stop's `fill`: `field.type` at the stop or at the `fill`, for a literal and for a computed value alike.

So paints do not nest without end: the deepest typed value in spec 1 is a field holding a paint object, holding `stops`, holding a stop object, holding a `fill` object, holding scalars. An implementation needs no depth limit of its own for converting literal or computed objects; five levels of objects and lists below a field is the most the object shapes allow.

A device draws a palette name with the platform's system colour of that name, which may differ slightly between OS versions. For the colour functions (`aivi docs functions`) and for reference renderers, the palette has these fixed sRGB values:

| Name | Light | Dark | Name | Light | Dark |
|---|---|---|---|---|---|
| `red` | `#FF3B30` | `#FF453A` | `pink` | `#FF2D55` | `#FF375F` |
| `orange` | `#FF9500` | `#FF9F0A` | `brown` | `#A2845E` | `#AC8E68` |
| `yellow` | `#FFCC00` | `#FFD60A` | `gray` | `#8E8E93` | `#8E8E93` |
| `green` | `#34C759` | `#30D158` | `gray2` | `#AEAEB2` | `#636366` |
| `mint` | `#00C7BE` | `#63E6E2` | `gray3` | `#C7C7CC` | `#48484A` |
| `teal` | `#30B0C7` | `#40C8E0` | `gray4` | `#D1D1D6` | `#3A3A3C` |
| `cyan` | `#32ADE6` | `#64D2FF` | `gray5` | `#E5E5EA` | `#2C2C2E` |
| `blue` | `#007AFF` | `#0A84FF` | `gray6` | `#F2F2F7` | `#1C1C1E` |
| `indigo` | `#5856D6` | `#5E5CE6` | `white` | `#FFFFFF` | `#FFFFFF` |
| `purple` | `#AF52DE` | `#BF5AF2` | `black` | `#000000` | `#000000` |

Root `tint` MUST be a concrete colour. A literal role or paint object is `field.paint`; a computed value that is a role, a paint object or any other string that is not a palette name or hex is a failure of the root field with code `field.paint` (another type: `field.type`), and the tint is then the default, as it is when `tint` is absent or null. The default tint is the app's accent in a widget and white in a Live Activity: an activity is drawn on the system's dark card, where the built-in activities draw their parts white, and the app's accent is not part of it.

Paint field names follow one rule: `fill` paints a node's content, `stroke` its outline, and `<part>_fill` a named part (`track_fill`, `border_fill`, `cell_fill`). `full_color_fill` is the one mode-conditional paint: it replaces `fill` only when `$mode` is `full_color` and the content is neither stale nor dimmed, which is where a sender-chosen colour belongs, because tinted and vibrant modes recolour everything. The condition under which `full_color_fill` applies is `$mode == 'full_color' and not $stale and not $env.dim`, and a template may test it (once, in a root `let`, when it needs it in many places).

**Aivi's Tinted appearance is not offered for custom templates**. It is an Appearance option of the built-in widgets that paints the widget's plate with its tint and draws the content light; a custom widget is always drawn as its template writes it, so `$mode` and the condition above describe everything a template meets. The system's tinted and clear Home Screens are a different thing: they are the `accented` mode (`aivi docs families`).

**Text contrast.** Text is easy to read when its contrast ratio (WCAG 2) with what is behind it is at least 4.5:1, and 3:1 for large text, such as a hero number, and for a symbol that carries meaning. The roles follow the appearance. A palette name keeps its hue in both appearances, and most palette colours are too light for text on a light background: with the values above, only `indigo` (5.6:1) and `black` reach 4.5:1 on white, while `green` is 2.2:1, `orange` 2.2:1 and `yellow` 1.5:1. On black, every palette colour reaches 4.5:1 except `indigo` (4.1:1; `#7D7AFF` is 6.1:1), `gray2` to `gray6` and `black`. So pick a colour for text per appearance (`aivi docs system-names`), with a darker shade in the light one; where a colour belongs only in full colour, put it in `full_color_fill`:

```json
{"type": "text", "text": "{status}", "fill": "secondary", "full_color_fill": "=$env.dark ? 'green' : '#177A33'"}
```

The shades below reach 4.5:1 on white and on `gray6`. These ratios are against white and black: a grey or tinted background, and the wallpaper behind a banner whose `background_tint` is not opaque (`aivi docs activity`), lower them, so check them where the text is drawn.

| Name | Light on white | Darker shade for text in Light | Its ratio on white | Dark on black |
|---|---|---|---|---|
| `red` | 3.5:1 | `#C4291C` | 5.7:1 | 6.2:1 |
| `orange` | 2.2:1 | `#A85200` | 5.4:1 | 10.2:1 |
| `yellow` | 1.5:1 | `#7A5C00` | 6.3:1 | 14.9:1 |
| `green` | 2.2:1 | `#177A33` | 5.4:1 | 10.4:1 |
| `mint` | 2.1:1 | `#007A73` | 5.2:1 | 13.9:1 |
| `teal` | 2.6:1 | `#00788C` | 5.2:1 | 10.6:1 |
| `cyan` | 2.5:1 | `#0071A4` | 5.4:1 | 12.2:1 |
| `blue` | 4.0:1 | `#0066D6` | 5.4:1 | 5.8:1 |
| `indigo` | 5.6:1 | (not needed) | | 4.1:1 |
| `purple` | 4.1:1 | `#8944AB` | 6.0:1 | 6.0:1 |
| `pink` | 3.6:1 | `#D30F45` | 5.4:1 | 6.0:1 |
| `brown` | 3.5:1 | `#7F6545` | 5.5:1 | 6.8:1 |
| `gray` | 3.3:1 | `#6C6C70` | 5.2:1 | 6.4:1 |
