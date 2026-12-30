# Constraints

Project constraints derived from `REQUIREMENTS.md`, the principles in `AGENTS.md`, and the deployment documentation in `docs/deployment.md`. Not a specification; the code is the specification. Each entry's annotation names what it protects: a requirement in `REQUIREMENTS.md` (`protects R1`), or a section of `AGENTS.md` or `docs/deployment.md` cited by filename and heading. The dashboard is the browser client; the application is the whole system.

## Constraints

- C1: The dashboard fills the browser width: the page and the layout that holds its regions span the full width a desktop browser offers, never capped into a narrow centered column that leaves usable space idle. A region that is deliberately narrower — a capped preview modal, a narrow sign-in card — does not break this; idle space in the working layout does. (protects R1)
- C2: Every feature the application offers today stays present and reachable through a path a user finds by looking at the dashboard, without knowing where in the implementation a control lives or which URL reaches it; no capability is dropped because a layout does not have room for it. (protects R7, R8)
- C3: Troubleshooting-only controls (the restart control above all) stay reachable but sit outside the everyday working surface, never presented as a routine action. (protects R8)
- C4: A data refresh redraws only the region whose data changed; it never discards what the user is doing — scroll position, an open form, partially typed input, or the control they are using. (protects R5)
- C5: A loading indicator is scoped to the region waiting on data and appears only when nothing can be displayed there; no page-wide spinner or blocking overlay while any other content could be shown. (protects R6)
- C6: Comprehension and everyday task speed outrank decoration; polish never costs legibility, an extra step, or a hunt through navigation for daily work. (protects R4)
- C7: The dashboard remains hand-written static files served as-is — no build step, no bundler, and no new runtime or dev dependency, including browser or rendering test tooling. (`AGENTS.md` "Very limited dependencies")
- C8: No asset or request — fonts, icons, scripts, styles, frames — is fetched from a third-party origin; the dashboard draws everything from its own files. (`AGENTS.md` "Security, privacy, and data integrity are primary features")
- C9: Every request the dashboard makes resolves against its own document URL's directory — the API through `apiUrl`, the stylesheet and script through the relative `href` and `src` the page carries — so the dashboard keeps working under a reverse-proxy prefix mount whose document URL ends with a slash and whose proxy redirects `/prefix` to `/prefix/`. (`docs/deployment.md` "Reverse proxy")
- C10: Values that arrive from the API or from users — job and output names, log text, user names, minted links — are rendered as text and never spliced into markup strings; a value reaches an attribute only by being assigned to it, never by being written into markup. (`AGENTS.md` "External Data Validation")
- C11: This is a presentation change only: authentication, authorization, credential handling, secret handling, and server-side behaviour are unchanged. (protects R7; `AGENTS.md` "Security, privacy, and data integrity are primary features")
- C12: The dashboard's regions hold their geometry while content arrives: a data refresh changes the values shown inside a region and never the page's shape, and an app-wide notice or error appears without pushing down or displacing the view it appears over. (protects R4, R5)
- C13: Credential and link presentation stays as it is: password fields stay masked, a minted link appears only in the session that minted it, and no secret reaches a page URL, the document title, or another user's row. (`AGENTS.md` "Security, privacy, and data integrity are primary features"; `docs/deployment.md` "Tela links")
- C14: However a session ends — signing out, expiring, or the server answering that there is no session — the page drops everything the previous account left in it: loaded answers, error lines, unsent input, and any revealed secret, so a different account signing in next neither reads the previous account's data nor has stale values submitted on its behalf. The preservation C4 requires holds across a data refresh, never across a session boundary. (`AGENTS.md` "Security, privacy, and data integrity are primary features"; `docs/deployment.md` "Dashboard readings that are not faults")

## Exclusions

- A1: The project does not add mobile or narrow-viewport support, and the desktop layout is not compromised or hedged for smaller screens. (protects R2)
- A2: The project does not undertake a dedicated accessibility pass or treat accessibility conformance as a gate on any design decision. (protects R3)
- A3: The project does not ship telemetry, analytics, usage reporting, or any other phone-home behaviour. (`AGENTS.md` "Security, privacy, and data integrity are primary features")
- A4: The project does not persist user, session, or job data in browser-side storage (`localStorage`, `IndexedDB`, service-worker caches). (`AGENTS.md` "Security, privacy, and data integrity are primary features")
