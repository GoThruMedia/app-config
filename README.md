# app-config

Runtime configuration the GoThru apps read from this public repo.

## photo-studio/ai-models.json

Models the Photo Studio app calls, added IN FRONT of the models built into the app. The app reads
this file on start (cached locally; the app works without it).

- Write access is limited on purpose: a change here changes which model, and so which cost and
  output, every user gets.
- Keep it equal to `registry.rs` in the app, or remove the entries, whenever an app default changes.
  A stale entry here is tried before the app's newer default.
- A model that exists only here is on probation: any error moves the app on to its own default.
- Test a new model with a free-tier key (image edit with a mask, analyze with JSON mode) before
  publishing it.

`.github/workflows/ai-model-health.yml` checks every day that these models still exist and are not
on the providers' deprecation tables, and opens an issue when not.
