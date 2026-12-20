# Aivi custom templates: datasheet

The language at a glance. `aivi docs <topic>` prints one section of it (`aivi docs expressions`), a node kind (`aivi docs hstack`), an object shape (`aivi docs frame`) or a whole example (`aivi docs examples`); `aivi docs --list` lists them all.

## Document

A template is one JSON object, at most 131,072 bytes.

| Root field | Purpose |
|---|---|
| `$schema` | Required: `https://docs.getaivi.app/schema/custom-template/v1.json` |
| `inputs` | The values the template takes (a JSON Schema dialect) |
| `actions`, `assets` | Declared press actions; pictures uploaded with the template |
| `let`, `fn`, `defs` | Named values, functions (`fn.name(...)`), reusable subtrees (`use`) |
| `families`, `a11y_label`, `a11y_value`, `tint`, `background`, `margins`, `images` | Widget sizes, what VoiceOver says, accent, container, picture budget. With `body`, `families` and `a11y_label` are required; a label that computes to null or fails says `$name` |
| `body`, `fallback` | The widget tree; what to draw when a render is over budget |
| `activity` | `{regions, a11y_label, a11y_value, background_tint, keyline_tint, fallback}` for a Live Activity; `regions` and `a11y_label` are required |
| `note`, `meta`, `x-*` | Comment; tool data; extension fields |
| `strings`, `default_language` | The template's own words in each language, read with `t(key, {name: value})`: `aivi docs strings` |
| `scenarios`, `default_scenario` | **Required.** Named previews: `{"Night": {"values": {...}, "at": "2026-07-17T23:30:00Z"}}`, 1 to 16, literal only, checked against `inputs`, no urls. `system` sets how old a scenario's values are, for its pictures only: `{"Stale": {"system": {"updated_ago": 3600, "stale_after": 1800}}}` gives `$updated_at` an hour before `$now`, `$stale_after` 1800 and `$stale` true (`updated_ago` 0 to 31,536,000 s; `stale_after` 60 to 604,800 s; `$stale` is worked out, never written). Without it a picture has `$updated_at` null and `$stale` false. `default_scenario` names the **default scenario** (required with more than one; with one, that one): the sample values (Discover, the template page, a new widget's start, the example lint), setting every required input, its `at` the instant they are for. The others need not set required inputs. Shown as chips in the app's preview; never read by a renderer. The only place for sample values. A version is released only when its sample values set every required input |

A node is `{"type": kind, ...fields}`. Every node may have `id`, `note`, `let`, `show`, `fallback`.

**One rule for expressions:** a string starting with `=` is an expression; anything else is a literal of the field's type. Text fields also interpolate `{expression}`; `{{` and `}}` are literal braces.

## Node kinds by capability group

| Group | Kinds |
|---|---|
| `structure` | `family` `mode` `when` `each` `use` `group`; also a `let` anywhere, root `fn` and `defs`, so a template with a `let` needs `structure` |
| `core` | `vstack` `hstack` `zstack` `grid` `fits` `geometry` `spacer` `divider` `clear` · `text` `value` `hero` `symbol` · `icon_chip` `dial` `gauge` `stat_row` · `progress_bar` · `accessory_circular` `accessory_inline` `accessory_header` `corner_hero` `corner_glyph` · `table` `table_row` |
| `shapes` | `rect` `rounded_rect` `circle` `capsule` `ellipse` `arc` `line` `path` `vector` |
| `marks` | `plot` (line, area, bar, point, rule) `sparkline` |
| `cells` | `cells` |
| `time` | `timer_text` `timed_progress` |
| `images` | `image` |
| `controls` | `button` `toggle` `action_tile` `action_placeholder` `link` |
| `activity` | `activity_icon` `progress_ring` `compact_value` `narrow_value` `activity_picture` `activity_reading` `activity_stats` `activity_actions` |
| `effects` | modifiers `blur` `mask` `shadow` `glow` |

For rows of values that line up, use `table`: entry n of each `table_row` is the cell of column n, whatever the other entries draw, and columns are in points, `fit` or `fill`. A `grid` fills its rows in order, so a child that is not drawn moves the later ones into other columns.

For commands, paths, host names and other text that must read as written, give the `text` `line_break: 'word'`: its lines then break only at white space, never after `-` or `/`, and a word longer than the line breaks where the line is full, with no hyphen.

A `text`'s `runs` each draw in the node's font unless they set their own (`font`, `font_size`, `font_weight`, `font_design`, `font_width`). A run with `show: false` or null does not exist for that render: an optional symbol and the space after it are two runs with the same `show`. `strikethrough` draws a line through a text or a run. `text_box: 'cap'` on a one-line `text` or `timer_text` that does not shrink (`max_lines: 1`, no `min_scale`) makes its box run from its capitals' top to its baseline, so `top` and `center` align what the eye sees; `baseline_offset: 'cap'` raises a small run to the top of the largest run's capitals. A `spacer` takes `max_length` beside `min_length`. A column `width` may be an expression.

48 modifiers apply in a fixed order (text style, fill, layout, frame, padding, background, border, overlay, clip, shadow, offset, flags, accessibility); `modifiers: [...]` adds more in list order.

## Expressions

Pure and total: no loops, no recursion, no I/O.

| | |
|---|---|
| Types | null, bool, number (finite double), string, array, object, date, url (opaque) |
| Literals | `42` `1.5e3` `'text'` (`''` is a quote) `true` `false` `null` `[a, b]` `{k: v}` |
| Operators, loosest first | `c ? a : b` · `or` · `and` · `not` · `== != < <= > >=` (no chaining) · `??` · `+ -` · `* / %` · unary `-` · `.name` `[i]` calls |
| Dates | `date - date` is the seconds between them, a number: `ends - $now` is the time left (negative once `ends` has passed). `date + n`, `n + date` and `date - n` move a date by `n` seconds: `$now + 3600` is an hour from now. `< <= > >=` compare two dates. `n - date` and `date + date` are `eval.type` |
| Null | Propagates through arithmetic, ordering and functions; `??` replaces it; in a condition it is false |
| Types are strict | No implicit conversion; a wrong kind is `eval.type`; absent or out of range is null |
| Lambdas | `x => e`, `(x) => e`, `(x, i) => e`, only as function arguments |
| Names | Inputs, lets, parameters, `as` names, lambda parameters share one namespace; no shadowing; unknown names are errors |

To see what an expression gives, ask the phone: `aivi eval 'round(2.5)'` gives its value and type, or its error, from the renderer's own code. `--template FILE` adds the template's inputs (its default scenario's values), lets and `fn`; `--family` or `--region` sets `$family`, `$env.width` and `$env.height` as in a render of that size. Check an expression this way before writing it, rather than drawing a widget to find out.

Several agents can share one phone: each git worktree is its own session automatically (`--session NAME` names another), and `aivi render` keeps the scenario, mode and page the person picked on the phone (`--show` puts a render in front).

Every picture and report comes from the Aivi app on the phone, so it shows what that build draws: `aivi status` names the build (`phone.app` with `--json`). A size, region or picture missing from a render usually means an older Aivi on the phone; the render's note names the version it runs.

## Functions

| Group | Functions |
|---|---|
| Numbers | `abs` `min` `max` `sum` `avg` `clamp` `round` `floor` `ceil` `sqrt` `pow` `mod` `sin` `cos` `atan2` `lerp` `norm` `remap` `num` |
| Strings | `len` `str` `upper` `lower` `capitalize` `trim` `contains` `starts_with` `ends_with` `replace` `split` `join` `pad_start` `pad_end` `truncate` `repeat` `flag` `slice` |
| Arrays, objects | `first` `last` `reverse` `concat` `range` `sort` `sort_by` `index_of` `index_of_min` `index_of_max` `map` `filter` `find_index` `any` `all` `keys` |
| Dates | `date` `start_of_day` `add_days` `same_day` `date_part` `format` |
| Colours | `mix` `color_scale` `step_scale` |

`aivi docs <function>` gives one function's arguments, result, edges and an example (`aivi docs range`); `aivi docs functions` gives all of them, and `aivi docs fn` the functions a template declares itself. Angles are in degrees: `sin(90)` is `1`. `format` writes numbers, durations and dates as text: see Formatting.

## Formatting

`format(x, {style, ...})` writes a number or a date as text in the viewer's language. The examples are in English; other languages use their own words, separators and order. Negative seconds count as 0 for `clock` and `duration`. `format(null)` is null; a value that is not a number or a date is `eval.type`; an option the style does not take is `eval.option`: `format(60, {style: 'duration', max_fraction: 1})`.

| Number style | Reads | Example |
|---|---|---|
| `decimal` (the default) | Up to 3 decimals; `grouping: true` adds thousands separators | `format(1234.5678)` is `1234.568` |
| `percent` | The number as written, with `%`. It does not multiply by 100: a fraction 0...1 must be multiplied first | `format(43, {style: 'percent'})` is `43%` |
| `compact` | A large number shortened, with 1 decimal | `format(1234567, {style: 'compact'})` is `1.2M` |
| `clock` | Seconds as `m:ss`, or `h:mm:ss` from one hour, cut to the whole second. Past an hour it can be misread as a time of day | `format(3420, {style: 'clock'})` is `57:00`; `14220` is `3:57:00` |
| `duration` | Seconds as the two largest of days, hours and minutes, in short units: rounded to the nearest minute (59 s is `1m`, 29 s is `0m`), and from one day to the nearest hour. `units`, `max_units` and `unit_width` change that (below) | `format(14220, {style: 'duration'})` is `3h 57m`; `3420` is `57m`; `90061` is `1d 1h` |

Number options: `min_fraction` and `max_fraction` (0 to 15; `max_fraction` is 3 by default, 1 for `compact`), `grouping`, `sign: 'always'` (`format(5, {sign: 'always'})` is `+5`), `currency`, `unit`. `clock` takes no other option. **The sign is the viewer's language's**: a hyphen-minus (U+002D) in English and German, U+2212 in Swedish (`−3 km`); checks off the phone write U+002D.

**Durations.** `duration` takes three options of its own: `units`, the units it may write (1 to 4 of `'day'`, `'hour'`, `'minute'`, `'second'`; default `['day', 'hour', 'minute']`), `max_units`, how many of them at most, the largest first (1 to 4, default 2), and `unit_width` (`'narrow'`, the default, `'abbreviated'` or `'wide'`). Without them it writes the defaults: days, hours and minutes, at most two of them, in narrow units. `format(1080, {style: 'duration', units: ['minute']})` is `18m` and `3900` is `65m`; `format(3900, {style: 'duration', max_units: 1})` is `1h`; `format(45, {style: 'duration', units: ['minute', 'second']})` is `45s`; `format(3900, {style: 'duration', unit_width: 'abbreviated'})` is `1 hr, 5 min` and with `'wide'` `1 hour, 5 minutes`. It rounds half away from zero to the smallest unit shown. `units` may come from data. `timer_text` takes `units` and `max_units` on `relative` (`aivi docs timer_text`), never `unit_width`.

**Units.** `unit` writes a quantity, its symbol or name, its spacing and its plural in the viewer's language: `format(312, {unit: 'km'})` is `312 km`. Write the unit by its symbol, as Home Assistant spells it (`km`, `°C`, `kWh`), or by its name (`kilometer`): the same unit either way. With `unit_width: 'narrow'` it is `312km`; with `'wide'` `312 kilometers` (`1 kilometer`). Thousands separators are on (`format(1234.5, {unit: 'km'})` is `1,234.5 km`; `grouping: false` turns them off). It never converts: 312 km is 312 km in every country, as the sender sent it.

| Kind | Symbol (name) |
|---|---|
| Length | `mm` `cm` `m` `km` `in` `ft` `mi` (`millimeter` `centimeter` `meter` `kilometer` `inch` `foot` `mile`) |
| Speed | `m/s` `km/h` `mph` (`meter-per-second` `kilometer-per-hour` `mile-per-hour`) |
| Power, energy | `W` `kW` `kWh` (`watt` `kilowatt` `kilowatt-hour`) |
| Temperature | `°C` `°F` (`celsius` `fahrenheit`) |
| Area, volume | `m²` `ft²` `mL` `L` `m³` (`square-meter` `square-foot` `milliliter` `liter` `cubic-meter`) |
| Mass | `g` `kg` `lb` (`gram` `kilogram` `pound`) |
| Data (powers of 1,000) | `kB` `MB` `GB` `TB` (`kilobyte` `megabyte` `gigabyte` `terabyte`) |
| Time | `s` `min` `h` (`second` `minute` `hour`) |
| Percent | `%` (`percent`): the same as `style: 'percent'` |

- **Exact spelling.** `m` is the metre; the minute is `min`. Case matters (`KM` and `m2` are refused when written), and `°` alone is not a unit. A unit not in the table gives null, from data: guard it, `format(x, {unit: u}) ?? format(x) + ' ' + u`. A null unit writes the plain number.
- **From Home Assistant**, pass the entity's `unit_of_measurement` through, after checking its `device_class`: Home Assistant writes months as `m` too, and days, weeks and years (`d`, `w`, `y`) are not units here.
- **The narrow form is the viewer's language's**, so check it in a render: en-US writes `6′` for feet, `3″` for inches, `3#` for pounds, `72°` for Fahrenheit and `18m` for 18 minutes.
- **Not with** `currency`, `compact`, `percent`, `clock`, `duration` or a date (`eval.option`). A price per kWh is the amount with the sender's unit beside it (Money, below).

**Money.** `currency` takes an ISO 4217 code, from data or written, and writes the number as an amount in that currency, in the viewer's language: the symbol, its side, the spacing and the separators are the phone's (en-US `$842.00`, de-DE `1.234,50 €`, en-SE `842,00 US$`). Checks made off the phone (the validator, the share pictures) write the code instead, and so do the examples below: `format(842, {currency: 'USD'})` is `USD 842.00`. The number is in the currency's main unit (dollars, euros, kronor). By default it has the currency's own decimals (2 for USD, 0 for JPY, 3 for KWD) and thousands separators; `max_fraction: 0` drops the cents (`USD 842`), `grouping: false` the separators. With `style: 'compact'` it is a short amount for large numbers: `USD 48.1K` here, `$48.1K` in en-US, `48,1 tn kr` in Swedish, `1,2 Mio. €` in German, which does not shorten thousands. Case is ignored (`'usd'` works). A code Aivi does not know (`'EURO'`, `'€'`, `'XYZ'`) gives null, so the text is empty: written in the template it is refused (`expr.bad_option`); from data, guard it, `format(total, {currency: code}) ?? format(total)`. A null code writes the plain number. Not with `percent`, `clock`, `duration` or a date (`eval.option`). Prices in öre, cents or pence per kWh are not currencies: format the number and draw the sender's unit beside it, `"{format(price, {max_fraction: 1})} {unit}"`. The symbol cannot be drawn apart from the digits: the amount is one string.

Date styles, at 15:05 on Sunday 15 November 2026 (the 12-hour clock in brackets): `time` `15:05` (`3:05 PM`) · `hour_minute` `15:05` (`3:05`, without the day period: add `period` where it is wanted) · `period` empty (`PM`) · `hour` `15` (`3 PM`) · `hour_number` `15` (`3`; the hour's digits alone, `09` or `9` at 09:05, for an axis: German `hour` writes `15 Uhr`) · `date` `Nov 15, 2026` · `date_time` `Nov 15, 2026, 15:05` · `month_day` `Nov 15` · `weekday` `Sun` · `weekday_long` `Sunday` · `month` `Nov` · `month_long` `November` · `day` `15` · `year` `2026` · `iso` `2026-11-15T15:05:00Z` (always UTC, the same in every language). Date options: `time_zone` (an IANA name; the viewer's by default) and `hour_cycle` (`h12` or `h23`; the viewer's clock setting by default).

**Text that counts by itself.** `format` writes the moment of the render. A widget is drawn for every minute it shows, so `format(ends - $now, {style: 'duration'})` there moves on each minute. A Live Activity is drawn when it starts and at each update, and not in between: its `$now` stands still (`activity.now` warns), so that text stays as it was until the next update. What counts between updates is drawn by the system: `timer_text` (`aivi docs timer_text`: `countdown` reads `57:00`, and `3:57:00` past an hour; `relative` reads `3 hours, 57 minutes`; `from_now` reads `in 18 minutes`), `timed_progress`, and an Aivi value with `formatter: 'time_until'` or `'time_since'` (`aivi docs value`). `timer_text` has no style in short units: `3h 57m` is `format`'s only, as of the last render.

## Translations

A template's own words in each language live in root `strings`: a table per language, each a key to a string. `t(key)` reads the key in the table the viewer's languages pick; `t(key, {name: value})` fills each `{name}` in it.

```json
"default_language": "en",
"strings": {
  "en": {"pause": "Pause", "left": "{time} left", "state.printing": "printing", "sales": {"one": "{n} sale", "other": "{n} sales"}},
  "de": {"pause": "Pause", "left": "noch {time}", "state.printing": "druckt", "sales": {"one": "{n} Verkauf", "other": "{n} Verkäufe"}}
}
```

```json
{"type": "text", "text": "{t('sales', {count: today, n: format(today)})}"},
{"type": "text", "text": "=t('state.' + state) ?? state"},
{"type": "text", "text": "{t('left', {time: format(remaining, {style: 'duration'})})}"}
```

- **Tags:** `en`, `de`, `pt-BR`, `es-419`, `zh-Hans`, `zh-Hant`, `sr-Latn`, spelled exactly so. `zh`, `yue`, `sr`, `pa`, `uz` and `az` need a script (`zh-Hant`, not `zh-TW`), and aliases are refused (`nb`, not `no`; `he`, not `iw`). 1 to 32 tables, 1 to 64 keys each, 256 characters a string, 32,768 bytes in all.
- **`default_language`** is the table drawn when none of the viewer's languages has one; required with more than one table.
- **Every table has every key of the default table**, no more: a missing or extra key is refused on save (`strings.incomplete`). There is no fallback between languages when it is drawn.
- **Keys** are `a-z 0-9 _ -` in parts joined by dots: `pause`, `state.printing`. Write a key as a string, `t('pause')`, or a string ending in a dot plus an expression, `t('state.' + state)`; nothing else (`strings.key`). A computed key that is no key gives null: give a default with `??`. Choose between known keys with two calls: `$control.on ? t('resume') : t('pause')`.
- **Placeholders** are `{name}`; `{{` and `}}` write a brace; anything else in braces is refused (`strings.placeholder`): a string holds words, never an expression. Every argument is written as a text template writes it (a number as `format(n)` with no options, in the viewer's language); a date must be formatted first. A call must pass every placeholder any language's string uses (`strings.argument`).
- **Plurals:** an object of CLDR categories (`zero`, `one`, `two`, `few`, `many`, `other`, with `other` required) in place of the string, chosen by the argument `count` under the table language's rules (CLDR 49): Polish needs `one`, `few`, `many` and `other`, Japanese a plain string. A plural in any language makes `count` required in every call. The count is read as written: `1.5` is not `one` in English, so choose with the number you show, `t('km', {count: round(d, 1), n: format(d, {max_fraction: 1})})`.
- **Which table:** the first of the phone's preferred languages that finds one (`de-CH` finds `de`; `pt-BR` finds `pt-PT` when that is the only Portuguese; `zh-TW` finds `zh-Hant`), else the default. Numbers and dates are then written in the table's language with the phone's region, clock and time zone (`de` on a Swiss phone writes `1’234`), and `$env.locale` says so. VoiceOver reads the labels in the table's language.
- **One phrase per key.** Word order is the translator's: `"{time} left"` and `"noch {time}"`. A word used in two places gets two keys; no `lower()` on a translated word. Names, labels and messages from the sender stay in the sender's language.
- **Right-to-left** tables (Arabic, Hebrew, Persian, Urdu) are drawn in a left-to-right layout, and a name or number inside the sentence may be reordered: keep it at the start or end, or in a text of its own (warning `lint.strings_rtl`).
- **Checking:** `aivi validate` names every missing key, unpassed argument and plural form a language needs (`lint.strings_category`); `aivi render --locale de-DE` draws one language, and the lint renders every table. A complete table is not a correct one: have a speaker read it.

## Time and refresh

A widget does not run on the device: the app draws it ahead of time as a timeline of moments, and the system shows each one at its time. A template has no refresh field, interval or schedule.

- **New values** draw the widget again: each push does.
- **A template that never reads `$now` or `$stale`** has one entry, drawn again when new values arrive.
- **A template that reads `$now` or `$stale`** anywhere, even in a branch that is not drawn, is drawn for the current minute and then for each minute after it. A minute becomes an entry when it draws differently from the entry before: `"{format(ends - $now, {style: 'duration'})}"` gives an entry every minute, and `"=$now >= starts ? 'Live' : 'Soon'"` one at the minute of `starts`. So a template gets an entry at a moment by comparing `$now` with it.
- **How far ahead:** the app draws at most 180 minutes ahead (30 on Apple Watch), keeps at most 60 entries, stops early when its time to plan runs out, and never reaches past 24 hours. It asks the system to plan again after at most 30 minutes, or at the first minute it did not cover. The system decides when: it grants a widget roughly 40 to 70 redraws a day, and the last entry stays on screen until then.
- **`$now` is a whole minute** in a widget, so nothing changes more often than once a minute: `date_part($now, 'second')` is always 0 there.
- **What counts by itself** is drawn by the system every second: `timer_text`, `timed_progress`, and an Aivi value with `formatter: 'time_until'` or `'time_since'`. Use one for time that must stay right between redraws: `{"type": "timer_text", "style": "countdown", "date": "=ends"}`. For `3h 57m`, use `format(ends - $now, {style: 'duration'})`: a widget gets it every minute, a Live Activity at each update.
- **A Live Activity** is drawn when it starts and at each update, and not in between: its `$now` stands still (`activity.now` warns).
- **A `timed_progress` is the system's** ring or bar, so only `stroke` changes it: `line_width` and `track_fill` do not apply (`lint.timed_progress_ignored` warns). The ring is thin, a tenth of its frame wide, on a track of the `stroke` colour at 35%; the bar is 4 points high on a grey track. For a ring of your own thickness, an `arc` whose `end` is computed from `$now` moves at each render.

## System names

| Name | Value |
|---|---|
| `$now` | The instant of the render, a date. In a widget, the whole minute being shown. On a Live Activity, the minute of its start or last update: it does not advance (`activity.now` warns) |
| `$updated_at`; `$stale`; `$stale_after` | When the values were last pushed (or null); whether they are older than the stale interval; that interval in seconds (or null). A preview, Discover and the template page have no pushes: they draw null, false and null, or what the scenario's `system` gives (`"system": {"updated_ago": 1500, "stale_after": 900}`: pushed 25 minutes before `$now`, stale after 15), so a scenario can show the data age and the stale look |
| `$name` | The widget's or activity's name, as its owner named it |
| `$family`; `$region` | The widget family, or the activity region, being drawn; null in the other kind |
| `$limited` | True in `compact_leading`, `compact_trailing` and `minimal` when the system limits the Dynamic Island's width (landscape, the iPhone Duo, beside another activity) |
| `$mode` | `full_color`, `accented` or `vibrant` |
| `$env.dark` | True when drawn dark. The Dynamic Island is always drawn dark, so it is true in `compact_leading`, `compact_trailing`, `minimal` and the `expanded_*` regions, and in `keyline_tint`. The Lock Screen banner (`lock_screen`, `background_tint`) is drawn dark on iOS 26 and later whatever the phone's appearance, so it is true there; iOS 18 draws the banner in the phone's appearance, so design it for dark first and keep it readable in light. In a widget and in `small`: the appearance the system draws it in. Pick colours with it: `"full_color_fill": "=$env.dark ? 'green' : '#177A33'"` |
| `$env.dim` | True when the system draws the template dimmed: the iPhone's Lock Screen in Always-On (a Lock Screen widget; a Live Activity's `lock_screen` and `background_tint`) and the Apple Watch with the wrist down (a watch widget; `small` in the Smart Stack). False in the Dynamic Island and `keyline_tint`, which are never dimmed. Drop bright fills and keep the one reading that matters: `"=$env.dim ? 'secondary' : 'green'"` |
| `$env.locale`; `.time_zone`; `.hour_cycle` | The viewer's language: the phone's first preferred language with its region setting (`de-DE`, `de-SE`), or the selected table's language with that region; time zone (`Europe/Stockholm`) and clock setting (`h12` or `h23`) |
| `$env.platform` | `ios`, `ipados`, `watchos`, `macos`, `visionos` or `reference` |
| `$env.width`; `.height` | The nominal size in points of the family or region (not the real size: `geometry` reads that) |
| `$env.interactive` | Whether a press of a control drawn here can be sent (`aivi docs actions`). A preview (`aivi render`, `aivi dev`, `aivi eval`, the app's previews) has the value of the surface it draws, and sends no press; `--no-interactive` gives false everywhere |
| `$control.on`; `.phase` | Inside a `button` or `toggle`: the state to show; `idle`, `pending` or `no_response` |

## Inputs

JSON Schema keywords, restricted: `type` (`string` `number` `integer` `boolean` `array` `object`, or `[T, "null"]`), `properties`, `required`, `items`, `maxItems` (required), `enum`, `minimum`, `maximum`, `minLength`, `maxLength`, `format`, `default` (root properties, never holding a url), `description`, `x-unit`, `x-renamed-from`. Root input names are identifiers, not keywords, and never `template` or `tap_url` (also not as a former name).

Formats: `date-time` (becomes a date), `date` (exactly `YYYY-MM-DD`, checked on push; becomes a date, 00:00 of that day in the viewer's time zone; scenarios do not move it), `uri` (becomes an opaque url: the only source of picture and pushed link URLs), `aivi-icon` and `aivi-value` (a string or the built-in object, members in snake_case or the Live Activities' camelCase; bound as the object with snake_case names).

Pushes: a push's `content` is the values themselves, by input name, as in a scenario (`aivi docs api`); at most 65,536 bytes and 32 levels; unknown names are ignored with a warning; a missing required input or a wrong type is refused. `tap_url` beside the inputs is the tap URL (`aivi docs actions`), never an input.

## Actions and data

`"actions": {"tile": {"kind": "toggle", "data": {schema}}}`. A `button`, `toggle`, `action_tile` or `activity_actions` entry names a declared action; a computed id that is not declared makes the control inert. `data` (any value, at most 256 bytes and 4 levels, no url) is sent with the press. A press reaches the owner of the widget or Live Activity as an event, `widget.action.v1` or `activity.action.v1`, with nothing to set up in the app first; the owner's system decides what it does and answers with new values (`aivi docs api`). A template cannot change where a press goes.

Where a press can be made, as the system allows. `$env.interactive` is true exactly there (and in a preview of it), and the lint warns about a control drawn where it never is (`lint.control_never_live`, naming the family or region):

| Where it is drawn | A press |
|---|---|
| Home Screen: the `system` families | Sent |
| iPhone and iPad Lock Screen: `accessory_circular`, `accessory_rectangular` | Sent once the person unlocks the phone |
| `accessory_inline`, `accessory_corner`, and every family on an Apple Watch face | Never |
| Live Activity: `lock_screen` (the banner) and the `expanded_*` regions | Sent |
| Live Activity: `small` in the Apple Watch Smart Stack | Sent; CarPlay draws `small` too and turns its controls off |
| Live Activity: `compact_leading`, `compact_trailing`, `minimal` | Never: a tap opens the app |
| A widget set to Hide when locked, on a locked phone | Not until the phone is unlocked |
| A preview (`aivi render`, `aivi dev`, `aivi eval`, the app's previews) | Never sent. Controls draw as on the surface previewed, live where this table sends a press; with `aivi render --no-interactive`, inert everywhere. An older Aivi app draws them inert, and the CLI says so |
| A test Live Activity started in the app | Never: controls draw their inert look |

The built-in Switchboard and Remote templates draw no controls on the Lock Screen or the watch; a custom template's controls are pressed wherever this table says.

**Links.** A `link` opens its URL when its children are tapped, where a press can be made (the table above); elsewhere it draws its children only. A URL written in the template is an `https` URL; any other, an `aivi` URL included, is refused (`field.url`), as the app never opens its own links from a template. A url pushed whole in the values (an input of `format: "uri"`) may have another scheme, such as an app's own; `javascript`, `data`, `file`, `blob`, `about` and `aivi` URLs are never opened. Aivi asks before opening a link from a custom template and shows its address, unless the person chose Always Allow for that website before. No expression can build a URL.

**The tap URL.** A push may carry `tap_url` beside the inputs, as on a built-in template: `{"content": {"eta": "9:15", "tap_url": "https://track.example.com/p/123"}}`. A tap anywhere on the widget, or on the Live Activity outside its controls and links, opens it through the app, with a built-in template's rules: an absolute URL of at most 256 characters, never `javascript`, `data`, `file`, `blob`, `about` or `aivi`, and Aivi asks first unless it is the owner's own URL or a site they trusted. It works in every family and region, `compact_leading`, `compact_trailing`, `minimal` and `accessory_inline` included, but not in the Aivi watch app's widgets, which open the widget in the watch app. A control's press and a live link win where they are. The template never declares or reads it (an input named `tap_url` is refused, `input.name`), a scenario cannot set it, and an older Aivi build ignores it, opening the app. To open one URL from the whole surface, send `tap_url`; wrap a part in a `link` only to give that part a URL of its own.

## Widgets, activities and the API

A released template is used through widgets and Live Activities made from it. A script drives them with Aivi's public API, `https://api.getaivi.app`, with the person's API token (Settings in Aivi) in the header `Authorization: Token <token>`. The event stream, webhooks, signatures and rate limits work as for Aivi's built-in templates: https://docs.getaivi.app/events/.

**Making one.** Only the person can, in the Aivi app: Get on the template's page (or the template, picked when creating a widget or Live Activity), or Edit on a widget or activity they have, switching it to the template. The API has no request that makes one. It draws the template's released version, so a template with nothing released can't be used yet, and it starts with the sample values (the default scenario's, their dates moved to now). Its slug, the name the API uses, starts as the template's name in lowercase with dashes (`Button Test Widget` gives `button-test-widget`); the person may change it before Create, and it is fixed after. `GET /widgets` and `GET /activities` list the account's slugs, with `"template": "custom"` for one made from a custom template. A later release does not move it: it keeps drawing its version until the person updates it on the template's page.

**Sending values to a widget.** `PATCH /widgets/{slug}`:

```json
{"content": {"room": "Kitchen", "temperature": 21.4}}
```

`content` is the values themselves, the template's inputs by name, as in a scenario: no `template` key and no wrapper. It may also carry `tap_url`, the URL a tap opens (`aivi docs actions`). Each push replaces the values whole, and is checked against the inputs of the version the widget draws:

- `200`: stored; `warnings` lists what was ignored, such as a name the inputs don't declare.
- `422` with `"code": "values_invalid"`: refused; `errors` and `warnings`, each with a `pointer` into the values and a `message`.
- `422` with a field error at `content.tap_url`: the tap URL is not one Aivi opens, or is longer than 256 characters.
- `400 Template mismatch`: `content` has a `template` key, so it is a built-in template's content.
- `503` with `"code": "checker_unavailable"`: nothing was stored; send it again after `Retry-After` seconds.

**A Live Activity.** `PATCH /activities/{slug}` takes the state and the values, both in every update:

```json
{"state": "ONGOING", "content": {"room": "Kitchen", "temperature": 21.4}}
```

A new activity is idle. The first `ONGOING` starts it on the phones that show it, and later ones update it; `IDLE` ends it, with `content` still checked. Each run, from `ONGOING` to `IDLE`, is a new card with its own `instance_id`. The values and the activity's name must fit Apple's 4,096-byte push (`422`, type `payload_too_large`), and at most 5 activities of an account run at once (`422 Too many ongoing activities`).

**Presses.** Each press is an event for the owner's account: read them on the event stream, `GET /events` (server-sent events; `subject=widget/<slug>` or `subject=activity/<slug>` keeps one widget's or activity's), or have Aivi call your URL, set per action id with `PUT /widgets/{slug}/webhooks` or `PUT /activities/{slug}/webhooks`. A press on a widget:

```json
{"id": "7c1e5b0a-4d2f-5a8e-9b3c-2f6d8e1a4c57", "request_id": "act_3f9c2a71b04e", "type": "widget.action.v1",
 "subject": {"kind": "widget", "slug": "button-test-widget"},
 "occurred_at": "2026-12-10T19:04:07.512000Z", "expires_at": "2026-12-10T19:04:12.512000Z",
 "data": {"action": "tile", "kind": "toggle", "value": true, "data": "fan"}}
```

| In `data` | |
|---|---|
| `action`, `kind` | The declared action id, and its kind: `button` or `toggle` |
| `value` | A toggle only: the state asked for, the opposite of the `on` it was drawn with |
| `data` | The control's `data` as it was drawn, when it has one. Only an action that some control of the version gives a `data` field takes it (the version's `sends_data`; a control whose `action` is computed counts for every action), and Aivi refuses `data` on any other. Treat it as untrusted input |
| `instance_id` | `activity.action.v1` only: the card it was pressed on |

`occurred_at` is when Aivi's server took the press, not when it was tapped, so it leaves out the phone's way to the server. `expires_at` is 5 seconds later: an event is never delivered after it. One press keeps its `id` on every delivery, so deduplicate on it. A webhook with no `body` of its own receives this event; in a `body` of your own, `{{data}}` gives a string `data` as its text and any other as compact JSON, which your receiver parses (a press without `data`, or with null, leaves `{{data}}` as written), and `{{event_json}}` the whole event.

**Answering a press.** Any update sent after the press's event arrives answers it, a toggle included, even one with the same values: Aivi can't tell from your values which state a toggle shows. So send one after every press event. The phone that pressed waits for it, 5 seconds for a button and 15 for a toggle, and draws its values at once; other phones get them by push. Until then the control's `$control.phase` is `pending`; a toggle not answered in time shows `no_response`, and a button goes back to `idle`. On a Live Activity only an `ONGOING` update of the same card answers; `IDLE` ends the card, and every press still waiting on it.

## Accessibility

A render gives one summary element (the root or activity `a11y_label`, then `a11y_value`, which may be a live Aivi value) and one element per usable control: role, label (its `a11y_label`, else the texts inside it) and value (its `a11y_value`, else a toggle's state). Nothing else is spoken; `a11y_hidden` removes a control or part of its label.

## One kind per template

A template is a widget (`body`, with `families` and the root `a11y_label`) or a Live Activity (`activity`, with its `regions` and its own `a11y_label`), never both (`root.both_kinds`). A product with both is two templates. A release never changes a template's kind.

## Limits

| Static | | Per render | |
|---|---|---|---|
| Template; JSON nesting | 131,072 bytes; 96 | Evaluation steps | 50,000 |
| Nodes; nesting (definitions expanded) | 1,024; 32 | Allocation units | 65,536 |
| String; key | 4,096 scalars; 256 | Built string; array; nesting | 4,096; 1,024; 96 |
| Expression depth; nodes | 64; 512 | Drawn views | 150 |
| Lets per block; functions; definitions; parameters | 64; 64; 64; 16 | Chart points per layer; per render | 300; 300 |
| Chain of lets and functions; of definitions | 16 | Cells; path commands, an arc 4; effects, weighted by nesting | 400; 500; 4 |
| Actions; assets | 32; 8 | Values; text, emoji weighted 128, path data included | 32,768 bytes; 2,048 |
| Modifiers applied by one node (its modifier fields and `modifiers` entries together); `modifiers` entries | 24; 16 | Pictures; pixels; font faces | 8; 250,000; 8 |
| Input properties; schema nesting; defaults | 256; 8; 16,384 bytes | Timeline | 60 entries, 24 h, 180 renders, 8 faces and the picture rows across entries |
| `scenarios`: entries; the whole | 16; 16,384 bytes |  |  |
| `strings`: tables; keys; a string; the whole | 32; 64; 256 scalars; 32,768 bytes |  |  |
| `meta` | 4,096 bytes |  |  |
| Issues reported; pointer | 200; 1,024 bytes |  |  |

A Live Activity:

| Limit | Value |
|---|---|
| The rows above | One budget for all regions of an update, counted together |
| Font designs per update | 2 |
| A push (Apple's limit) | 4,096 bytes, the activity's name included when it starts |

What the timeline numbers mean for a widget that reads `$now`: `aivi docs refresh`.

Over a budget, the whole render is replaced by the root `fallback`. A field that fails replaces its node by the node's `fallback`. A Live Activity update shares one budget across its regions.

## Families, regions, capabilities

People can add a widget only in the sizes its `families` lists: a template that declares `system_small` and `system_medium` is not offered in the large size, on the Lock Screen or on Apple Watch. Declare every size where the content reads well, and design each for its space rather than scaling one design.

| Family | Where it appears | Size | Modes | What fits |
|---|---|---|---|---|
| `system_small` | iPhone and iPad Home Screen, StandBy, CarPlay | 158 × 158 | `full_color`, `accented` | The one reading that matters, with its label |
| `system_medium` | iPhone and iPad Home Screen | 338 × 158 | `full_color`, `accented` | That reading with a second one, a short chart or a few rows beside it |
| `system_large` | iPhone and iPad Home Screen | 338 × 354 | `full_color`, `accented` | Detail: a chart with its axis, or a list of rows |
| `system_extra_large` | iPad Home Screen | 715 × 354 | `full_color`, `accented` | Several panels side by side |
| `system_extra_large_portrait` | iPhone Home Screen, iOS 27 and later | 354 × 715 | `full_color`, `accented` | A tall board: a chart above a list |
| `accessory_circular` | Lock Screen; Apple Watch faces | 72 × 72 | Lock Screen: `vibrant`. Watch: `full_color`, `accented` | A gauge or ring, or one short number with a symbol |
| `accessory_rectangular` | Lock Screen; Apple Watch faces and Smart Stack | 160 × 72 | As `accessory_circular` | Two or three short lines, or a value with a small chart |
| `accessory_inline` | Lock Screen, above the clock; Apple Watch faces | 234 × 26 | As `accessory_circular` | One line of text, with a symbol before it |
| `accessory_corner` | Apple Watch face corners | 44 × 44 | `full_color`, `accented` | A symbol or a short value with a curved label or gauge (`corner_glyph`, `corner_hero`) |

Sizes are the nominal ones, in points, that `$env.width` and `$env.height` give; the iPhone sizes are those of a 393-point-wide iPhone. Real sizes differ by device: a larger iPhone draws `system_small` at 170 × 170, and the portrait size measures 350 × 566 on an iPhone 18 Pro. So lay out with stacks, `fits` and `geometry` (which reads the real size), not with fixed numbers. Modes (`$mode`): `full_color` is the ordinary Home Screen and the watch's full-colour faces; `accented` is the tinted and clear Home Screen and the watch's tinted faces; `vibrant` is the Lock Screen, which the system draws in one colour. `aivi render` draws the Home Screen sizes in `full_color` and the Lock Screen sizes in `vibrant`; its report checks every size in the other two modes too.

Activity regions: `lock_screen` `small` `compact_leading` `compact_trailing` `minimal` `expanded_leading` `expanded_trailing` `expanded_center` `expanded_bottom`. `lock_screen`, `compact_leading`, `compact_trailing` and `minimal` are required. `small` is the Watch Smart Stack and CarPlay; without it the `lock_screen` tree is drawn there (warning `activity.no_small`). `$limited` is the system's width-limited flag in the compact regions and `minimal`; the limited compact slots and `minimal` are 28 × 28: fit a 28 pt circle, text within about 20 pt. The compact pill is 36.67 tall with corners of radius 18.33, and each compact slot is 22.67 tall, 7 inside the pill's edges; `aivi docs activity` gives every region's shape. `aivi render` also draws the whole Island: `island_expanded`, `island_compact` and `island_compact_limited` are its regions together in the pill, laid out round the camera as on the phone, with the camera's rectangle beside each picture (`images[].camera`; the camera itself is black on black). Check `island_expanded` before you ship a Live Activity: with an `expanded_center`, leading and trailing get only what the center leaves them. `corner_radius: 'concentric'` gives all four corners one radius, the container's less the node's distance from its nearest edge; the containers are the surfaces (the widget, the banner, the compact pill, `minimal`, the expanded Island), never a region or a rounded node. So a chip as tall as a compact slot gets 11.33, a capsule. Give it a minimum, `"min_corner_radius": 6`: it is 0 by default, and before iOS 26 every corner is the minimum, so without one the chip is square there and a validator warns (`corner.no_minimum`). `regions` is a **cases** object: a region name to a node.

Capability groups: `core` `expr` `structure` `shapes` `marks` `cells` `time` `images` `controls` `effects` `activity`. A template's `requires` is computed from its nodes and from any `let`, `fn` or `defs` (which need `structure`); a device sends its levels in `X-Aivi-Templates`. Every group is at level 1, and level 1 is everything on this page: a template needs level 1 of each group it uses, except the groups of a node that has a `fallback` (only what the fallback draws counts), and an Aivi build that lacks one shows "Update Aivi" for it.

## Issue code families

| Family | About |
|---|---|
| `json.*` | The JSON text: size, depth, validity, duplicate keys |
| `schema.*`, `root.*` | `$schema` and the root |
| `field.*` | A field: unknown, missing, type, enum, range, conflict, paint, path, url, too long |
| `node.*` | A node: unknown kind, wrong surface, wrong place (a row outside a table, a group or an each as a cell), too many, too deep, duplicate id |
| `name.*`, `def.*` | Declared names: invalid, collision, cycle, depth; definitions and their arguments |
| `action.*`, `asset.*`, `family.*` | Undeclared or mismatched actions, assets, uncovered families |
| `input.*`, `value.*` | The inputs schema; pushed values |
| `expr.*` | Expression syntax and name resolution, with a character offset |
| `strings.*` | Translations: a brace that is not a placeholder, a table without the default's keys, a `t` key written another way or not in the table, a call that does not pass an argument a string needs |
| `eval.*` | Evaluation at render time: `type`, `limit`, `option`, `budget` |
| `text.*`, `control.*`, `time.*`, `activity.*`, `corner.*` | Warnings: forbidden or invisible characters, invisible controls, second-level timers, activity regions, concentric corners with no minimum |
| `lint.*` | The example lint. An error: a field that fails with the default scenario's values (`lint.example_error`), reported at the field, or at the `let` it reads. Warnings: nulls, budgets (at the node that passed them), undeclared actions, controls that can never be pressed, labels VoiceOver cannot say; and, found without the values, a table's short rows, a cell's own `layout_priority`, and rows of `hstack`s with fixed text widths; unused keys, plural forms a language lacks or never uses, unused `t` arguments and right-to-left tables. Each target is also rendered dark, dimmed, in its other modes, (an activity) width-limited and in each language of `strings` |
| `requires.*`, `issues.*` | A capability the device lacks; the issue list was cut at 200 |
