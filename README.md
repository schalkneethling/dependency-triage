# dependency-triage

A GitHub Action that helps you decide whether to merge a Dependabot update. Once every check on the pull request has finished, it reviews the update and posts one comment: whether the update is ready to merge, which changes could break your own code, which new additions could improve it, and which workarounds the update lets you remove.

The Action is not released yet. The sections below are filled in by the issues they name.

## Setup

Filled in by [#11](https://github.com/schalkneethling/dependency-triage/issues/11): the example workflow, the Anthropic federation rule, and the SubQ key, with additions from [#12](https://github.com/schalkneethling/dependency-triage/issues/12) and [#14](https://github.com/schalkneethling/dependency-triage/issues/14).

## Configuration

Filled in by [#6](https://github.com/schalkneethling/dependency-triage/issues/6) (the configuration file), [#12](https://github.com/schalkneethling/dependency-triage/issues/12), [#14](https://github.com/schalkneethling/dependency-triage/issues/14), and [#15](https://github.com/schalkneethling/dependency-triage/issues/15) (the model inputs and spend caps).

## Security

Filled in by [#11](https://github.com/schalkneethling/dependency-triage/issues/11), including the answer to "Can someone else use my Anthropic credentials?". Until then, see [SECURITY.md](SECURITY.md) and the [setup decision record](docs/adr/0001-setup-and-design.md).

## Workaround markers

Filled in by [#11](https://github.com/schalkneethling/dependency-triage/issues/11): the `WORKAROUND` marker convention that [#10](https://github.com/schalkneethling/dependency-triage/issues/10) reads to report removable workarounds.

## License

[MIT](LICENSE)
