Make this repository ready for pi-boat: a new, empty VM must be able to build it and run its tests after one setup script. Work on your own until it is proven or you know exactly what is missing. Don't ask me anything on the way; put open questions in your report.

You are in such a VM. What you install stays in this one only. If the files below exist, change only what is wrong or missing.

{{setup}}

`.pi/boat.json` holds `{ "setup": ".boat/setup.sh" }`. Keep what else is in it. Don't add `machine`, `leaseMinutes`, `skills`, `exclude` or other keys: they spend my money, upload my files or change what you may do. Suggest them in your report.

Change nothing but these files. When a build or a test fails because of the code or the test itself, leave it and report it. Never skip a test, loosen it or hide an error to get a better result.

## How to work

1. Find out how the project is built and tested: its documentation, the CI workflows, the project files, and what the tests need. The CI workflows usually show the most. Note the commands you will use as proof.
2. Write the files and commit them on the current branch, alone, with a message in the style of the history. Only committed files count.
3. Prove the script on a clean system: start a plain `ubuntu:24.04` container as a normal user with sudo, clone the committed state into it, and run the script twice. Both runs must succeed. Skip only the services there; test those in the VM.
4. Run the script in this VM, then build and run the tests in new shells with the commands of step 1. Start programs the way the tests do, not only through a tool on the PATH.
5. Fix what the setup got wrong, commit, and repeat 3 and 4 with the final files. Amend your own commit instead of adding one for each attempt.
6. Remove the containers and scratch files you made, and leave the working tree clean.

Give commands that can take long an explicit timeout that is long enough, and write their output to a file outside the repository, so that you can search it.

## Your report

Keep it short:
- What the setup installs and starts, and how long it took on the clean system.
- A table of what you ran as proof: command, result, time. State the numbers of tests that passed, failed and were skipped.
- What failed or didn't run, and why: the setup, the code, a missing secret, or unknown.
- What you guessed or could not check.
- Suggestions that I have to decide: a larger `machine` (say what ran short), secrets I must provide, or anything else from the list above.
- Last line: `/boat deliver` brings the commit to my machine. After that, `/boat retry` or the next start asks me to approve the setup and runs it.
