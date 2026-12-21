# Security policy

## What the Action holds while it runs

A job that runs this Action holds two credentials:

- One API key, for SubQ, which triages release-note items. It comes from the repository's Actions secrets.
- A short-lived Anthropic access token. The job requests a GitHub OpenID Connect (OIDC) token and exchanges it for the Anthropic token through Workload Identity Federation, under a federation rule that trusts only one workflow file on the default branch of one repository. No Anthropic API key is stored anywhere.

The Action runs no third-party code at run time. Its only file is the committed bundle `dist/index.js`, which contains only this repository's code: the build fails if any package from `node_modules` would be bundled, and a test fails if the bundle imports anything except Node.js built-ins. The Action installs nothing and checks out no pull-request code. The [setup decision record](docs/adr/0001-setup-and-design.md) explains why nobody else can use your Anthropic credentials through it.

The review is advisory. Release-note text is written by other people and can contain instructions aimed at the model, for example to make a breaking change look routine, so read the release notes yourself before you merge a change the review calls safe.

## Reporting a vulnerability

Report a vulnerability privately through this repository's **Security** tab by selecting **Report a vulnerability**, as GitHub's guide to [privately reporting a security vulnerability](https://docs.github.com/en/code-security/how-tos/report-and-fix-vulnerabilities/report-privately) describes. Do not open a public issue for a vulnerability.

If the **Report a vulnerability** button is not shown, private reporting is not turned on yet. Open an issue that asks for a private contact, without any details of the vulnerability, and the maintainer will reply with one.
