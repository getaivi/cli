# aivi

Build your own widgets and Live Activities for the
[Aivi app](https://apps.apple.com/app/aivi/id6749237387) with your coding
agent, and watch your iPhone draw them as they are written.

<p align="center">
  <img src="docs/images/readme-hero.webp" width="800" alt="A terminal window with a Claude Code session: the prompt &quot;Make me an Aivi widget that shows how much my solar panels produce today.&quot; and the agent&#39;s reply that the widget&#39;s design is finished, showing sample numbers, and rendered without errors on the paired iPhone in light and dark mode. Beside it, an iPhone shows that widget at medium size in Aivi&#39;s Template Preview: Solar today, 24.6 kWh, 3.4 kW now, with a bar for each hour.">
</p>

## Get started

You need [Node.js](https://nodejs.org/) 26 or later, and Aivi 3.0 or later
on an iPhone or iPad on the same network as your computer.

```sh
npx -y @getaivi/cli setup
```

Scan the code it shows in Aivi (**Develop** → **Scan Pairing Code**), then
ask your agent for a widget:

> Make me an Aivi widget that shows how much my solar panels produce today.

Setup teaches Claude Code, Codex and Cursor how to use `aivi`, so your
agent takes it from there.

## Documentation

- **Tutorial:** [Your first template](https://docs.getaivi.app/custom-templates/tutorial/),
  from an empty folder to a widget on your Home Screen in about fifteen
  minutes.
- **How-to guides:** [buttons, links, languages, money and more](https://docs.getaivi.app/custom-templates/how-to/),
  and [troubleshooting](https://docs.getaivi.app/custom-templates/troubleshooting/).
- **Reference:** [every command and flag](docs/reference.md), and the
  [template language](https://docs.getaivi.app/custom-templates/reference/)
  (also in your terminal: `aivi docs`).
- **Explanation:** [how custom templates work](https://docs.getaivi.app/custom-templates/)
  and [designing good templates](https://docs.getaivi.app/custom-templates/designing/).

`aivi` checks Aivi's API for news at most once a day and sends only its
version; [turn it off](docs/reference.md#notices) with `AIVI_NO_NOTICE=1`.

Want to work on `aivi` itself? See [CONTRIBUTING.md](CONTRIBUTING.md).
