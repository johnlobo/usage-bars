# usage-bars

A Claude Code mod that shows your usage as a slim, single-line band of bars above the prompt:

- **5h**: the five-hour rate-limit window, with time until reset
- **Sem**: the weekly window, with time until reset
- **Ctx**: context window fill, measured against the compaction window (matches the app's own indicator)
- estimated session cost in USD

Bars are green below 60%, yellow from 60% and red from 85%. A toast warns once per window when it passes 90%. Figures update after each turn and whenever a window moves a whole point. Rate-limit windows appear only on a subscription, after the first response.

## Install

At the prompt of a Claude Code terminal session:

```
/plugin install usage-bars --marketplace johnlobo/usage-bars
```

Answer `y` to add the marketplace, then pick a scope.

From a shell:

```bash
claude plugin install usage-bars --marketplace johnlobo/usage-bars
```

In the desktop app, where `/plugin` does not run: click + next to the prompt box, then Plugins, Add marketplace with `johnlobo/usage-bars`, then Add plugin.
