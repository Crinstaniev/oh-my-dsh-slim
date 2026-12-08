# Routing example

[routing.json](./routing.json) is a complete opt-in configuration, not a provider catalog. Replace all provider and model placeholders with exact authorized IDs from the target host. If its Flash model does not advertise the example's `high` reasoning effort, replace that effort or select an authorized profile instead. No credentials belong here.

- `mode` chooses the Economy, Balanced or Frontier column for each category. Columns express policy; the selected profile's `tier` records the actual capability/cost class. For example, Balanced standard tasks use higher-effort Flash, still accounted for as Economy.
- Optional routing.maxConcurrency bounds simultaneous tasks in a wave (1–8, default 2); each profile may impose a lower cap. These limits do not override host capacity.
- Each role's default must appear in its allowed categories. An unavailable default or unsupported effort is never replaced with the session model. Only the listed fallback profiles can be tried. An empty list means decline the task.
- Optional profile settings: `temperature` (0–2), `maxTokens` (positive output cap), `concurrency` (positive per-profile limit), `tps` (operator-supplied output tokens/second), `prices` (USD per million uncached input/output tokens, e.g. `{"input":1,"output":3}`). Optional prices.cacheRead and prices.cacheWrite use the same currency/unit; nonzero cache traffic with no corresponding rate makes the estimate unknown. Prices and speed are deliberately omitted rather than invented.
- Normally primary then ordered fallbacks are tried. A category with `"prefer":"speed"` or `"prefer":"cost"` can prefer an explicitly listed same-tier fallback. Speed uses higher TPS; cost compares a unit workload with equal input and output counts. Unknown metadata sorts after known; ties preserve configured order. This ranking is not a billing estimate.
- Remove the routing section or set it to `{"enabled":false}` to preserve legacy delegation behavior.
