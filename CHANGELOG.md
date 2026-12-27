# Changelog

## Unreleased

- Rules can declare `red: true`, eligible for Espyal Red. It is in JSON results, SARIF rule properties and
  `espyal rules list`. It changes no result.

## 0.3.0

- The package is `@espyal/espyal` on npm. The command is still `espyal`, and so is the tool name in the results.
- The default query pack is downloaded: the `main` branch of espyal-queries, to `~/.espyal/espyal-queries`, on first use
  and when its `version.txt` is higher. `--queries` and `ESPYAL_QUERIES` work as before and download nothing.
- An `espyal-queries` package installed next to espyal is no longer looked up. Pass its directory with `--queries`.
- Package metadata links to the repository, the documentation and the issue tracker.
- The README has the public install steps, and there is a security policy.

## 0.2.0

First public release. See the [release notes](https://espyal.com/reference/release-notes).
