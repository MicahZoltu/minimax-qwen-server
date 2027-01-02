# Requirements

## Product

- R1: The site is a desktop dashboard that spans the full browser width and uses the available space effectively.
- R2: Mobile rendering is out of scope; the layout targets desktop browsers.
- R3: Accessibility work is out of scope.
- R9: The control plane must not need to be reachable from the Massed-hosted instances it launches. It launches an instance and is a client to that instance thereafter, so the whole control plane can run on a local machine with no public address.
- R14: The control plane holds only configuration. Work state — jobs, queue, output list, activity — lives in memory and on the Massed instance that generated it, and is not persisted by the control plane. Generated videos are retained by the instance, are streamed to users by proxying to it, and become unavailable when it ends.
- R15: Configuration is stored in human-readable files, not SQLite.
- R16: A control plane that restarts must be able to find any Massed instance it had before the restart, so the instance can still be idled out or terminated. Fuller recovery of work state across a control-plane restart is not required, and the simplest design may accept its loss or the instance's termination.

## Experience

- R4: The interface must be intuitive and pleasant to work in.
- R5: The interface must feel like a desktop application, without layout bounce or frequent full-page reflows or rerenders.
- R6: Loading indicators are spinners used sparingly and locally; a whole page becomes a spinner only when nothing else can be shown.
- R7: The interface may be restructured freely in layout, navigation, and presentation, provided every feature the application offers today remains available to users.
- R8: Administrative capabilities must remain available, including creating users and a restart control kept for troubleshooting rather than everyday use.
- R10: Several independent failures reported at once must be clearly separated as distinct errors the user can tell apart.
- R11: A developer running a second control plane against the same Massed account must be able to give it its own SSH key identity, leaving the default deployment unaffected.

## Engineering

- R12: Automated tests cover business logic and complexity only — not the behaviour of the local system, third-party libraries and tools, or the values of constants and prose. Shell scripts that fail fast at runtime with a clear error message are runtime checks, not automated tests.
- R13: Commit messages carry no attribution trailers.
