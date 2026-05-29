# License

This project is intended to be licensed under the GNU Affero General Public License, version 3 or
later (`AGPL-3.0-or-later`).

## Rationale

The bridge is designed to be developed as a derivative work of, or tightly integrated fork/vendor of,
[`threema-ch/threema-desktop`](https://github.com/threema-ch/threema-desktop), which is licensed
under the GNU Affero General Public License v3.

Because the bridge reuses Threema Desktop code and is expected to run as a network service, the
project must remain compatible with the AGPL. Attempts to avoid the AGPL by wrapping, hiding, or
separating the Threema Desktop code are not part of this project.

## Practical Requirements

Contributors and operators should assume that:

- Source code for the bridge must be available under AGPL-compatible terms.
- Modifications to Threema Desktop code must be published when the service is made available to
  users over a network.
- The bridge must preserve upstream Threema Desktop license notices.
- The project must not introduce dependencies with licenses that are incompatible with AGPLv3.
- Any distribution package must include the relevant license texts and attribution notices.

## Upstream License

Threema Desktop states:

```text
Threema for Desktop is licensed under the GNU Affero General Public License v3.
```

The upstream license text is available in the Threema Desktop repository:

```text
https://github.com/threema-ch/threema-desktop/blob/stable/LICENSE.txt
```

## Project License Text

The repository should include the full AGPLv3 license text before the first public release. Until
then, this file documents the intended license and the licensing constraints that guide the project.

## Disclaimer

This file is a technical project note, not legal advice.

