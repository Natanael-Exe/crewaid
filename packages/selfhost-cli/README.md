# crewaid-selfhost

Install, update and look after a self-hosted [Crewaid](https://crewaid.io) server.

```sh
npx crewaid-selfhost init                 # or: curl -fsSL https://downloads.crewaid.io/install.sh | sh
npx crewaid-selfhost update               # move to a newer release (keeps your keys)
npx crewaid-selfhost status
npx crewaid-selfhost reset-password you@example.com
```

`init` checks Docker, asks how the server will be reached — this computer, your
local network, or a domain with HTTPS — generates every secret, writes
`compose.yml` and `.env` to `~/crewaid` (`--dir` to change), starts the server
and tells you what to type into the **Crewaid Lite** app
([Apple silicon](https://downloads.crewaid.io/desktop/selfhosted/mac-arm64),
[Intel Mac](https://downloads.crewaid.io/desktop/selfhosted/mac-intel),
[Windows](https://downloads.crewaid.io/desktop/selfhosted/windows),
[Linux x64 .deb](https://downloads.crewaid.io/desktop/selfhosted/linux)).

On a Docker host without Node.js, pass the subcommand to the same script:

```sh
curl -fsSL https://downloads.crewaid.io/install.sh | sh -s -- status
curl -fsSL https://downloads.crewaid.io/install.sh | sh -s -- update
curl -fsSL https://downloads.crewaid.io/install.sh | sh -s -- reset-password you@example.com
```

Use `--mode lan --advertise-url` with the exact HTTP origin the app will
use when the client sees an address different from the server’s local address.

Needs Docker Desktop (macOS, Windows) or Docker Engine with Compose v2 (Linux).
`crewaid-selfhost --help` lists every option.
