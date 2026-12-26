# Security policy

## Report a vulnerability

Email **security@espyal.com**. Please do not open a public issue.

Include:

- the affected version (`espyal --version`);
- what happens, and what an attacker gains;
- the smallest safe example that shows it. Leave out credentials and private source code.

## Scope

Espyal reads untrusted repositories, so these are vulnerabilities:

- a scanned repository that makes Espyal run code, write outside its output files, or read files outside the repository;
- a query pack that escapes the sandbox it is loaded in.

A missed or wrong finding is not a vulnerability. Report it as an issue.

Fixes are made for the latest release.
