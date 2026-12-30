# Constraints

Project constraints derived from requirements and house defaults. Not a specification; the code is the specification.

## Inferred requirements

- C1: The workspace uses the full width a desktop browser offers; it is not capped into a narrow centered column that leaves usable space idle. (protects R1)
- C2: Every feature the application offers today stays present and reachable through a path a user can find by looking, not by knowing the internals; no capability is dropped because a layout does not have room for it. (protects R7, R8)
- C3: Troubleshooting-only controls (the restart control above all) stay reachable but sit outside the everyday working surface, never presented as a routine action. (protects R8)
- C4: A data refresh redraws only the region whose data changed; it never discards what the user is doing — scroll position, an open form, partially typed input, or the control they are using. (protects R5)
- C5: A loading indicator is scoped to the region waiting on data and appears only when nothing can be displayed there; no page-wide spinner or blocking overlay while any other content could be shown. (protects R6)
- C6: Comprehension and everyday task speed outrank decoration; polish never costs legibility, an extra step, or a hunt through navigation for daily work. (protects R4)
- C7: The frontend remains hand-written static files served as-is — no build step, no bundler, and no new runtime or dev dependency, including browser or rendering test tooling. Any dependency the work seems to need is proposed to the operator instead of added. (protects the project's very limited dependencies policy)
- C8: No asset or request — fonts, icons, scripts, styles, frames — is fetched from a third-party origin; the dashboard draws everything from the application's own files. (protects the privacy default of local processing; named risk: outbound asset fetch from a redesign)
- C9: Every request the UI makes resolves against the document directory (`apiUrl`), so the dashboard keeps working unchanged when served under a reverse-proxy prefix mount. (named risk: hardcoded absolute paths breaking a prefixed deployment)
- C10: Values that arrive from the API or from users — job and output names, log text, user names, minted links — are rendered as text, never interpolated into markup or attribute values. (external data validation default; named risk: injection through rendered data)
- C11: The work is presentation only: authentication, authorization, credential handling, secret handling, and server-side behaviour are unchanged. (protects the security posture; R7)
- C12: The interface regions hold their geometry while content arrives: a data refresh changes the values shown inside a region and never the page's shape, and an app-wide notice or error is surfaced to the user without pushing down or displacing the view it appears over. (protects R5, R4)

## Anti-requirements

- A1: The project does not add mobile or narrow-viewport support, and the desktop layout is not compromised or hedged for smaller screens. (protects R2)
- A2: The project does not undertake accessibility remediation or treat accessibility conformance as a gate on the design. (protects R3)
- A3: The project does not ship telemetry, analytics, usage reporting, or any other phone-home behaviour. (protects the privacy default)
- A4: The project does not persist user, session, or job data in browser-side storage (localStorage, IndexedDB, service-worker caches) as part of this work. (protects the privacy default)
