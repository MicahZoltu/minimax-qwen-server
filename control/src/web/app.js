const CSRF_HEADER = "x-control-csrf";

// The server refuses anything shorter on the change-password and create-user routes, so the forms say so before the round trip.
const MIN_PASSWORD_LENGTH = 8;

// An edge's HTML error page can run far past one error line, so a non-JSON excerpt is capped.
const MAX_REPLY_EXCERPT_CHARS = 200;

// The line a region shows for an empty answer rides the same keyed reconcile as its rows, so it carries a key of its own.
const EMPTY_STATE_KEY = "empty-state";

// The change-password route answers 401 for a wrong current password, which is an answer about the credential typed into the form rather than an expired session, so the page tells the two apart by the message the route gives.
const WRONG_CURRENT_PASSWORD_ERROR = "current password is incorrect";

// A sign-in whose account has to set a new password first is answered 403 with this message, which opens the change form before the failure is reported.
const PASSWORD_CHANGE_REQUIRED_ERROR = "password change required";

const SECRET_NAMES = ["massedToken", "hfToken"];

const JOB_SELECT_PLACEHOLDER = "Select a job\u2026";

const SETTINGS_FIELD_IDS = ["setPublicOrigin", "setLoraUrl", "setLoraStrength", "setSampler", "setSigmaKnots", "setSteps", "setShift", "setCfg"];

const NO_EXTRA_SSH_KEY_LABEL = "attach no extra key";

// The page carries both images of the pair so a browser that cannot draw the SVG still states the condition from the PNG, and both links resolve against the document URL's directory like every other file the page loads.
const FAVICON_IMAGES = {
	live: { svg: "images/diffusion-live.svg", png: "images/diffusion-live.png" },
	off: { svg: "images/diffusion-off.svg", png: "images/diffusion-off.png" }
};

const ERROR_SLOT_IDS = ["loginError", "changeError", "logoutError", "dashboardError", "instanceError", "queueError", "outputsError", "statusError", "jobLogError", "controlLogError", "settingsError", "secretsError", "sshKeysError", "usersError", "telaLinkError", "createUserError"];

// Every address this page requests resolves against the page's directory, which a proxy mount reaches only when the document URL ends with a slash (docs/deployment.md "Reverse proxy").
const pageBaseUrl = new URL("./", document.baseURI);

// This is the one place a server address becomes a URL: stripping the leading slashes keeps a path from rooting itself at the domain root, which is the form that breaks whenever the page is not mounted there, and stripping the leading backslashes too keeps a backslash-prefixed path from resolving as a protocol-relative URL on another origin.
function apiUrl(path) {
	return new URL(path.replace(/^[\\/]+/, ""), pageBaseUrl).href;
}

const state = {
	user: null,
	eventSource: null,
	tab: "dashboard",
	queue: [],
	queueDepth: null,
	outputs: [],
	users: [],
	ownTelaLink: null,
	ownTelaLinkCreatedAt: null,
	ownTelaLinkMintSeq: 0,
	sshKeys: [],
	sshKeysLoaded: false,
	sshKeysListingRead: false,
	runtime: null,
	instance: null,
	// The moment this browser closes the instance's connection, as an epoch millisecond on the browser's own clock: the server answers how much time is left, and the countdown measures from the moment that answer arrived rather than against the browser's clock.
	instanceDeadlineAt: null,
	lastFocused: null,
	errorRevisions: {},
	sessionEpoch: 0,
	regionReads: { instance: 0, cost: 0, queue: 0, queueDepth: 0, outputs: 0, status: 0, settings: 0, secrets: 0, sshKeys: 0, users: 0, jobs: 0, ownTelaLink: 0, jobLog: 0, controlLog: 0 },
	renderedFields: {}
};

function $(id) {
	return document.getElementById(id);
}

function make(tag, className, text) {
	const node = document.createElement(tag);
	if (className) setClassName(node, className);
	if (text !== undefined && text !== null) node.textContent = String(text);
	return node;
}

function clear(node) {
	while (node.firstChild) node.removeChild(node.firstChild);
}

function option(value, label) {
	const node = document.createElement("option");
	node.value = value;
	node.textContent = label;
	return node;
}

function setText(node, value) {
	const text = value === null || value === undefined ? "\u2014" : String(value);
	if (node.textContent !== text) node.textContent = text;
}

function setClassName(node, className) {
	if (node.className !== className) node.className = className;
}

function setHidden(node, hidden) {
	if (node.hidden !== hidden) node.hidden = hidden;
}

// A table's column count comes from the header row in the markup, so a column added there needs no second edit wherever the count is used.
function tableColumnCount(bodyId) {
	const body = $(bodyId);
	const table = body === null ? null : body.closest("table");
	const header = table === null ? null : table.querySelector("thead tr");
	if (header === null) throw new Error(bodyId + " has no header row to count its columns");
	return header.children.length;
}

const QUEUE_COLUMNS = tableColumnCount("queueBody");
const OUTPUTS_COLUMNS = tableColumnCount("outputsBody");
const USER_COLUMNS = tableColumnCount("usersBody");

function emptyStateRow(columnCount, message) {
	const row = make("tr");
	const messageCell = make("td", "muted", message);
	messageCell.colSpan = columnCount;
	row.appendChild(messageCell);
	return row;
}

// A keyed region keeps the nodes its last answer created, so a refresh rewrites only the text and classes that changed and leaves scroll position, focus, and the field the operator is typing into where they were; a placeholder carries no key and leaves with the first answer.
function reconcileKeyed(container, entries, createNodes, updateNodes) {
	const groups = new Map();
	Array.from(container.children).forEach(function (child) {
		const key = child.dataset.key;
		if (key === undefined) {
			child.remove();
			return;
		}
		const group = groups.get(key);
		if (group === undefined) groups.set(key, [child]);
		else group.push(child);
	});
	let cursor = container.firstElementChild;
	entries.forEach(function (entry) {
		const key = String(entry.key);
		let nodes = groups.get(key);
		if (nodes === undefined) {
			nodes = createNodes(entry);
			nodes.forEach(function (node) { node.dataset.key = key; });
		} else {
			groups.delete(key);
		}
		updateNodes(nodes, entry);
		if (nodes[0] === cursor) {
			cursor = nodes[nodes.length - 1].nextElementSibling;
			return;
		}
		nodes.forEach(function (node) { container.insertBefore(node, cursor); });
	});
	groups.forEach(function (nodes) {
		nodes.forEach(function (node) { node.remove(); });
	});
}

// A definition list's fields are keyed like rows, so a value that did not change keeps its nodes and the order comes from the entries rather than from the previous render.
function renderFields(definitionList, entries) {
	reconcileKeyed(definitionList, entries, function () {
		return [make("dt"), make("dd")];
	}, function (nodes, entry) {
		const labelled = entry.label !== undefined;
		setText(nodes[0], labelled ? entry.label : "");
		setHidden(nodes[0], !labelled);
		setText(nodes[1], entry.value);
		setClassName(nodes[1], [entry.mono ? "mono" : "", entry.className || ""].filter(Boolean).join(" "));
	});
}

// A select's options are keyed by their value like any other region, so a listing that answers again rewrites only the options that changed instead of emptying a list the operator may have open.
function reconcileOptions(select, options) {
	reconcileKeyed(select, options, function (entry) {
		return [option(entry.key, entry.label)];
	}, function (nodes, entry) {
		setText(nodes[0], entry.label);
	});
}

// A region's spinner belongs to its first load: it sits in the slot the first answer will fill, and once the region holds an answer a later read leaves that answer on screen.
function regionLoadingLine() {
	const line = make("div", "region-loading");
	line.dataset.loading = "true";
	line.appendChild(make("span", "spinner"));
	return line;
}

function showTableLoading(body, columnCount) {
	if (body.querySelector("[data-key], [data-loading]") !== null) return;
	const row = make("tr");
	row.dataset.loading = "true";
	const spanningCell = make("td");
	spanningCell.colSpan = columnCount;
	spanningCell.appendChild(regionLoadingLine());
	row.appendChild(spanningCell);
	body.appendChild(row);
}

function showFieldsLoading(definitionList) {
	if (definitionList.querySelector("[data-key], [data-loading]") !== null) return;
	definitionList.appendChild(regionLoadingLine());
}

function showLogLoading(logView) {
	if (logView.textContent !== "" || logView.querySelector("[data-loading]") !== null) return;
	const spinner = make("span", "spinner");
	spinner.dataset.loading = "true";
	logView.appendChild(spinner);
}

function withdrawRegionLoading(container) {
	container.querySelectorAll("[data-loading]").forEach(function (node) {
		node.remove();
	});
}

function dismissButton(onDismiss) {
	const button = make("button", "ghost small", "Dismiss");
	button.type = "button";
	button.addEventListener("click", onDismiss);
	return button;
}

// Every error line keeps the message it was given until the operator dismisses it, the session ends, or a retry of the action that wrote it comes back without an error of its own, which is the rule docs/deployment.md "Dashboard readings that are not faults" states.
// A line whose refusal carries rows of its own hands the dismissal to them, so dismissing the verdict takes the rows it explains with it.
function setError(id, message, onDismiss) {
	const node = $(id);
	if (node === null) throw new Error(id + " is not an error line the page carries");
	state.errorRevisions[id] = (state.errorRevisions[id] || 0) + 1;
	clear(node);
	if (!message) {
		setHidden(node, true);
		return;
	}
	// The slot holds one line and cuts the rest with an ellipsis, so the full message rides the element's own text and its title.
	const messageSpan = make("span", null, message);
	messageSpan.title = message;
	node.appendChild(messageSpan);
	node.appendChild(dismissButton(function () {
		setError(id, "");
		if (onDismiss) onDismiss();
	}));
	setHidden(node, false);
}

// An action remembers the lines it owns before it starts and never clears one of them on the way in, so the same rule holds at every call site: a line nothing has written since still holds the error the operator was reading and clears when the action comes back clean, while a refusal the action reports meanwhile stays on screen.
function errorSnapshot(ids) {
	return ids.map(function (id) { return { id: id, revision: state.errorRevisions[id] || 0 }; });
}

function clearUnchangedErrors(snapshot) {
	snapshot.forEach(function (entry) {
		if ((state.errorRevisions[entry.id] || 0) === entry.revision) setError(entry.id, "");
	});
}

function showNotice(node, message, className) {
	clear(node);
	setClassName(node, className);
	node.appendChild(make("span", null, message));
	node.appendChild(dismissButton(function () {
		clear(node);
		setHidden(node, true);
	}));
	setHidden(node, false);
}

function notice(message) {
	showNotice($("notice"), message, "notice");
}

function errorNotice(message) {
	showNotice($("errorNotice"), message, "notice error-notice");
}

function hideNotice(id) {
	const node = $(id);
	clear(node);
	setHidden(node, true);
}

// Errors stay in their slots until dismissed, so ending a session clears them instead of showing the previous account's failures to whoever signs in next.
// The retained control plane log is the server's own output rather than this account's, and its card hides nothing more than the admin toggle, so the text leaves the page with the session that fetched it.
function clearErrors() {
	ERROR_SLOT_IDS.forEach(function (id) {
		setError(id, "");
	});
	$("controlLogView").textContent = "";
	hideNotice("notice");
	hideNotice("errorNotice");
}

// An edge in front of the host answers its own HTML error page when a request runs long, so this flattens the markup out of a non-JSON reply before it becomes one bounded line; the excerpt reaches the page through textContent, so stripping tags is readability rather than escaping.
function replyExcerpt(text) {
	const withoutBlocks = String(text || "")
		.replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, " ")
		.replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, " ");
	const flat = withoutBlocks.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
	if (flat.length <= MAX_REPLY_EXCERPT_CHARS) return flat;
	return flat.slice(0, MAX_REPLY_EXCERPT_CHARS) + "...";
}

// JSON.parse reports malformed text only by throwing, so this single boundary turns that failure into a typed result that both the response reader and the event listeners branch on instead of catching it themselves.
function parseJsonText(text) {
	try {
		return { ok: true, value: JSON.parse(text) };
	} catch (err) {
		return { ok: false };
	}
}

function readJson(res) {
	return res.text().then(function (text) {
		if (!text) return null;
		const parsed = parseJsonText(text);
		return parsed.ok ? parsed.value : { nonJsonText: text };
	});
}

function api(path, options) {
	const requestOptions = options || {};
	const method = (requestOptions.method || "GET").toUpperCase();
	const headers = Object.assign({}, requestOptions.headers || {});
	if (method !== "GET" && method !== "HEAD") headers[CSRF_HEADER] = "1";
	const init = { method: method, headers: headers, credentials: "same-origin" };
	if (requestOptions.json !== undefined) {
		headers["Content-Type"] = "application/json";
		init.body = JSON.stringify(requestOptions.json);
	}
	return fetch(apiUrl(path), init).then(function (res) {
		return readJson(res).then(function (data) {
			if (!res.ok) {
				const notJsonExcerpt = data && typeof data.nonJsonText === "string" ? replyExcerpt(data.nonJsonText) : "";
				const statusMessage = "HTTP " + res.status + (notJsonExcerpt ? ": " + notJsonExcerpt : "");
				const message = data && typeof data.error === "string" ? data.error : statusMessage;
				// The refusal a wrong current password carries is about the credential in the form and not about the session, so only the other 401s end the session.
				if (res.status === 401 && !requestOptions.suppressUnauthorizedHandling && message !== WRONG_CURRENT_PASSWORD_ERROR) {
					handleUnauthorized();
					throw new Error("Session expired");
				}
				if (res.status === 403 && message === PASSWORD_CHANGE_REQUIRED_ERROR) showChange(true);
				const refusal = new Error(message);
				// A secret test answers the checks it failed as rows of their own, so the refusal carries them beside its message instead of flattening them into it.
				if (data && Array.isArray(data.failures)) refusal.failures = data.failures;
				throw refusal;
			}
			return data;
		});
	});
}

// A listing answer the page cannot find a list in is a contract change rather than an empty region, so it fails with the field it looked for instead of drawing an empty-state line over data the page could not read.
function itemsOf(data, key) {
	if (Array.isArray(data)) return data;
	if (data && Array.isArray(data.items)) return data.items;
	if (key && data && Array.isArray(data[key])) return data[key];
	throw new Error("the response carried no " + (key || "items") + " list");
}

// A region applies an answer only while it is the newest read of that region, so an event-driven read and a manual refresh that answer out of order cannot leave the older answer on screen, and a read still in flight when the session ends cannot repaint the next account's screen.
function beginRegionRead(region) {
	state.regionReads[region] += 1;
	return state.regionReads[region];
}

function isNewestRegionRead(region, seq) {
	return state.regionReads[region] === seq;
}

// An action writes to the page only while the session that started it is still the current one, so a failure that arrives after the session ended cannot leave the previous account's error line for the next account to read.
function sessionEpoch() {
	return state.sessionEpoch;
}

function isCurrentSession(epoch) {
	return state.sessionEpoch === epoch;
}

function countText(count, singular, plural) {
	return count + " " + (count === 1 ? singular : plural);
}

function shortId(id) {
	return id ? String(id).slice(0, 8) : "\u2014";
}

function humanBytes(bytes) {
	if (bytes === null || bytes === undefined || Number.isNaN(bytes)) return "\u2014";
	if (bytes < 1024) return bytes + " B";
	if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KiB";
	if (bytes < 1024 * 1024 * 1024) return (bytes / 1024 / 1024).toFixed(1) + " MiB";
	return (bytes / 1024 / 1024 / 1024).toFixed(2) + " GiB";
}

function centsText(cents) {
	if (cents === null || cents === undefined) return "unknown";
	return "$" + (cents / 100).toFixed(2);
}

function setConnection(connected) {
	const node = $("connection");
	node.textContent = connected ? "connected" : "disconnected";
	setClassName(node, "conn " + (connected ? "conn-on" : "conn-off"));
}

// A Massed instance is live while it is starting or running, which is the state the page pays for and serves from; an instance being torn down, one that ended, and a page that has read nothing yet all carry the off image.
function liveInstanceStatus(status) {
	return status === "launching" || status === "booting" || status === "ready";
}

function setFavicon(live) {
	const images = live ? FAVICON_IMAGES.live : FAVICON_IMAGES.off;
	$("faviconSvg").href = images.svg;
	$("faviconPng").href = images.png;
}

// Ending a session drops everything the account that just left put on the page: the next account to sign in on this tab would otherwise see it, and would keep seeing it wherever its own first read fails.
function clearSession() {
	closePreview();
	setText($("previewTitle"), "");
	clear($("queueBody"));
	clear($("outputsBody"));
	clear($("instanceInfo"));
	clear($("costInfo"));
	clear($("prereqInfo"));
	setText($("statusView"), "");
	setText($("jobLogView"), "");
	setText($("queueDepth"), "");
	setText($("recheckResult"), "");
	clear($("recheckFailures"));
	clear($("secretFailures"));
	setText($("whoami"), "");
	resetJobSelect();
	clearSettingsForm();
	selectAdminSection("runtime");
	setSshKeySelectPending();
	resetSecretStatuses();
	state.renderedFields = {};
	state.runtime = null;
	state.instance = null;
	state.instanceDeadlineAt = null;
	// The icon states an instance condition the previous account's read produced, so it returns to the off image with the rest of that account's answers.
	setFavicon(false);
	// With no record left to report, the Overview offers no instance action until the next account's own read answers.
	applyInstanceActions();
	state.queue = [];
	state.queueDepth = null;
	state.outputs = [];
	state.users = [];
	state.sshKeys = [];
	state.sshKeysLoaded = false;
	state.sshKeysListingRead = false;
	// An action the previous account started belongs to the session that just ended, so a failure it reports for a request still in flight lands nowhere.
	state.sessionEpoch += 1;
	// A read the previous account started is no longer the newest read of its region, so its answer lands nowhere.
	Object.keys(state.regionReads).forEach(function (region) {
		state.regionReads[region] += 1;
	});
}

// Nothing the previous account typed into a credential field or a filter stays in the page for the next one, and this stays out of clearErrors(): that runs on ordinary failures while the session is still live, where the token an admin just typed has to survive.
function clearCredentials() {
	$("username").value = "";
	$("password").value = "";
	SECRET_NAMES.forEach(function (name) {
		$("secretValue-" + name).value = "";
	});
	clearChangeForm();
	clearCreateUserForm();
	resetOutputFilters();
}

function resetJobSelect() {
	const select = $("logJobSelect");
	reconcileOptions(select, [{ key: "", label: JOB_SELECT_PLACEHOLDER }]);
	select.value = "";
}

// A failed settings read leaves the form empty and refuses to save, so the previous admin's values do not wait here for the next one.
function clearSettingsForm() {
	SETTINGS_FIELD_IDS.forEach(function (id) {
		$(id).value = "";
	});
}

// A status cell holds "unread" wherever the page has no answer to show: the state the markup ships, the state ending a session returns the cells to, and the state a failed read leaves them in.
function setSecretStatusUnread(name) {
	const node = $("secretStatus-" + name);
	setText(node, "unread");
	setClassName(node, "muted");
}

// The secret statuses are the Admin view's loaded answers, so ending a session puts them back to the unread state the markup starts with instead of leaving the previous account's set or not-set verdict on the page.
function resetSecretStatuses() {
	SECRET_NAMES.forEach(setSecretStatusUnread);
}

// loadOutputs submits these controls, so a filter the previous account typed would ride the next account's first Outputs read.
function resetOutputFilters() {
	$("filterUser").value = "";
	$("filterModel").value = "";
	$("filterStatus").value = "";
}

function showLogin() {
	state.user = null;
	clearSession();
	clearUsers();
	clearOwnTelaLink();
	clearErrors();
	clearCredentials();
	setUserMenuOpen(false);
	// The views belong to the account that just left, so the next sign-in starts on the Overview; refreshAll() reads everything the Overview needs, while the views behind the other nav items reload when they are selected.
	selectTab("dashboard");
	setHidden($("loginView"), false);
	setHidden($("changeView"), true);
	setHidden($("appView"), true);
	setHidden($("sessionView"), true);
	if (state.eventSource) {
		state.eventSource.close();
		state.eventSource = null;
	}
	setConnection(false);
}

function showChange(forced) {
	setHidden($("loginView"), true);
	setHidden($("changeView"), false);
	setHidden($("appView"), true);
	setHidden($("sessionView"), true);
	// A forced change is the only way forward, so it offers no way back to the app; a voluntary one is entered from the app and returns there.
	const subtitle = forced ? "You must set a new password before continuing." : "Choose a new password for this account.";
	$("changeSubtitle").textContent = subtitle;
	setHidden($("changeCancel"), forced);
	setError("changeError", "");
	if (state.eventSource) {
		state.eventSource.close();
		state.eventSource = null;
	}
	setConnection(false);
}

function showApp() {
	if (state.user && state.user.mustChangePassword) {
		showChange(true);
		return Promise.resolve();
	}
	setHidden($("loginView"), true);
	setHidden($("changeView"), true);
	setHidden($("appView"), false);
	setHidden($("sessionView"), true);
	$("whoami").textContent = state.user ? state.user.username + (state.user.isAdmin ? " (admin)" : "") : "";
	document.querySelectorAll(".admin-only").forEach(function (node) {
		setHidden(node, !(state.user && state.user.isAdmin));
	});
	applyInstanceActions();
	return refreshAll().then(function () {
		connectEvents();
	});
}

function handleUnauthorized() {
	if (!state.user) return;
	showLogin();
	setError("loginError", "Session expired. Sign in again.");
}

function selectTab(name) {
	state.tab = name;
	document.querySelectorAll(".nav-item").forEach(function (node) {
		node.classList.toggle("active", node.dataset.tab === name);
	});
	document.querySelectorAll(".view-panel").forEach(function (node) {
		node.classList.toggle("active", node.id === "view-" + name);
	});
	if (name === "dashboard" && state.user) loadDashboard();
	if (name === "queue") {
		loadQueue();
		loadQueueDepth();
	}
	if (name === "outputs") loadOutputs();
	if (name === "tela") loadOwnTelaLink();
	if (name === "settings") loadSettings();
	if (name === "logs") {
		loadJobs();
		loadStatus("statusError");
		loadControlLog($("loadControlLog"));
	}
}

// One Admin subsection is on screen at a time, and the pick survives a switch to another view so returning to Admin lands where the operator left off.
function selectAdminSection(name) {
	document.querySelectorAll(".section-tab").forEach(function (node) {
		node.classList.toggle("active", node.dataset.section === name);
	});
	document.querySelectorAll(".section-pane").forEach(function (node) {
		node.classList.toggle("active", node.id === "admin-" + name);
	});
}

function setUserMenuOpen(open) {
	setHidden($("userMenu"), !open);
	$("userMenuBtn").setAttribute("aria-expanded", open ? "true" : "false");
}

function refreshAll() {
	return Promise.all([loadInstance(), loadQueue(), loadOutputs(), loadStatus("dashboardError")]);
}

function loadDashboard() {
	return Promise.all([loadInstance(), loadStatus("dashboardError")]);
}

// A prerequisite re-check retries the control-key registration before it probes.
function probePrerequisites(epoch) {
	return api("api/prerequisites", { method: "POST" }).then(function (data) {
		if (!isCurrentSession(epoch)) return null;
		renderPrerequisites(data.prerequisites);
		return data.prerequisites;
	});
}

// A select is a replaced element and cannot paint the ::after a busy button draws its spinner in, so the busy class goes only on the controls that can show it while every control still gets the disabled state and the aria-busy attribute.
function setControlBusy(control, busy) {
	control.disabled = busy;
	control.setAttribute("aria-busy", busy ? "true" : "false");
	if (control.tagName === "BUTTON") control.classList.toggle("busy", busy);
}

// A control that drives an async panel action disables itself until the action settles either way, so a rejected action cannot leave it stuck busy.
function withBusyControl(control, action) {
	setControlBusy(control, true);
	return action().then(function () {
		setControlBusy(control, false);
	}, function (err) {
		setControlBusy(control, false);
		throw err;
	});
}

// Either way the dashboard reloads, and the reload's status read shows the report the re-check stored; a refused re-check is written after the reload because the reload's status read settles that same error line.
function refreshDashboard() {
	const errors = errorSnapshot(["dashboardError", "instanceError"]);
	const epoch = sessionEpoch();
	return withBusyControl($("refreshDashboard"), function () {
		return recheckPrerequisites().then(function (failure) {
			return loadDashboard().then(function () {
				if (!isCurrentSession(epoch)) return;
				if (failure !== null) setError("dashboardError", failure);
			});
		});
	}).then(function () {
		clearUnchangedErrors(errors);
	}).catch(function (err) {
		if (!isCurrentSession(epoch)) return;
		console.error("dashboard refresh failed", err);
		errorNotice("Failed to refresh dashboard: " + err.message);
	});
}

function loadInstance() {
	const seq = beginRegionRead("instance");
	showFieldsLoading($("instanceInfo"));
	return api("api/instance").then(function (data) {
		if (!isNewestRegionRead("instance", seq)) return;
		state.instance = data;
		setInstanceDeadline(data.idleRemainingMs);
		renderInstance(data);
	}).catch(function (err) {
		if (!isNewestRegionRead("instance", seq)) return;
		withdrawRegionLoading($("instanceInfo"));
		setError("instanceError", err.message);
	}).then(function () {
		// The cost block answers whether or not the instance read did, and the newest instance read owns the cost read that follows it.
		if (!isNewestRegionRead("instance", seq)) return;
		return loadCost();
	});
}

// Each read the cost block shows answers with either its payload or the reason it failed, so a read the page could not complete still names why instead of leaving its rows out of the panel.
function readCost(path) {
	return api(path).then(
		function (data) { return { ok: true, data: data }; },
		function (err) { return { ok: false, message: err.message }; }
	);
}

function loadCost() {
	const seq = beginRegionRead("cost");
	showFieldsLoading($("costInfo"));
	return Promise.all([readCost("api/instance/availability"), readCost("api/instance/balance")]).then(function (results) {
		if (!isNewestRegionRead("cost", seq)) return;
		renderFields($("costInfo"), costEntries(results[0], results[1]));
	});
}

// The server answers how long the instance has left, and that is the only reading the countdown counts from: the moment the answer arrived is stamped on this browser's clock, so a browser whose clock is behind the control plane's still counts down the time the instance really has.
function setInstanceDeadline(remainingMs) {
	state.instanceDeadlineAt = typeof remainingMs === "number" && Number.isFinite(remainingMs) ? Date.now() + Math.max(0, remainingMs) : null;
}

// The countdown counts to the deadline the server's idle watchdog would terminate the instance at, measured from the moment that deadline was received, and its colour is how far into the idle window it has run: green above half the window, yellow from half down, red at a quarter and below.
function countdownEntry(instance) {
	const windowMs = typeof instance.idleTimeoutMs === "number" ? instance.idleTimeoutMs : Number.NaN;
	if (state.instanceDeadlineAt === null || !Number.isFinite(windowMs)) {
		return { key: "countdown", label: "Terminates in", value: "\u2014", className: "muted" };
	}
	const remainingMs = Math.max(0, state.instanceDeadlineAt - Date.now());
	// The seconds round down, so the countdown never promises more time than the instance has left.
	const totalSeconds = Math.floor(remainingMs / 1000);
	const className = remainingMs > windowMs / 2 ? "ok" : remainingMs > windowMs / 4 ? "warn" : "bad";
	return {
		key: "countdown",
		label: "Terminates in",
		value: Math.floor(totalSeconds / 60) + ":" + String(totalSeconds % 60).padStart(2, "0"),
		mono: true,
		className: className
	};
}

function instanceEntries(instance) {
	const status = instance.status || "absent";
	const entries = [{ key: "status", label: "Status", value: status, className: status === "ready" ? "ok" : status === "error" ? "bad" : "warn" }];
	entries.push(countdownEntry(instance));
	if (instance.derived) entries.push({ key: "derived", label: "Derived", value: instance.derived });
	if (instance.uuid) entries.push({ key: "uuid", label: "UUID", value: instance.uuid, mono: true });
	if (instance.ip) entries.push({ key: "ip", label: "IP", value: instance.ip, mono: true });
	if (instance.productName) entries.push({ key: "product", label: "Product", value: instance.productName });
	// The instance record carries a price only once it exists, so the row waits for one instead of reading "unknown" for the whole of a deployment that has not launched yet.
	if (typeof instance.priceCentsPerHour === "number") entries.push({ key: "price", label: "Price", value: centsText(instance.priceCentsPerHour) + " / hr" });
	if (instance.launchedAt) entries.push({ key: "launched", label: "Launched", value: instance.launchedAt });
	if (instance.launchWarning) entries.push({ key: "warning", label: "Warning", value: instance.launchWarning, className: "warn" });
	if (instance.lastError) entries.push({ key: "lastError", label: "Last error", value: instance.lastError, className: "bad" });
	return entries;
}

function renderInstance(instance) {
	renderFields($("instanceInfo"), instanceEntries(instance));
	setFavicon(liveInstanceStatus(instance.status));
	applyInstanceActions();
}

// Between reads the countdown ticks from the answer already loaded, so the deadline it counts to stays the one the server reported and only the numbers inside the panel change.
function tickInstanceCountdown() {
	if (state.tab !== "dashboard" || state.instance === null) return;
	renderFields($("instanceInfo"), instanceEntries(state.instance));
}

// The server acts only on an instance it holds an id for and the vendor only on one it has not torn down, so the buttons follow a live instance: a failure record carrying a termination time names an instance that is already gone, so it offers a fresh launch instead of offering restart and terminate for an instance the vendor no longer has.
function instanceActionVisibility(instance) {
	const status = instance && instance.status ? instance.status : "absent";
	const hasInstance = Boolean(instance && instance.uuid);
	const terminated = Boolean(instance && instance.terminatedAt);
	const live = hasInstance && !terminated;
	// A launching record carries no vendor id until the vendor answers, so a restart has nothing to reboot and is refused, while a terminate is admitted and stops the launch at its next step: keeping it on offer is what lets the page end an accidental launch.
	const launching = status === "launching" && !terminated;
	const ending = status === "tearing-down" || status === "terminated";
	const launchable = status === "absent" || status === "terminated" || terminated || (status === "error" && !hasInstance);
	// Restart is a troubleshooting control available whenever a live instance exists, including while it boots, while Terminate stays available to end a boot that never finishes or a launch the vendor has not answered yet.
	return { launch: launchable, restart: live && !ending, terminate: (live || launching) && !ending };
}

// The buttons report what a read answered, so an instance the page has not read yet leaves the card with no action at all: assuming an absent instance offers a launch a live one refuses, and the first answer then takes the button away again.
function applyInstanceActions() {
	if (state.instance === null) {
		setHidden($("launchBtn"), true);
		setHidden($("troubleshoot"), true);
		setHidden($("restartBtn"), true);
		setHidden($("terminateBtn"), true);
		return;
	}
	const allowed = instanceActionVisibility(state.instance);
	setHidden($("launchBtn"), !allowed.launch);
	setHidden($("troubleshoot"), !allowed.restart);
	setHidden($("restartBtn"), !allowed.restart);
	setHidden($("terminateBtn"), !allowed.terminate);
}

function costEntries(availability, balance) {
	const entries = [];
	if (!availability.ok) {
		// A capacity read the page could not complete keeps its row and names the failure the way the balance read beside it does.
		entries.push({ key: "capacity", label: "Capacity", value: availability.message, className: "bad" });
	} else if (availability.data && availability.data.availability) {
		appendAvailabilityEntries(entries, availability.data.availability);
	}
	if (!balance.ok) {
		// Both amounts come from one answer, so a failed read names the same reason on both rows instead of showing an amount the page made up.
		entries.push({ key: "balance", label: "Balance", value: balance.message, className: "bad" });
		entries.push({ key: "spend", label: "Session spend", value: balance.message, className: "muted" });
		return entries;
	}
	const cost = balance.data || {};
	if (cost.balance && cost.balance.status === "available") {
		entries.push({ key: "balance", label: "Balance", value: centsText(cost.balance.cents) });
	} else {
		// The balance read names why it cannot answer, so the page repeats that reason rather than a status word it invented, and a payload that carries no reason says the control plane reported none rather than naming one it never sent.
		const reason = cost.balance && cost.balance.reason ? cost.balance.reason : "the control plane reported no reason";
		entries.push({ key: "balance", label: "Balance", value: reason, className: "muted" });
	}
	entries.push({ key: "spend", label: "Session spend", value: centsText(cost.spendCents) });
	return entries;
}

// The availability row is the number of servers the inventory reports for what a launch would take, summed over the preferred products: a read that failed names its failure where the count would sit instead of reading as no servers available, and a vendor that answered only whether capacity is available leaves the count unknown rather than standing in as one.
function appendAvailabilityEntries(entries, availability) {
	const readFailure = availability.inventoryRead === "failed" ? "vendor inventory read failed" + (availability.inventoryReadReason ? ": " + availability.inventoryReadReason : "") : "";
	if (readFailure) {
		entries.push({ key: "capacity", label: "Servers available", value: readFailure, className: "bad" });
	} else if (typeof availability.serversAvailable === "number") {
		entries.push({ key: "capacity", label: "Servers available", value: availability.serversAvailable, className: availability.serversAvailable > 0 ? "ok" : "bad" });
	} else {
		entries.push({ key: "capacity", label: "Servers available", value: "not reported", className: "muted" });
	}
	if (!readFailure && availability.refusal) entries.push({ key: "refusal", label: "Refusal", value: availability.refusal, className: "bad" });
	if (availability.productName) entries.push({ key: "product", label: "Product", value: availability.productName });
	if (availability.regionsWithCapacityAvailable && availability.regionsWithCapacityAvailable.length) {
		entries.push({ key: "regions", label: "Regions", value: availability.regionsWithCapacityAvailable.join(", ") });
	}
}

function loadQueue() {
	const seq = beginRegionRead("queue");
	showTableLoading($("queueBody"), QUEUE_COLUMNS);
	return api("api/queue").then(function (data) {
		if (!isNewestRegionRead("queue", seq)) return;
		state.queue = itemsOf(data, "jobs");
		renderQueue();
	}).catch(function (err) {
		if (!isNewestRegionRead("queue", seq)) return;
		withdrawRegionLoading($("queueBody"));
		setError("queueError", err.message);
	});
}

const QUEUE_ACTIONS = [
	{ action: "up", label: "\u2191", className: "ghost small" },
	{ action: "down", label: "\u2193", className: "ghost small" },
	{ action: "bump", label: "Bump", className: "ghost small" },
	{ action: "cancel", label: "Cancel", className: "ghost small danger" }
];

// The reorder route indexes the queued jobs alone while this listing holds every status, so a move counts queued rows only and a finished job above them shifts nothing.
function queuedJobs() {
	return state.queue.filter(function (job) { return job.status === "queued"; });
}

// A row's number counts queued rows alone, like the index a move sends, so a finished job above the queue does not shift it; a job that has left the queue has no place to show.
function queueEntries() {
	if (state.queue.length === 0) return [{ key: EMPTY_STATE_KEY, empty: true }];
	const queued = queuedJobs();
	return state.queue.map(function (job) {
		const index = queued.findIndex(function (candidate) { return candidate.id === job.id; });
		return { key: job.id, job: job, queuedPlace: index < 0 ? null : index + 1 };
	});
}

function createQueueRow(entry) {
	if (entry.empty) return [emptyStateRow(QUEUE_COLUMNS, "Queue is empty.")];
	const row = make("tr");
	row.appendChild(make("td", "num"));
	row.appendChild(make("td", "mono"));
	row.appendChild(make("td"));
	const tagCell = make("td");
	tagCell.appendChild(make("span", "tag"));
	row.appendChild(tagCell);
	const statusCell = make("td");
	statusCell.appendChild(make("span", "status"));
	row.appendChild(statusCell);
	const actions = make("td");
	QUEUE_ACTIONS.forEach(function (spec) {
		const button = make("button", spec.className, spec.label);
		button.type = "button";
		button.dataset.queueAction = spec.action;
		actions.appendChild(button);
		actions.appendChild(document.createTextNode(" "));
	});
	row.appendChild(actions);
	return [row];
}

function updateQueueRow(nodes, entry) {
	if (entry.empty) return;
	const cells = nodes[0].cells;
	const job = entry.job;
	setText(cells[0], entry.queuedPlace);
	setText(cells[1], job.model + "/" + job.kind + " " + shortId(job.id));
	setText(cells[2], job.owner);
	const tag = cells[3].firstElementChild;
	setText(tag, job.tag || "");
	setHidden(tag, !job.tag);
	const status = cells[4].firstElementChild;
	setText(status, job.status);
	setClassName(status, "status status-" + job.status);
	const queued = job.status === "queued";
	Array.from(cells[5].children).forEach(function (button) {
		setHidden(button, !queued);
	});
}

// The listing below the head holds jobs of every status and, for a member, only their own, while the count beside it spans every user's jobs because the instance is shared, so the head names whose work it counts instead of reading as the number of rows shown.
function renderQueueDepth() {
	setText($("queueDepth"), state.queueDepth === null ? "" : countText(state.queueDepth, "job queued", "jobs queued") + " across all users");
}

// The host probe is left out because the count needs no SSH round trip, for the same reason the instance confirmations skip it, and a failed read keeps the last count the head was given rather than reporting a depth of zero.
function loadQueueDepth() {
	const seq = beginRegionRead("queueDepth");
	return api("api/status?host=skip").then(function (data) {
		if (!isNewestRegionRead("queueDepth", seq)) return;
		state.queueDepth = countField(data, "queueDepth");
		renderQueueDepth();
	}).catch(function (err) {
		if (!isNewestRegionRead("queueDepth", seq)) return;
		setError("queueError", err.message);
	});
}

function renderQueue() {
	reconcileKeyed($("queueBody"), queueEntries(), createQueueRow, updateQueueRow);
}

// The queue body carries one click listener for every row the reconcile keeps, reuses, or drops.
function onQueueAction(event) {
	const button = event.target.closest("button[data-queue-action]");
	if (button === null) return;
	const row = button.closest("tr");
	if (row === null) return;
	const action = button.dataset.queueAction;
	if (action === "up") moveJob(button, row.dataset.key, -1);
	if (action === "down") moveJob(button, row.dataset.key, 1);
	if (action === "bump") bumpJob(button, row.dataset.key);
	if (action === "cancel") cancelJob(button, row.dataset.key);
}

// A queue action sends its request and repaints the queue, so a refusal lands on the queue's error line and the reload that follows a success clears a line nothing has written since.
function runQueueAction(button, request) {
	const errors = errorSnapshot(["queueError"]);
	const epoch = sessionEpoch();
	return withBusyControl(button, function () {
		return request()
			.then(loadQueue)
			.catch(function (err) {
				if (!isCurrentSession(epoch)) return;
				setError("queueError", err.message);
			});
	}).then(function () { clearUnchangedErrors(errors); });
}

// The row's buttons carry their job's id rather than the row's position, so a reorder or a refresh never leaves a button aiming at the position its row used to hold.
// The position a move sends is that job's index among the queued jobs, the index space the reorder route reads.
function moveJob(button, id, offset) {
	const index = queuedJobs().findIndex(function (job) { return job.id === id; });
	if (index < 0 || index + offset < 0) return Promise.resolve();
	return runQueueAction(button, function () {
		return api("api/queue/" + encodeURIComponent(id), { method: "PATCH", json: { position: index + offset } });
	});
}

function bumpJob(button, id) {
	return runQueueAction(button, function () {
		return api("api/queue/" + encodeURIComponent(id) + "/bump", { method: "POST" });
	});
}

function cancelJob(button, id) {
	return runQueueAction(button, function () {
		return api("api/queue/" + encodeURIComponent(id), { method: "DELETE" });
	});
}

function loadOutputs() {
	const params = new URLSearchParams();
	const userFilter = $("filterUser").value.trim();
	if (userFilter) params.set("owner", userFilter);
	if ($("filterModel").value) params.set("model", $("filterModel").value);
	if ($("filterStatus").value) params.set("status", $("filterStatus").value);
	const query = params.toString();
	const seq = beginRegionRead("outputs");
	showTableLoading($("outputsBody"), OUTPUTS_COLUMNS);
	return api("api/outputs" + (query ? "?" + query : "")).then(function (data) {
		if (!isNewestRegionRead("outputs", seq)) return;
		state.outputs = itemsOf(data, "outputs");
		renderOutputs();
	}).catch(function (err) {
		if (!isNewestRegionRead("outputs", seq)) return;
		withdrawRegionLoading($("outputsBody"));
		setError("outputsError", err.message);
	});
}

function applyOutputFilters() {
	const errors = errorSnapshot(["outputsError"]);
	return withBusyControl($("applyFilters"), function () {
		return loadOutputs();
	}).then(function () { clearUnchangedErrors(errors); });
}

function outputEntries() {
	if (state.outputs.length === 0) return [{ key: EMPTY_STATE_KEY, empty: true }];
	return state.outputs.map(function (output) {
		return { key: output.id, output: output };
	});
}

function createOutputRow(entry) {
	if (entry.empty) return [emptyStateRow(OUTPUTS_COLUMNS, "No outputs.")];
	const row = make("tr");
	row.appendChild(make("td"));
	row.appendChild(make("td"));
	row.appendChild(make("td"));
	row.appendChild(make("td", "mono"));
	row.appendChild(make("td", "num"));
	const stateCell = make("td");
	stateCell.appendChild(make("span", "status"));
	row.appendChild(stateCell);
	const previewCell = make("td");
	const view = make("button", "ghost small", "View");
	view.type = "button";
	view.dataset.outputAction = "view";
	previewCell.appendChild(view);
	previewCell.appendChild(document.createTextNode(" "));
	const download = make("a", null, "Download");
	download.setAttribute("download", "");
	previewCell.appendChild(download);
	row.appendChild(previewCell);
	return [row];
}

function updateOutputRow(nodes, entry) {
	if (entry.empty) return;
	const output = entry.output;
	const cells = nodes[0].cells;
	setText(cells[0], output.id);
	setText(cells[1], output.owner);
	setText(cells[2], output.model);
	setText(cells[3], output.filename);
	setText(cells[4], humanBytes(output.sizeBytes));
	const statePill = cells[5].firstElementChild;
	setText(statePill, output.state);
	setClassName(statePill, "status status-" + output.state);
	const available = output.state === "available";
	const view = cells[6].children[0];
	const download = cells[6].children[1];
	setHidden(view, !available);
	setHidden(download, !available);
	const href = apiUrl("api/outputs/" + encodeURIComponent(output.id) + "/content");
	if (download.getAttribute("href") !== href) download.setAttribute("href", href);
}

function renderOutputs() {
	reconcileKeyed($("outputsBody"), outputEntries(), createOutputRow, updateOutputRow);
}

// The preview button reads its output from the listing the row was drawn from, so a refresh between the draw and the click still previews the output the row names.
function onOutputAction(event) {
	const button = event.target.closest("button[data-output-action]");
	if (button === null) return;
	const row = button.closest("tr");
	if (row === null) return;
	const output = state.outputs.find(function (item) { return String(item.id) === row.dataset.key; });
	if (output !== undefined) openPreview(output);
}

function openPreview(output) {
	state.lastFocused = document.activeElement;
	$("previewTitle").textContent = output.filename + " \u00b7 " + output.owner;
	const content = $("previewContent");
	clear(content);
	const url = apiUrl("api/outputs/" + encodeURIComponent(output.id) + "/content");
	if ((output.mime || "").startsWith("video/")) {
		const video = make("video");
		video.controls = true;
		video.src = url;
		content.appendChild(video);
	} else if ((output.mime || "").startsWith("image/")) {
		const img = make("img");
		img.src = url;
		content.appendChild(img);
	} else {
		const link = make("a", null, "Download " + output.filename);
		link.href = url;
		link.setAttribute("download", "");
		content.appendChild(link);
	}
	setHidden($("previewModal"), false);
}

function closePreview() {
	const content = $("previewContent");
	clear(content);
	setHidden($("previewModal"), true);
	const previous = state.lastFocused;
	state.lastFocused = null;
	if (previous && typeof previous.focus === "function") previous.focus();
}

function loadJobs() {
	const seq = beginRegionRead("jobs");
	return api("api/jobs").then(function (data) {
		if (!isNewestRegionRead("jobs", seq)) return;
		const jobs = itemsOf(data, "jobs");
		const select = $("logJobSelect");
		const current = select.value;
		const options = [{ key: "", label: JOB_SELECT_PLACEHOLDER }];
		jobs.forEach(function (job) {
			options.push({ key: job.id, label: job.model + " \u00b7 " + shortId(job.id) + " \u00b7 " + job.status });
		});
		reconcileOptions(select, options);
		if (select.value !== current) select.value = current;
	}).catch(function (err) {
		if (!isNewestRegionRead("jobs", seq)) return;
		setError("jobLogError", err.message);
	});
}

// The status read feeds both the Logs view's snapshot and the Overview's prerequisites, so the caller names the error line that shows a failure of the read: the Logs view names its own line and the Overview names its own.
function loadStatus(errorSlot) {
	const seq = beginRegionRead("status");
	showFieldsLoading($("prereqInfo"));
	showLogLoading($("statusView"));
	return api("api/status").then(function (data) {
		if (!isNewestRegionRead("status", seq)) return;
		withdrawRegionLoading($("prereqInfo"));
		withdrawRegionLoading($("statusView"));
		setText($("statusView"), JSON.stringify(data, null, 2));
		renderPrerequisites(data.prerequisites);
		// The report rides back to the caller, which is what lets a secret change repaint the Admin view's prerequisite verdict from the probe that change started instead of leaving the last re-check's verdict standing.
		return data.prerequisites;
	}).catch(function (err) {
		if (!isNewestRegionRead("status", seq)) return;
		withdrawRegionLoading($("prereqInfo"));
		withdrawRegionLoading($("statusView"));
		setError(errorSlot, err.message);
	});
}

function refreshStatusSnapshot() {
	const errors = errorSnapshot(["statusError"]);
	return withBusyControl($("refreshStatus"), function () {
		return loadStatus("statusError");
	}).then(function () {
		clearUnchangedErrors(errors);
	});
}

function renderPrerequisites(report) {
	const entries = [];
	if (!report) {
		entries.push({ key: "unprobed", value: "not yet probed", className: "muted" });
	} else {
		(report.items || []).forEach(function (item) {
			entries.push({ key: item.name, label: item.name, value: (item.ok ? "ok" : "fail") + (item.detail ? " \u00b7 " + item.detail : ""), className: item.ok ? "ok" : "bad" });
		});
	}
	renderFields($("prereqInfo"), entries);
}

function loadJobLog() {
	const seq = beginRegionRead("jobLog");
	const id = $("logJobSelect").value;
	const view = $("jobLogView");
	if (!id) {
		setText(view, "");
		return Promise.resolve();
	}
	return withBusyControl($("loadLog"), function () {
		return api("api/jobs/" + encodeURIComponent(id) + "/log").then(function (data) {
			if (!isNewestRegionRead("jobLog", seq)) return;
			const lines = itemsOf(data, "lines");
			setText(view, lines.map(function (line) {
				return (line.ts || "") + " [" + line.stream + "] " + line.line;
			}).join("\n"));
		}).catch(function (err) {
			if (!isNewestRegionRead("jobLog", seq)) return;
			setText(view, err.message);
		});
	});
}

function loadControlLog(button) {
	if (!(state.user && state.user.isAdmin)) return Promise.resolve();
	const seq = beginRegionRead("controlLog");
	showLogLoading($("controlLogView"));
	return withBusyControl(button, function () {
		return api("api/logs").then(function (data) {
			if (!isNewestRegionRead("controlLog", seq)) return;
			withdrawRegionLoading($("controlLogView"));
			const lines = itemsOf(data, "lines");
			setText($("controlLogView"), lines.join("\n"));
			// The error line holds until the operator dismisses it, so opening the view again clears it only once this read has come back.
			setError("controlLogError", "");
		}).catch(function (err) {
			if (!isNewestRegionRead("controlLog", seq)) return;
			withdrawRegionLoading($("controlLogView"));
			setError("controlLogError", err.message);
		});
	});
}

// A burst of events names one region over and over, so an event-driven read runs one at a time: a request that arrives while a read is in flight asks for one more read when that one settles instead of issuing a read per event. Each loader these wrap reports its own failure in its region's error line and resolves either way.
function coalesce(load) {
	let running = false;
	let repeat = false;
	function run() {
		running = true;
		repeat = false;
		return load().then(function () {
			running = false;
			return repeat ? run() : undefined;
		}, function (err) {
			running = false;
			throw err;
		});
	}
	return function () {
		if (running) {
			repeat = true;
			return Promise.resolve();
		}
		return run();
	};
}

// An event repaints only the view the operator is looking at: a read behind a hidden view would draw nothing, and the view reads everything it shows again when it is selected.
const readQueueForEvents = coalesce(loadQueue);
const readJobsForEvents = coalesce(loadJobs);
const readOutputsForEvents = coalesce(loadOutputs);
const readInstanceForEvents = coalesce(loadInstance);

// An event payload arrives as text, so it goes through the same JSON boundary a response body does; a payload the page cannot read names the event that carried it instead of failing inside a second parse.
function eventData(event) {
	const parsed = parseJsonText(event.data);
	if (!parsed.ok) throw new Error("the " + event.type + " event carried no readable JSON payload");
	return parsed.value;
}

function connectEvents() {
	if (state.eventSource) state.eventSource.close();
	const source = new EventSource(apiUrl("api/events"));
	state.eventSource = source;
	source.onopen = function () { setConnection(true); };
	source.onerror = function () { setConnection(false); };
	source.addEventListener("queue.updated", function (event) {
		const data = eventData(event);
		state.queue = Array.isArray(data.jobs) ? data.jobs : state.queue;
		// The event carries the shared queue depth beside the rows, so the head follows every queue change on the stream.
		if (typeof data.depth === "number") {
			state.queueDepth = data.depth;
			renderQueueDepth();
		}
		if (state.tab === "queue") renderQueue();
	});
	source.addEventListener("job.updated", function () {
		if (state.tab === "queue") readQueueForEvents();
		if (state.tab === "logs") readJobsForEvents();
	});
	source.addEventListener("output.updated", function () {
		if (state.tab === "outputs") readOutputsForEvents();
	});
	source.addEventListener("instance.status", function (event) {
		const data = eventData(event);
		// The icon follows the instance on whatever view the operator is looking at, while the Overview's own fields re-read only when they are on screen.
		setFavicon(liveInstanceStatus(data.status));
		if (state.tab === "dashboard") readInstanceForEvents();
	});
	source.addEventListener("instance.deadline", function (event) {
		const data = eventData(event);
		if (state.instance === null) return;
		// Activity on the shared instance resets the idle window the countdown measures, so the panel takes the window the event carries and counts it from the moment the event arrived rather than counting down to one the activity already replaced.
		if (typeof data.deadline === "string") state.instance.idleDeadline = data.deadline;
		setInstanceDeadline(data.remainingMs);
		renderInstance(state.instance);
	});
	source.addEventListener("watchdog.reminder", function (event) {
		const data = eventData(event);
		notice("Instance will be torn down in about " + countText(data.minutesRemaining, "minute", "minutes") + ".");
	});
	source.addEventListener("admission", function (event) {
		const data = eventData(event);
		if (data.ok === false && data.detail) notice("Admission waiting: " + data.reason + " (" + data.detail + ")");
	});
}

function launchInstance() {
	const errors = errorSnapshot(["instanceError"]);
	const epoch = sessionEpoch();
	return withBusyControl($("launchBtn"), function () {
		return api("api/instance/launch", { method: "POST", json: {} }).then(loadInstance);
	}).then(function () {
		clearUnchangedErrors(errors);
	}).catch(function (err) {
		if (!isCurrentSession(epoch)) return;
		setError("instanceError", err.message);
	});
}

function countField(snapshot, name) {
	return snapshot && typeof snapshot[name] === "number" ? snapshot[name] : 0;
}

// The shared instance serves every user, while the queue the page holds carries only this user's jobs, so the counts come from the instance-wide work the status snapshot reports rather than from the queue some view happened to load; an interrupted job is work the dispatcher still owes, so it is named as its own state instead of being reported as queued.
function sharedWorkSummary(snapshot) {
	const queued = countField(snapshot, "queueDepth");
	const running = countField(snapshot, "runningJobs");
	const interrupted = countField(snapshot, "interruptedJobs");
	const parts = [];
	if (running > 0) parts.push(countText(running, "job is running", "jobs are running"));
	if (queued > 0) parts.push(countText(queued, "job is queued", "jobs are queued"));
	if (interrupted > 0) parts.push(countText(interrupted, "job is interrupted", "jobs are interrupted"));
	if (parts.length === 0) return "No jobs are queued, running, or interrupted on the shared instance.";
	const listed = parts.length === 1 ? parts[0] : parts.slice(0, -1).join(", ") + " and " + parts[parts.length - 1];
	return "Currently " + listed + " on the shared instance.";
}

// The counts are read as the dialog opens, and a read that fails says so instead of reporting an idle instance, so the operator never decides on work the page could not see; the host-status probe is left out so a slow or hung instance cannot hold the prompt for its SSH timeout.
function confirmInstanceAction(question) {
	return api("api/status?host=skip").then(function (snapshot) {
		return confirm(question + " " + sharedWorkSummary(snapshot));
	}, function (err) {
		return confirm(question + " The shared instance's queued, running, and interrupted jobs could not be read: " + err.message);
	});
}

function restartInstance() {
	const errors = errorSnapshot(["instanceError"]);
	const epoch = sessionEpoch();
	return withBusyControl($("restartBtn"), function () {
		return confirmInstanceAction("Restart the shared instance for every user? It is unavailable to everyone until it boots again, which can take minutes.").then(function (confirmed) {
			if (!confirmed) return;
			return api("api/instance/restart", { method: "POST" }).then(loadInstance);
		});
	}).then(function () {
		clearUnchangedErrors(errors);
	}).catch(function (err) {
		if (!isCurrentSession(epoch)) return;
		setError("instanceError", err.message);
	});
}

function terminateInstance() {
	const errors = errorSnapshot(["instanceError"]);
	const epoch = sessionEpoch();
	return withBusyControl($("terminateBtn"), function () {
		return confirmInstanceAction("Terminate the shared instance for every user? The instance stops being available to everyone.").then(function (confirmed) {
			if (!confirmed) return;
			return api("api/instance/terminate", { method: "POST", json: {} }).then(function () {
				if (!isCurrentSession(epoch)) return;
				notice("Termination requested.");
				return loadInstance();
			});
		});
	}).then(function () {
		clearUnchangedErrors(errors);
	}).catch(function (err) {
		if (!isCurrentSession(epoch)) return;
		setError("instanceError", err.message);
	});
}

function logout() {
	return api("api/auth/logout", { method: "POST" }).then(showLogin).catch(function (err) {
		// A refused logout leaves the session live on the server, so the page stays signed in and names the refusal in the notice rail; a 401 has already put the sign-in form up, which carries that reason on its own error line.
		if (!$("loginView").hidden) return;
		setError("logoutError", err.message);
	});
}

function onLogin(event) {
	event.preventDefault();
	const button = $("loginForm").querySelector("button[type=submit]");
	button.disabled = true;
	api("api/auth/login", {
		method: "POST",
		suppressUnauthorizedHandling: true,
		json: { username: $("username").value, password: $("password").value }
	}).then(function (data) {
		state.user = data.user;
		return showApp();
	}).catch(function (err) {
		setError("loginError", err.message);
	}).then(function () {
		button.disabled = false;
	});
}

function clearChangeForm() {
	$("currentPassword").value = "";
	$("newPassword").value = "";
	$("confirmPassword").value = "";
	setError("changeError", "");
}

function onChangePassword(event) {
	event.preventDefault();
	const newPassword = $("newPassword").value;
	if (newPassword !== $("confirmPassword").value) {
		setError("changeError", "New passwords do not match.");
		return;
	}
	if (newPassword.length < MIN_PASSWORD_LENGTH) {
		setError("changeError", "New password must be at least " + MIN_PASSWORD_LENGTH + " characters.");
		return;
	}
	const epoch = sessionEpoch();
	api("api/auth/change-password", {
		method: "POST",
		json: { currentPassword: $("currentPassword").value, newPassword: newPassword }
	}).then(function (data) {
		if (!isCurrentSession(epoch)) return;
		if (data && data.user) state.user = data.user;
		else if (state.user) state.user.mustChangePassword = false;
		clearChangeForm();
		return showApp();
	}).catch(function (err) {
		if (!isCurrentSession(epoch)) return;
		setError("changeError", err.message);
	});
}

function cancelPasswordChange() {
	clearChangeForm();
	return showApp();
}

// The select waits disabled with only the placeholder until the session's first key listing answers, because a pick before then has no list to save against; every later read leaves the options already on screen.
function setSshKeySelectPending() {
	const select = $("setExtraSshKeyName");
	reconcileOptions(select, [{ key: "", label: NO_EXTRA_SSH_KEY_LABEL }]);
	select.value = "";
	select.disabled = true;
}

// A refresh rewrites only the fields the operator has not touched since the last answer, so a save or a reload that lands while a field is being typed into leaves the typed text alone.
function setFieldValue(input, value) {
	const text = value === null || value === undefined ? "" : String(value);
	if (input.value !== text) {
		const rendered = state.renderedFields[input.id];
		if (rendered !== undefined && input.value !== rendered) return;
		input.value = text;
	}
	state.renderedFields[input.id] = text;
}

function renderSettings(settings) {
	state.runtime = settings;
	setFieldValue($("setPublicOrigin"), settings.web.publicOrigin);
	setFieldValue($("setLoraUrl"), settings.tela.loraUrl);
	setFieldValue($("setLoraStrength"), settings.tela.loraStrength);
	setFieldValue($("setSampler"), settings.tela.sampler);
	setFieldValue($("setSigmaKnots"), settings.tela.sigmaKnots);
	setFieldValue($("setSteps"), settings.tela.steps);
	setFieldValue($("setShift"), settings.tela.shift);
	setFieldValue($("setCfg"), settings.tela.cfg);
	// The saved key's label depends on the Massed key listing, so the options wait for loadSshKeys() to answer instead of painting the saved key as unregistered before it does.
	if (state.sshKeysLoaded) renderSshKeyOptions();
}

// The key listing answers again on every Admin reload, so the select's options are matched by name and rewritten in place: a list the operator has open stays open and the key they picked stays picked.
function renderSshKeyOptions() {
	const select = $("setExtraSshKeyName");
	const stored = state.runtime && state.runtime.massed ? state.runtime.massed.extraSshKeyName || "" : select.value;
	const options = [{ key: "", label: NO_EXTRA_SSH_KEY_LABEL }];
	state.sshKeys.forEach(function (key) {
		options.push({ key: key.name, label: key.name });
	});
	// A saved name the listing does not hold stays offered, so the select shows what is stored and saving does not silently drop it; the unregistered verdict rides only a listing the page read, since a failed read reported no names to judge it against.
	const registered = state.sshKeys.some(function (key) { return key.name === stored; });
	if (stored && !registered) options.push({ key: stored, label: state.sshKeysListingRead ? stored + " (not registered)" : stored });
	reconcileOptions(select, options);
	if (select.value !== stored) select.value = stored;
	select.disabled = false;
}

function loadSshKeys() {
	const seq = beginRegionRead("sshKeys");
	return api("api/settings/ssh-keys")
		.then(function (data) {
			if (!isNewestRegionRead("sshKeys", seq)) return;
			state.sshKeys = itemsOf(data, "sshKeys");
			state.sshKeysListingRead = data.sshKeysRead !== "failed";
			if (data.sshKeysRead === "failed") {
				setError("sshKeysError", "The Massed SSH key listing could not be read" + (data.sshKeysReadReason ? " (" + data.sshKeysReadReason + ")" : "") + "; only a key already saved is offered.");
			}
		})
		.catch(function (err) {
			if (!isNewestRegionRead("sshKeys", seq)) return;
			// A listing the page could not read names no key the account registers, so the select offers the saved name alone instead of judging it against names it never saw.
			state.sshKeys = [];
			state.sshKeysListingRead = false;
			setError("sshKeysError", err.message);
		})
		.then(function () {
			if (!isNewestRegionRead("sshKeys", seq)) return;
			state.sshKeysLoaded = true;
			renderSshKeyOptions();
		});
}

// The secrets read owns the Secrets card's error line, so its failure names itself there instead of riding the settings read's chain, where a newer settings read drops it, and the cells fall back to unread rather than keeping a verdict this read could not confirm.
function loadSecrets() {
	const seq = beginRegionRead("secrets");
	return api("api/settings/secrets").then(function (data) {
		if (!isNewestRegionRead("secrets", seq)) return;
		const status = data.secrets || {};
		// The stored SSH key is generated by the control plane and has no row in this table, so only the secrets the table renders are updated here.
		SECRET_NAMES.forEach(function (name) {
			const node = $("secretStatus-" + name);
			const isSet = status[name] === true;
			setText(node, isSet ? "set" : "not set");
			setClassName(node, isSet ? "ok" : "muted");
		});
	}).catch(function (err) {
		if (!isNewestRegionRead("secrets", seq)) return;
		SECRET_NAMES.forEach(setSecretStatusUnread);
		setError("secretsError", err.message);
	});
}

// The Users table lists identity and role alone: each user mints and revokes their own Tela link in the Tela link view, and the administrative routes over another account's link stay where the API offers them.
function loadUsers() {
	const seq = beginRegionRead("users");
	showTableLoading($("usersBody"), USER_COLUMNS);
	return api("api/users").then(function (data) {
		if (!isNewestRegionRead("users", seq)) return;
		state.users = itemsOf(data, "users");
		renderUsers();
	}).catch(function (err) {
		if (!isNewestRegionRead("users", seq)) return;
		withdrawRegionLoading($("usersBody"));
		setError("usersError", err.message);
	});
}

function userEntries() {
	if (state.users.length === 0) return [{ key: EMPTY_STATE_KEY, empty: true }];
	return state.users.map(function (user) {
		return { key: user.id, user: user };
	});
}

function renderUsers() {
	reconcileKeyed($("usersBody"), userEntries(), createUserRow, updateUserRow);
}

// The Users table is this session's loaded answer, so ending a session clears the rows instead of leaving the previous account's user list on the page.
function clearUsers() {
	state.users = [];
	clear($("usersBody"));
}

function createUserRow(entry) {
	if (entry.empty) return [emptyStateRow(USER_COLUMNS, "No users.")];
	const row = make("tr");
	row.appendChild(make("td"));
	row.appendChild(make("td"));
	return [row];
}

function updateUserRow(nodes, entry) {
	if (entry.empty) return;
	const cells = nodes[0].cells;
	setText(cells[0], entry.user.username);
	setText(cells[1], entry.user.isAdmin ? "administrator" : "user");
}

function onCreateUser(event) {
	event.preventDefault();
	const username = $("newUsername").value.trim();
	const password = $("newUserPassword").value;
	if (!username) {
		setError("createUserError", "Enter a username.");
		return Promise.resolve();
	}
	if (password.length < MIN_PASSWORD_LENGTH) {
		setError("createUserError", "Password must be at least " + MIN_PASSWORD_LENGTH + " characters.");
		return Promise.resolve();
	}
	const errors = errorSnapshot(["createUserError"]);
	const epoch = sessionEpoch();
	return withBusyControl($("createUserForm").querySelector("button[type=submit]"), function () {
		return api("api/users", {
			method: "POST",
			json: { username: username, password: password, isAdmin: $("newUserIsAdmin").checked }
		}).then(function () {
			if (!isCurrentSession(epoch)) return;
			clearCreateUserForm();
			notice("User created.");
			return loadUsers();
		}).catch(function (err) {
			if (!isCurrentSession(epoch)) return;
			setError("createUserError", err.message);
		});
	}).then(function () { clearUnchangedErrors(errors); });
}

function clearCreateUserForm() {
	$("newUsername").value = "";
	$("newUserPassword").value = "";
	$("newUserIsAdmin").checked = false;
}

function copyTelaLink(input, link) {
	if (!navigator.clipboard) {
		input.select();
		notice("Select the link and copy it manually.");
		return Promise.resolve();
	}
	const epoch = sessionEpoch();
	return navigator.clipboard.writeText(link)
		.then(function () {
			if (!isCurrentSession(epoch)) return;
			notice("Link copied.");
		})
		.catch(function () {
			if (!isCurrentSession(epoch)) return;
			input.select();
			notice("Select the link and copy it manually.");
		});
}

function loadOwnTelaLink() {
	const readSeq = state.ownTelaLinkMintSeq;
	const seq = beginRegionRead("ownTelaLink");
	showFieldsLoading($("telaLinkInfo"));
	return api("api/users/me/tela-secret").then(function (data) {
		if (!isNewestRegionRead("ownTelaLink", seq)) return;
		const createdAt = data && typeof data.telaSecretCreatedAt === "string" ? data.telaSecretCreatedAt : null;
		if (state.ownTelaLinkMintSeq === readSeq) {
			pruneOwnTelaLink(createdAt);
			state.ownTelaLinkCreatedAt = createdAt;
		}
		renderOwnTelaLink();
	}).catch(function (err) {
		if (!isNewestRegionRead("ownTelaLink", seq)) return;
		withdrawRegionLoading($("telaLinkInfo"));
		setError("telaLinkError", err.message);
	});
}

// A read's answer or a mint in this session is what this renders, so the link action appears here with the label that answer implies rather than before the page has read one.
function renderOwnTelaLink() {
	const createdAt = state.ownTelaLinkCreatedAt;
	const hasLink = Boolean(createdAt || state.ownTelaLink);
	const entries = [{ key: "status", label: "Status", value: hasLink ? "set" : "none", className: hasLink ? "ok" : "muted" }];
	if (createdAt) entries.push({ key: "minted", label: "Minted", value: createdAt });
	renderFields($("telaLinkInfo"), entries);
	setHidden($("rotateTelaLinkBtn"), false);
	setText($("rotateTelaLinkBtn"), hasLink ? "Rotate link" : "Mint link");
	setHidden($("revokeTelaLinkBtn"), !hasLink);
	setHidden($("telaLinkReveal"), state.ownTelaLink === null);
	const linkInput = $("telaLinkValue");
	const link = state.ownTelaLink === null ? "" : state.ownTelaLink;
	if (linkInput.value !== link) linkInput.value = link;
}

// The caller runs this before storing the read's own time.
// The mint records the creation time of the secret it minted, so a read reporting another time belongs to a rotation this page did not perform and a read reporting no link belongs to a revocation; either one drops the reveal.
function pruneOwnTelaLink(readCreatedAt) {
	if (state.ownTelaLink === null) return;
	if (state.ownTelaLinkCreatedAt !== readCreatedAt) state.ownTelaLink = null;
}

function rotateOwnTelaLink() {
	const errors = errorSnapshot(["telaLinkError"]);
	const epoch = sessionEpoch();
	return withBusyControl($("rotateTelaLinkBtn"), function () {
		return api("api/users/me/tela-secret", { method: "POST" }).then(function (data) {
			if (!isCurrentSession(epoch)) return;
			state.ownTelaLinkMintSeq += 1;
			state.ownTelaLink = data.link;
			state.ownTelaLinkCreatedAt = typeof data.telaSecretCreatedAt === "string" ? data.telaSecretCreatedAt : null;
			notice("Link minted; copy it now. It cannot be shown again once the session ends.");
			renderOwnTelaLink();
			return loadOwnTelaLink();
		});
	}).then(function () {
		clearUnchangedErrors(errors);
	}).catch(function (err) {
		if (!isCurrentSession(epoch)) return;
		setError("telaLinkError", err.message);
	});
}

function revokeOwnTelaLink() {
	const errors = errorSnapshot(["telaLinkError"]);
	const epoch = sessionEpoch();
	return withBusyControl($("revokeTelaLinkBtn"), function () {
		return api("api/users/me/tela-secret", { method: "DELETE" }).then(function () {
			if (!isCurrentSession(epoch)) return;
			// The sequence advances on a revoke as well as a mint, so a read issued before this revoke cannot repaint the link it just removed.
			state.ownTelaLinkMintSeq += 1;
			state.ownTelaLink = null;
			state.ownTelaLinkCreatedAt = null;
			notice("Link revoked.");
			renderOwnTelaLink();
			return loadOwnTelaLink();
		});
	}).then(function () {
		clearUnchangedErrors(errors);
	}).catch(function (err) {
		if (!isCurrentSession(epoch)) return;
		setError("telaLinkError", err.message);
	});
}

// Ending a session leaves this region holding no answer rather than a verdict, so the next session's first read paints its loading line in the slot the answer will fill instead of reading "none" until that read returns.
function clearOwnTelaLink() {
	state.ownTelaLinkMintSeq += 1;
	state.ownTelaLink = null;
	state.ownTelaLinkCreatedAt = null;
	clear($("telaLinkInfo"));
	setHidden($("rotateTelaLinkBtn"), true);
	setHidden($("revokeTelaLinkBtn"), true);
	setHidden($("telaLinkReveal"), true);
	const linkInput = $("telaLinkValue");
	if (linkInput.value !== "") linkInput.value = "";
}

function reloadOwnTelaLink() {
	const errors = errorSnapshot(["telaLinkError"]);
	return withBusyControl($("refreshTelaLink"), function () {
		return loadOwnTelaLink();
	}).then(function () { clearUnchangedErrors(errors); });
}

// Opening the Admin view reads it alone and starts no prerequisite re-check, and the key select keeps the options it already has: these reads are a data refresh, which never blanks the control the operator is using.
function loadSettings() {
	const seq = beginRegionRead("settings");
	return api("api/settings")
		.then(function (data) {
			if (!isNewestRegionRead("settings", seq)) return;
			renderSettings(data.runtime);
			return Promise.all([loadSshKeys(), loadSecrets(), loadUsers()]);
		})
		.catch(function (err) {
			if (!isNewestRegionRead("settings", seq)) return;
			setError("settingsError", err.message);
		});
}

// Reload re-checks the prerequisites as well as re-reading the Admin view, because the reason a registration failed is what an operator comes back to the Admin view to retry; the re-check runs beside the view read so the form repaints without waiting on the vendor, and its outcome lands in the result line or the view's error slot.
function reloadSettings() {
	const errors = errorSnapshot(["settingsError", "secretsError", "sshKeysError", "usersError"]);
	return withBusyControl($("refreshSettings"), function () {
		return Promise.all([recheckPrerequisitesInSettings(), loadSettings()]);
	}).then(function () {
		clearUnchangedErrors(errors);
	});
}

function telaPayloadFromForm() {
	return {
		loraUrl: $("setLoraUrl").value.trim() || null,
		loraStrength: $("setLoraStrength").value.trim(),
		sampler: $("setSampler").value.trim() || null,
		sigmaKnots: $("setSigmaKnots").value.trim() || null,
		steps: $("setSteps").value.trim() || null,
		shift: $("setShift").value.trim() || null,
		cfg: $("setCfg").value.trim() || null
	};
}

// A save sent before the SSH key listing answers holds only the placeholder option, so it leaves the key name out of the document and the stored name untouched.
function settingsPayload(publicOrigin, extraSshKeyName, tela) {
	const payload = { web: { publicOrigin: publicOrigin }, tela: tela };
	if (state.sshKeysLoaded) payload.massed = { extraSshKeyName: extraSshKeyName };
	return payload;
}

// A key-select save repaints the runtime state and the select alone, because the runtime inputs hold text the operator may still be typing and has not saved.
function applySavedKey(runtime) {
	state.runtime = runtime;
	if (state.sshKeysLoaded) renderSshKeyOptions();
}

// Both saves report a failure on the one settings error line and hand the saved runtime to the caller, which repaints the parts of the form its own input owns.
function saveSettings(control, payload, applySavedRuntime) {
	const errors = errorSnapshot(["settingsError"]);
	const epoch = sessionEpoch();
	return withBusyControl(control, function () {
		return api("api/settings", { method: "PUT", json: payload })
			.then(function (data) {
				if (!isCurrentSession(epoch)) return;
				notice("Settings saved.");
				if (data && data.runtime) applySavedRuntime(data.runtime);
			})
			.catch(function (err) {
				if (!isCurrentSession(epoch)) return;
				setError("settingsError", err.message);
				// The save was refused, so the select goes back to the stored name instead of showing a key it is not set to; a key listing that has not answered yet leaves the select pending.
				if (state.runtime && state.sshKeysLoaded) renderSshKeyOptions();
			});
	}).then(function () { clearUnchangedErrors(errors); });
}

function onSubmitSettings(event) {
	event.preventDefault();
	// A failed settings load leaves the form empty, so it refuses to save; a key listing that has not answered yet is covered by settingsPayload, which leaves the key name out of the document.
	if (state.runtime === null) return Promise.resolve();
	return saveSettings($("settingsForm").querySelector("button[type=submit]"), settingsPayload($("setPublicOrigin").value.trim(), $("setExtraSshKeyName").value || null, telaPayloadFromForm()), renderSettings);
}

function onExtraSshKeyChange() {
	if (state.runtime === null) return Promise.resolve();
	return saveSettings($("setExtraSshKeyName"), settingsPayload(state.runtime.web.publicOrigin, $("setExtraSshKeyName").value || null, state.runtime.tela), applySavedKey);
}

// The verdict beside the Re-check button says only that some checks failed, so every failing check gets a row of its own below it, labelled with the name the check carries: an operator who pressed Re-check in Admin reads which checks failed and why without leaving the view, and two unrelated failures are two rows rather than one run-on line.
// The rows are keyed by check name, so a re-check rewrites only the rows whose text changed.
function renderRecheckResult(prerequisites) {
	const report = prerequisites || {};
	$("recheckResult").textContent = report.ok ? "all ok" : "some checks failed";
	const failures = (report.items || [])
		.filter(function (item) { return Boolean(item) && item.ok === false; })
		.map(function (item) { return { key: item.name, name: item.name, detail: item.detail || "" }; });
	reconcileKeyed($("recheckFailures"), failures, function () {
		const row = make("li", "check-failure");
		row.appendChild(make("span", "check-failure-name"));
		row.appendChild(make("span", "check-failure-detail"));
		return [row];
	}, function (nodes, entry) {
		setText(nodes[0].children[0], entry.name);
		setText(nodes[0].children[1], entry.detail);
	});
}

// A prerequisite re-check is an admin-only vendor round trip, so the Re-check button, the Admin Reload and the Overview Refresh share this one guarded entry point and a non-admin's call posts nothing; for an admin the result line and the failing checks listed below it report the outcome, and a refusal comes back to the caller, which writes it into the error line of the view that started the check.
function recheckPrerequisites() {
	if (!(state.user && state.user.isAdmin)) return Promise.resolve(null);
	const epoch = sessionEpoch();
	$("recheckResult").textContent = "checking\u2026";
	return probePrerequisites(epoch)
		.then(function (prerequisites) {
			if (!isCurrentSession(epoch)) return null;
			renderRecheckResult(prerequisites);
			return null;
		})
		.catch(function (err) {
			if (!isCurrentSession(epoch)) return null;
			$("recheckResult").textContent = "";
			clear($("recheckFailures"));
			return err.message;
		});
}

// The Re-check and Reload buttons sit on the Admin view, so the refusal of the check they start lands on the Admin view's own error line beside them.
function recheckPrerequisitesInSettings() {
	return recheckPrerequisites().then(function (failure) {
		if (failure !== null) setError("settingsError", failure);
	});
}

// A save answers 400 with the checks its test failed, one row each, so a token that lacks a permission reads as that check rather than as one run-on line; the rows sit under the Secrets card and are keyed by the identity the server gives each failure — the check's group label and the repository it failed on — so two rows of one check stand apart and a retry rewrites only the rows whose text changed.
function renderSecretFailures(failures) {
	const rows = (Array.isArray(failures) ? failures : [])
		.filter(function (entry) { return Boolean(entry); })
		.map(function (entry) { return { key: entry.key, name: entry.check, detail: entry.detail || "" }; });
	reconcileKeyed($("secretFailures"), rows, function () {
		const row = make("li", "check-failure");
		row.appendChild(make("span", "check-failure-name"));
		row.appendChild(make("span", "check-failure-detail"));
		return [row];
	}, function (nodes, entry) {
		setText(nodes[0].children[0], entry.name);
		setText(nodes[0].children[1], entry.detail);
	});
}

// Every reading the page holds was derived from the credential that just changed, so the prerequisites, the instance, availability and cost, the account's SSH keys, and the Secrets rows are all re-read before they are shown again, and the Admin view's prerequisite verdict is repainted from the report that re-probe produced; each region keeps what it already shows while the read is in flight, so nothing on the page bounces.
function refreshAfterSecretChange() {
	return Promise.all([
		loadSecrets(),
		loadSshKeys(),
		loadInstance(),
		loadStatus("secretsError").then(function (prerequisites) {
			if (prerequisites) renderRecheckResult(prerequisites);
		})
	]);
}

function saveSecret(button, name) {
	const input = $("secretValue-" + name);
	const value = input.value;
	if (!value) {
		setError("secretsError", "Enter a value for " + name + ".");
		return Promise.resolve();
	}
	const errors = errorSnapshot(["secretsError"]);
	const epoch = sessionEpoch();
	return withBusyControl(button, function () {
		return api("api/settings/secrets/" + encodeURIComponent(name), { method: "PUT", json: { value: value } })
			.then(function () {
				if (!isCurrentSession(epoch)) return;
				input.value = "";
				renderSecretFailures([]);
				notice(name + " saved.");
				return refreshAfterSecretChange();
			})
			.catch(function (err) {
				if (!isCurrentSession(epoch)) return;
				// The credential stays in the field so the operator can correct it, and a refusal the test gave carries the checks it failed, which the credential line's own dismissal takes with it.
				setError("secretsError", err.message, function () { renderSecretFailures([]); });
				renderSecretFailures(err.failures);
			});
	}).then(function () { clearUnchangedErrors(errors); });
}

function deleteSecret(button, name) {
	const errors = errorSnapshot(["secretsError"]);
	const epoch = sessionEpoch();
	return withBusyControl(button, function () {
		return api("api/settings/secrets/" + encodeURIComponent(name), { method: "DELETE" })
			.then(function () {
				if (!isCurrentSession(epoch)) return;
				renderSecretFailures([]);
				notice(name + " deleted.");
				return refreshAfterSecretChange();
			})
			.catch(function (err) {
				if (!isCurrentSession(epoch)) return;
				setError("secretsError", err.message);
			});
	}).then(function () { clearUnchangedErrors(errors); });
}

function checkSession() {
	return fetch(apiUrl("api/auth/session"), { credentials: "same-origin" }).then(function (res) {
		return readJson(res).then(function (data) {
			if (res.ok && data && data.user) {
				state.user = data.user;
				return showApp();
			}
			showLogin();
		});
	}).catch(function (err) {
		console.error("session check failed", err);
		showLogin();
	});
}

function wire() {
	$("loginForm").addEventListener("submit", onLogin);
	$("changeForm").addEventListener("submit", onChangePassword);
	$("settingsForm").addEventListener("submit", onSubmitSettings);
	$("setExtraSshKeyName").addEventListener("change", onExtraSshKeyChange);
	$("createUserForm").addEventListener("submit", onCreateUser);
	$("userMenuBtn").addEventListener("click", function () {
		setUserMenuOpen($("userMenu").hidden);
	});
	$("changePasswordBtn").addEventListener("click", function () {
		setUserMenuOpen(false);
		showChange(false);
	});
	$("changeCancel").addEventListener("click", cancelPasswordChange);
	$("refreshSettings").addEventListener("click", reloadSettings);
	$("recheckPrereqs").addEventListener("click", recheckPrerequisitesInSettings);
	document.querySelectorAll("[data-secret-save]").forEach(function (button) {
		button.addEventListener("click", function () {
			saveSecret(button, button.dataset.secretSave);
		});
	});
	document.querySelectorAll("[data-secret-delete]").forEach(function (button) {
		button.addEventListener("click", function () {
			deleteSecret(button, button.dataset.secretDelete);
		});
	});
	$("logoutBtn").addEventListener("click", function () {
		setUserMenuOpen(false);
		logout();
	});
	$("nav").addEventListener("click", function (event) {
		const item = event.target.closest(".nav-item");
		if (item) selectTab(item.dataset.tab);
	});
	$("adminSections").addEventListener("click", function (event) {
		const section = event.target.closest(".section-tab");
		if (section) selectAdminSection(section.dataset.section);
	});
	$("refreshDashboard").addEventListener("click", refreshDashboard);
	$("refreshStatus").addEventListener("click", refreshStatusSnapshot);
	$("launchBtn").addEventListener("click", launchInstance);
	$("restartBtn").addEventListener("click", restartInstance);
	$("terminateBtn").addEventListener("click", terminateInstance);
	$("applyFilters").addEventListener("click", applyOutputFilters);
	$("loadLog").addEventListener("click", loadJobLog);
	$("loadControlLog").addEventListener("click", function () {
		loadControlLog($("loadControlLog"));
	});
	$("queueBody").addEventListener("click", onQueueAction);
	$("outputsBody").addEventListener("click", onOutputAction);
	$("refreshTelaLink").addEventListener("click", reloadOwnTelaLink);
	$("rotateTelaLinkBtn").addEventListener("click", rotateOwnTelaLink);
	$("revokeTelaLinkBtn").addEventListener("click", revokeOwnTelaLink);
	$("copyTelaLinkBtn").addEventListener("click", function () {
		if (state.ownTelaLink !== null) copyTelaLink($("telaLinkValue"), state.ownTelaLink);
	});
	$("previewClose").addEventListener("click", closePreview);
	$("previewModal").addEventListener("click", function (event) {
		if (event.target === $("previewModal")) closePreview();
	});
	document.addEventListener("click", function (event) {
		if ($("userMenu").hidden) return;
		if ($("userMenu").contains(event.target)) return;
		if ($("userMenuBtn").contains(event.target)) return;
		setUserMenuOpen(false);
	});
	document.addEventListener("keydown", function (event) {
		if (event.key !== "Escape") return;
		if (!$("previewModal").hidden) closePreview();
		else if (!$("userMenu").hidden) setUserMenuOpen(false);
	});
}

function boot() {
	wire();
	selectTab("dashboard");
	selectAdminSection("runtime");
	setInterval(tickInstanceCountdown, 1000);
	checkSession();
}

boot();
