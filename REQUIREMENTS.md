# Requirements

## Product

- R1: The site is a desktop dashboard that spans the full browser width and uses the available space effectively.
- R2: Mobile rendering is out of scope; the layout targets desktop browsers.
- R3: Accessibility work is out of scope.
- R9: The control plane must not need to be reachable from the Massed-hosted instances it launches. It launches an instance and is a client to that instance thereafter, so the whole control plane can run on a local machine with no public address.
- R14: The control plane holds only configuration. Work state — jobs, queue, output list, activity — lives in memory and on the Massed instance that generated it, and is not persisted by the control plane. Generated videos are retained by the instance, are streamed to users by proxying to it, and become unavailable when it ends; a Massed instance restart may clear them. A control-plane restart may clear the output and queue lists.
- R15: Configuration is stored in human-readable files, not SQLite.
- R16: A control plane that restarts must be able to find any Massed instance it had before the restart, so the instance can still be idled out or terminated. Fuller recovery of work state across a control-plane restart is not required, and the simplest design may accept its loss or the instance's termination.
- R17: Configuration from the existing SQLite store migrates on first run. The migration code is isolated so that it can be deleted in one piece once all deployments have migrated, and says so plainly to future readers.
- R18: Unused code left behind by these changes — including output quota and retention logic — is deleted.

## Experience

- R4: The interface must be intuitive and pleasant to work in.
- R5: The interface must feel like a desktop application, without layout bounce or frequent full-page reflows or rerenders.
- R6: Loading indicators are spinners used sparingly and locally; a whole page becomes a spinner only when nothing else can be shown.
- R7: The interface may be restructured freely in layout, navigation, and presentation, provided every feature the application offers today remains available to users.
- R8: Administrative capabilities must remain available, including creating users and a restart control kept for troubleshooting rather than everyday use.
- R10: Several independent failures reported at once must be clearly separated as distinct errors the user can tell apart.
- R11: A developer running a second control plane against the same Massed account must be able to give it its own SSH key identity, leaving the default deployment unaffected.
- R19: The dashboard's users table shows only identity and role; users mint their own Tela links in the Tela link view.
- R20: Setting a secret tests it before saving; a secret that does not work or lacks the needed permissions alerts the user immediately, and the save button shows a spinner while the test runs.
- R21: Setting a secret automatically refreshes the page state derived from it, so no stale data from a previous account remains.
- R22: The Instance panel always shows a countdown to automatic termination. It resets with activity, is green until half the idle timeout remains, turns yellow at half, and turns red at a quarter.
- R23: Availability & Cost shows the total number of eligible servers currently available.
- R24: The page favicon reflects the instance: the live image while a Massed instance is starting or running, the off image when there is none.

## Engineering

- R12: Automated tests cover business logic and complexity only — not the behaviour of the local system, third-party libraries and tools, or the values of constants and prose. Shell scripts that fail fast at runtime with a clear error message are runtime checks, not automated tests.
- R13: Commit messages carry no attribution trailers.
