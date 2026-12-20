{
  "$schema": "https://docs.getaivi.app/schema/custom-template/v1.json",
  "note": "Room temperature: the room's name, a large reading tinted by how warm it is, and the humidity when it is sent.",
  "inputs": {
    "type": "object",
    "properties": {
      "room": {"type": "string", "maxLength": 40, "description": "The room's name."},
      "temp": {"type": "number", "minimum": -40, "maximum": 60, "x-unit": "°C"},
      "humidity": {"type": ["number", "null"], "minimum": 0, "maximum": 100, "x-unit": "%"}
    },
    "required": ["room", "temp"]
  },
  "scenarios": {
    "Default": {"values": {"room": "Living room", "temp": 21.4, "humidity": 43}}
  },
  "families": ["system_small"],
  "tint": "=temp >= 25 ? 'orange' : temp < 18 ? 'blue' : 'green'",
  "a11y_label": "{room}, {format(temp, {max_fraction: 1})} degrees",
  "body": {
    "type": "vstack",
    "align": "leading",
    "spacing": 2,
    "frame": {"expand_width": true, "expand_height": true, "align": "top_leading"},
    "children": [
      {"type": "text", "text": "{room}", "font": "caption", "font_weight": "semibold", "fill": "secondary", "max_lines": 1},
      {"type": "spacer"},
      {
        "type": "text",
        "text": "{format(temp, {max_fraction: 1})}°",
        "font_size": 44,
        "font_weight": "semibold",
        "font_design": "rounded",
        "fill": "tint",
        "max_lines": 1,
        "min_scale": 0.5
      },
      {
        "type": "when",
        "if": "=humidity != null",
        "then": {"type": "text", "text": "{format(humidity, {style: 'percent', max_fraction: 0})} humidity", "font": "caption", "fill": "secondary"}
      }
    ]
  }
}
