# Security

This source targets Windows x64 with a local NTFS board directory, and Linux x64 (glibc) with a private board folder on a local filesystem; macOS isn't supported yet. The visual host binds to loopback and uses a private launch link and authenticated browser session. Keep both private. Other processes running as the same user with direct disk or browser access can read or alter local data. On Linux, Glance refuses a board folder that other users can change, and keeps GitHub sign-in only in the desktop keyring; ACL entries are not checked. See the [Linux notes](docs/QUICKSTART.md#linux-notes). See [Privacy](docs/PRIVACY.md) and [Compatibility](docs/COMPATIBILITY.md) for the current scope and limits.

GitHub metadata ships unset. Access to a live App or repository, named assistant-client setup and public release are pending separate verification.

## Reporting

Report vulnerabilities privately through [GitHub private vulnerability reporting](https://github.com/kitflint/glance/security/advisories/new) (Security tab, then Report a vulnerability). Keep vulnerability details, credentials, launch links, private board data, unpublished repository details and raw private logs out of public issues. The ordinary bug form is for non-sensitive problems that you can reproduce with synthetic data. Review any logs before attaching them.

[Back to README](README.md)
