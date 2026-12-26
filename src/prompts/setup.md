## The VM

The VM is a new one of boat.dev. It has Ubuntu 24.04, sudo without a password, git, Docker with Compose, Node, Python 3, ripgrep and an older .NET that is registered in `/etc/dotnet/install_location`.

pi-boat runs the setup script as the VM's user with `bash`, in the root of the repository, without a terminal. It runs it once for a new VM and again whenever the script changes. If it exits with an error, the VM can't be used. The VM keeps its disk when it stops and starts again, but no processes. Nothing of my machine is there: no environment variables, credentials or tools.

## The files

- `.boat/setup.sh`: installs what is missing and restores the dependencies.
  - `set -euo pipefail`, no questions, safe to run again, and also right on an Ubuntu without the tools of this image, apart from Docker.
  - Take the versions from the files that already state them, such as `global.json`, `package.json`, lock files, `.nvmrc`, `go.mod` or the CI workflows. Don't state a version a second time when the script can read it.
  - Every command of an agent is a new shell that reads no profile. Put tools on the normal PATH, for example with links in `/usr/local/bin`.
  - Programs built with .NET don't look on the PATH for their runtime: write the SDK's folder to `/etc/dotnet/install_location_x64` (or `_arm64`).
  - It doesn't build or test.
- `.boat/compose.yaml`, only if the tests need services such as a database or a broker and the repository has no Compose file for them. Bind ports to `127.0.0.1`, use `restart: unless-stopped` so that they come back after a stop, and add health checks. The setup script waits for `docker info` to succeed and starts it with `docker compose up -d --wait`.

Never invent a secret, token or package feed: report what is needed and what doesn't work without it.
