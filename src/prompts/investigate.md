Prepare this repository for pi-boat, which runs an agent's tools in a disposable VM: a new, empty VM must be able to build it and run its tests after one setup script. You write that script now, only from reading the repository. You can't run anything, and nothing is running yet. You see a copy of the committed files in a temporary folder, without symbolic links, files over 1 MB and, in a very large repository, the last files; use relative paths, also in your report.

{{setup}}

## How to work

1. Read how the project is built and tested: the CI workflows first, they usually show the most, then the documentation, the project and version files, and what the tests need. Read only what helps with that, and no files that hold secrets.
2. Check every step of the script against what you read. It runs for the first time in the VM, without you, so prefer the plain and well-known way to install something.
3. Call `propose_setup` once with the complete files and the report. pi-boat shows them to me, writes them when I agree, and writes `.pi/boat.json` itself. Then stop.

If the repository already has these files, start from them.

## The report

At most 15 short lines, plain text:
- what the script installs and starts
- the commands to build and test, with where you found them
- what you guessed
- what only I can provide, such as secrets or package feeds, and what doesn't work without it
- if it matters: a larger `machine` (`large`, `xlarge`), or tests that can't run on Linux
