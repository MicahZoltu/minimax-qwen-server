const CSRF_HEADER = "x-control-csrf";

// The server refuses anything shorter on the change-password and create-user routes, so the forms say so before the round trip.
const MIN_PASSWORD_LENGTH = 8;

// An edge's HTML error page can run far past one error line, so a non-JSON excerpt is capped.
const MAX_REPLY_EXCERPT_CHARS = 200;

// The change-password route answers 401 for a wrong current password, which is an answer about the credential typed into the form rather than an expired session, so the page tells the two apart by the message the route gives.
const WRONG_CURRENT_PASSWORD_ERROR = "current password is incorrect";

// Every address this page requests resolves against the page's directory, which a proxy mount reaches only when the document URL ends with a slash (docs/deployment.md "Reverse proxy").
const pageBaseUrl = new URL("./", document.baseURI);

// This is the one place a server address becomes a URL: stripping the leading slashes keeps a path from rooting itself at the domain root, which is the form that breaks whenever the page is not mounted there, and stripping the leading backslashes too keeps a backslash-prefixed path from resolving as a protocol-relative URL on another origin.
function apiUrl(path) {
	return new URL(path.replace(/^[\\/]+/, ""), pageBaseUrl).href;
}

const state = {
	user: null,
	connected: false,
	eventSource: null,
	tab: "dashboard",
	queue: [],
	outputs: [],
	jobs: [],
	telaUsers: [],
	telaLinksByUser: {},
	telaLinkMintSeq: 0,
	ownTelaLink: null,
	ownTelaLinkCreatedAt: null,
	ownTelaLinkMintSeq: 0,
	sshKeys: [],
	sshKeysLoaded: false,
	runtime: null,
	instance: null,
	lastFocused: null,
	errorWrites: {}
};

function $(id) {
	return document.getElementById(id);
}

function make(tag, className, text) {
	const node = document.createElement(tag);
	if (className) node.className = className;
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

function cell(value, className) {
	return make("td", className, value === null || value === undefined ? "\u2014" : value);
}

function dismissButton(onDismiss) {
	const button = make("button", "ghost small", "Dismiss");
	button.type = "button";
	button.addEventListener("click", onDismiss);
	return button;
}

// Every error line keeps the message it was given until the user dismisses it, so setError counts the writes to it and an action that re-reads a panel compares that count against the one it saw when it started.
function setError(id, message) {
	const node = $(id);
	if (!node) return;
	state.errorWrites[id] = (state.errorWrites[id] || 0) + 1;
	clear(node);
	if (!message) {
		node.hidden = true;
		return;
	}
	node.appendChild(make("span", null, message));
	node.appendChild(dismissButton(function () {
		setError(id, "");
	}));
	node.hidden = false;
}

// Taking the write count of the lines an action owns before it starts is what lets the action clear them: a line whose count is unchanged once the action resolves holds the error the user was still reading, which a retry that came back without an error of its own replaces, while a fresh refusal has already written its own.
function watchErrorWrites(ids) {
	const before = ids.map(function (id) { return state.errorWrites[id] || 0; });
	return function clearUnwritten() {
		ids.forEach(function (id, index) {
			if ((state.errorWrites[id] || 0) === before[index]) setError(id, "");
		});
	};
}

function showNotice(node, message, className) {
	clear(node);
	node.className = className;
	node.appendChild(make("span", null, message));
	node.appendChild(dismissButton(function () {
		clear(node);
		node.hidden = true;
	}));
	node.hidden = false;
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
	node.hidden = true;
}

// Errors stay in their slots until dismissed, so ending a session clears them instead of showing the previous account's failures to whoever signs in next.
// The retained control plane log is the server's own output rather than this account's, and its card hides nothing more than the admin toggle, so the text leaves the page with the session that fetched it.
function clearErrors() {
	["loginError", "changeError", "logoutError", "dashboardError", "instanceError", "queueError", "outputsError", "statusError", "controlLogError", "settingsError", "sshKeysError", "telaLinksError", "telaLinkError", "createUserError"].forEach(function (id) {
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

function readJson(res) {
	return res.text().then(function (text) {
		if (!text) return null;
		try {
			return JSON.parse(text);
		} catch (err) {
			return { nonJsonText: text };
		}
	});
}

function api(path, options) {
	const opts = options || {};
	const method = (opts.method || "GET").toUpperCase();
	const headers = Object.assign({}, opts.headers || {});
	if (method !== "GET" && method !== "HEAD") headers[CSRF_HEADER] = "1";
	const init = { method: method, headers: headers, credentials: "same-origin" };
	if (opts.json !== undefined) {
		headers["Content-Type"] = "application/json";
		init.body = JSON.stringify(opts.json);
	}
	return fetch(apiUrl(path), init).then(function (res) {
		return readJson(res).then(function (data) {
			if (!res.ok) {
				const notJsonExcerpt = data && typeof data.nonJsonText === "string" ? replyExcerpt(data.nonJsonText) : "";
				const statusMessage = "HTTP " + res.status + (notJsonExcerpt ? ": " + notJsonExcerpt : "");
				const message = data && typeof data.error === "string" ? data.error : statusMessage;
				// The refusal a wrong current password carries is about the credential in the form and not about the session, so only the other 401s end the session.
				if (res.status === 401 && !opts.public && message !== WRONG_CURRENT_PASSWORD_ERROR) {
					handleUnauthorized();
					throw new Error("Session expired");
				}
				if (res.status === 403 && message === "password change required") showChange(true);
				throw new Error(message);
			}
			return data;
		});
	});
}

function itemsOf(data, key) {
	if (Array.isArray(data)) return data;
	if (data && Array.isArray(data.items)) return data.items;
	if (key && data && Array.isArray(data[key])) return data[key];
	return [];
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
	state.connected = connected;
	const node = $("connection");
	node.textContent = connected ? "connected" : "disconnected";
	node.className = "conn " + (connected ? "conn-on" : "conn-off");
}

function showLogin() {
	state.user = null;
	clearTelaLinks();
	clearOwnTelaLink();
	clearErrors();
	setUserMenuOpen(false);
	// The views belong to the account that just left, so the next sign-in starts on the Overview; refreshAll() reads everything the Overview needs, while the views behind the other nav items reload when they are selected.
	selectTab("dashboard");
	$("loginView").hidden = false;
	$("changeView").hidden = true;
	$("appView").hidden = true;
	if (state.eventSource) {
		state.eventSource.close();
		state.eventSource = null;
	}
	setConnection(false);
}

function showChange(forced) {
	$("loginView").hidden = true;
	$("changeView").hidden = false;
	$("appView").hidden = true;
	// A forced change is the only way forward, so it offers no way back to the app; a voluntary one is entered from the app and returns there.
	$("changeSubtitle").textContent = forced
		? "You must set a new password before continuing."
		: "Choose a new password for this account.";
	$("changeCancel").hidden = forced;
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
	$("loginView").hidden = true;
	$("changeView").hidden = true;
	$("appView").hidden = false;
	$("whoami").textContent = state.user ? state.user.username + (state.user.isAdmin ? " (admin)" : "") : "";
	document.querySelectorAll(".admin-only").forEach(function (node) {
		node.hidden = !(state.user && state.user.isAdmin);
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
	if (name === "queue") loadQueue();
	if (name === "outputs") loadOutputs();
	if (name === "tela") loadOwnTelaLink();
	if (name === "settings") loadSettings();
	if (name === "logs") {
		loadStatus("statusError");
		loadControlLog();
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
	$("userMenu").hidden = !open;
	$("userMenuBtn").setAttribute("aria-expanded", open ? "true" : "false");
}

// The app opens on the Overview, so the status read it starts on the way in reports its failure on the Overview's own error line rather than on the Logs view's line, which the Overview never shows.
function refreshAll() {
	return Promise.all([loadInstance(), loadQueue(), loadOutputs(), loadJobs(), loadStatus("dashboardError")]);
}

// The instance read and the status snapshot that carries the prerequisites feed the one Overview view, so a refresh of it has to re-read both, and the status read reports its failure on the Overview's own error line rather than on the Logs view's line, which the Overview never shows.
function loadDashboard() {
	return Promise.all([loadInstance(), loadStatus("dashboardError")]);
}

// A prerequisite re-check retries the control-key registration before it probes, so the Re-check button, the Admin Reload and the Overview Refresh all run this one call.
function probePrerequisites() {
	return api("api/prerequisites", { method: "POST" }).then(function (data) {
		renderPrerequisites(data.prerequisites);
		return data.prerequisites;
	});
}

function setButtonBusy(button, busy) {
	button.disabled = busy;
	button.setAttribute("aria-busy", busy ? "true" : "false");
	button.classList.toggle("busy", busy);
}

// A button that drives an async panel action disables itself and shows a spinner until the action settles either way, so a rejected action cannot leave the button stuck busy.
function withBusyButton(button, action) {
	setButtonBusy(button, true);
	return action().then(function () {
		setButtonBusy(button, false);
	}, function (err) {
		setButtonBusy(button, false);
		throw err;
	});
}

// Either way the dashboard reloads, and the reload's status read shows the report the re-check stored; a refused re-check is written after the reload because the reload's status read settles that same error line.
function refreshDashboard() {
	const button = $("refreshDashboard");
	const clearUnwritten = watchErrorWrites(["dashboardError", "instanceError"]);
	return withBusyButton(button, function () {
		return recheckPrerequisites().then(function (failure) {
			return loadDashboard().then(function () {
				if (failure !== null) setError("dashboardError", failure);
			});
		});
	}).then(clearUnwritten).catch(function (err) {
		console.error("dashboard refresh failed", err);
		errorNotice("Failed to refresh dashboard: " + err.message);
	});
}

function loadInstance() {
	return api("api/instance").then(function (data) {
		state.instance = data;
		renderInstance(data);
	}).catch(function (err) {
		setError("instanceError", err.message);
	}).then(loadCost);
}

// Each read the cost block shows answers with either its payload or the reason it failed, so a read the page could not complete still names why instead of leaving its rows out of the panel.
function readCost(path) {
	return api(path).then(
		function (data) { return { ok: true, data: data }; },
		function (err) { return { ok: false, message: err.message }; }
	);
}

function loadCost() {
	return Promise.all([readCost("api/instance/availability"), readCost("api/instance/balance")]).then(function (results) {
		renderCost(results[0], results[1]);
	});
}

function renderInstance(view) {
	const dl = $("instanceInfo");
	clear(dl);
	const status = view.status || "absent";
	const dd = make("dd", status === "ready" ? "ok" : status === "error" ? "bad" : "warn", status);
	dl.appendChild(make("dt", null, "Status"));
	dl.appendChild(dd);
	if (view.derived) {
		dl.appendChild(make("dt", null, "Derived"));
		dl.appendChild(make("dd", null, view.derived));
	}
	if (view.uuid) {
		dl.appendChild(make("dt", null, "UUID"));
		dl.appendChild(make("dd", "mono", view.uuid));
	}
	if (view.ip) {
		dl.appendChild(make("dt", null, "IP"));
		dl.appendChild(make("dd", "mono", view.ip));
	}
	if (view.productName) {
		dl.appendChild(make("dt", null, "Product"));
		dl.appendChild(make("dd", null, view.productName));
	}
	dl.appendChild(make("dt", null, "Price"));
	dl.appendChild(make("dd", null, centsText(view.priceCentsPerHour) + " / hr"));
	if (view.launchedAt) {
		dl.appendChild(make("dt", null, "Launched"));
		dl.appendChild(make("dd", null, view.launchedAt));
	}
	if (view.launchWarning) {
		dl.appendChild(make("dt", null, "Warning"));
		dl.appendChild(make("dd", "warn", view.launchWarning));
	}
	if (view.lastError) {
		dl.appendChild(make("dt", null, "Last error"));
		dl.appendChild(make("dd", "bad", view.lastError));
	}
	applyInstanceActions();
}

// The server acts only on an instance it holds an id for and the vendor only on one it has not torn down, so the buttons follow a live instance: a failure record carrying a termination time names an instance that is already gone, so it offers a fresh launch instead of offering restart and terminate for an instance the vendor no longer has.
function instanceActionVisibility(view) {
	const status = view && view.status ? view.status : "absent";
	const hasInstance = Boolean(view && view.uuid);
	const terminated = Boolean(view && view.terminatedAt);
	const live = hasInstance && !terminated;
	// A launching record carries no vendor id until the vendor answers, so a restart has nothing to reboot and is refused, while a terminate is admitted and stops the launch at its next step: keeping it on offer is what lets the page end an accidental launch.
	const launching = status === "launching" && !terminated;
	const ending = status === "tearing-down" || status === "terminated";
	const launchable = status === "absent" || status === "terminated" || terminated || (status === "error" && !hasInstance);
	// Restart is a troubleshooting control available whenever a live instance exists, including while it boots, while Terminate stays available to end a boot that never finishes or a launch the vendor has not answered yet.
	return { launch: launchable, restart: live && !ending, terminate: (live || launching) && !ending };
}

function applyInstanceActions() {
	const allowed = instanceActionVisibility(state.instance);
	$("launchBtn").hidden = !allowed.launch;
	$("restartBtn").hidden = !allowed.restart;
	$("terminateBtn").hidden = !allowed.terminate;
}

function renderCost(availability, balance) {
	const dl = $("costInfo");
	clear(dl);
	if (!availability.ok) {
		// A capacity read the page could not complete keeps its row and names the failure the way the balance read beside it does.
		dl.appendChild(make("dt", null, "Capacity"));
		dl.appendChild(make("dd", "bad", availability.message));
	} else if (availability.data && availability.data.availability) {
		renderCapacity(dl, availability.data.availability);
	}
	dl.appendChild(make("dt", null, "Balance"));
	if (!balance.ok) {
		// Both amounts come from one answer, so a failed read names the same reason on both rows instead of showing an amount the page made up.
		dl.appendChild(make("dd", "bad", balance.message));
		dl.appendChild(make("dt", null, "Session spend"));
		dl.appendChild(make("dd", "muted", balance.message));
		return;
	}
	const cost = balance.data || {};
	if (cost.balance && cost.balance.status === "available") {
		dl.appendChild(make("dd", null, centsText(cost.balance.cents)));
	} else {
		// The balance read names why it cannot answer, so the page repeats that reason rather than a status word it invented, and a payload that carries no reason says the control plane reported none rather than naming one it never sent.
		const reason = cost.balance && cost.balance.reason ? cost.balance.reason : "the control plane reported no reason";
		dl.appendChild(make("dd", "muted", reason));
	}
	dl.appendChild(make("dt", null, "Session spend"));
	dl.appendChild(make("dd", null, centsText(cost.spendCents)));
}

// A failed vendor inventory read carries no product refusal, so the screen names the read and the reason the vendor gave instead of showing an unexplained "unavailable".
function renderCapacity(dl, a) {
	dl.appendChild(make("dt", null, "Capacity"));
	dl.appendChild(make("dd", a.launchable ? "ok" : "bad", a.launchable ? "available" : "unavailable"));
	const readFailure = a.inventoryRead === "failed" ? "vendor inventory read failed" + (a.inventoryReadReason ? ": " + a.inventoryReadReason : "") : "";
	const refusal = a.refusal || readFailure;
	if (refusal) {
		dl.appendChild(make("dt", null, "Refusal"));
		dl.appendChild(make("dd", "bad", refusal));
	}
	if (a.productName) {
		dl.appendChild(make("dt", null, "Product"));
		dl.appendChild(make("dd", null, a.productName));
	}
	if (a.regionsWithCapacityAvailable && a.regionsWithCapacityAvailable.length) {
		dl.appendChild(make("dt", null, "Regions"));
		dl.appendChild(make("dd", null, a.regionsWithCapacityAvailable.join(", ")));
	}
}

function loadQueue() {
	return api("api/queue").then(function (data) {
		state.queue = itemsOf(data, "jobs");
		renderQueue();
	}).catch(function (err) {
		setError("queueError", err.message);
	});
}

function renderQueue() {
	const body = $("queueBody");
	clear(body);
	$("queueDepth").textContent = state.queue.length + " job(s)";
	if (!state.queue.length) {
		const tr = make("tr");
		const td = make("td", "muted", "Queue is empty.");
		td.colSpan = 6;
		tr.appendChild(td);
		body.appendChild(tr);
		return;
	}
	state.queue.forEach(function (job, index) {
		const tr = make("tr");
		tr.appendChild(cell(index, "num"));
		tr.appendChild(make("td", "mono", job.model + "/" + job.kind + " " + shortId(job.id)));
		tr.appendChild(cell(job.owner));
		const tagTd = make("td");
		if (job.tag) tagTd.appendChild(make("span", "tag", job.tag));
		tr.appendChild(tagTd);
		tr.appendChild(make("td", "status status-" + job.status, job.status));
		const actions = make("td");
		if (job.status === "queued") {
			const up = make("button", "ghost small", "\u2191");
			up.type = "button";
			up.addEventListener("click", function () { moveJob(job.id, index - 1); });
			actions.appendChild(up);
			actions.appendChild(document.createTextNode(" "));
			const down = make("button", "ghost small", "\u2193");
			down.type = "button";
			down.addEventListener("click", function () { moveJob(job.id, index + 1); });
			actions.appendChild(down);
			actions.appendChild(document.createTextNode(" "));
			const bump = make("button", "ghost small", "Bump");
			bump.type = "button";
			bump.addEventListener("click", function () { bumpJob(job.id); });
			actions.appendChild(bump);
			actions.appendChild(document.createTextNode(" "));
			const cancel = make("button", "ghost small danger", "Cancel");
			cancel.type = "button";
			cancel.addEventListener("click", function () { cancelJob(job.id); });
			actions.appendChild(cancel);
		}
		tr.appendChild(actions);
		body.appendChild(tr);
	});
}

function moveJob(id, position) {
	if (position < 0) return Promise.resolve();
	setError("queueError", "");
	return api("api/queue/" + encodeURIComponent(id), { method: "PATCH", json: { position: position } })
		.then(loadQueue)
		.catch(function (err) { setError("queueError", err.message); });
}

function bumpJob(id) {
	setError("queueError", "");
	return api("api/queue/" + encodeURIComponent(id) + "/bump", { method: "POST" })
		.then(loadQueue)
		.catch(function (err) { setError("queueError", err.message); });
}

function cancelJob(id) {
	setError("queueError", "");
	return api("api/queue/" + encodeURIComponent(id), { method: "DELETE" })
		.then(loadQueue)
		.catch(function (err) { setError("queueError", err.message); });
}

function loadOutputs() {
	const params = new URLSearchParams();
	if ($("filterUser").value.trim()) params.set("owner", $("filterUser").value.trim());
	if ($("filterModel").value) params.set("model", $("filterModel").value);
	if ($("filterStatus").value) params.set("status", $("filterStatus").value);
	const query = params.toString();
	return api("api/outputs" + (query ? "?" + query : "")).then(function (data) {
		state.outputs = itemsOf(data, "outputs");
		renderOutputs();
	}).catch(function (err) {
		setError("outputsError", err.message);
	});
}

function applyOutputFilters() {
	setError("outputsError", "");
	return loadOutputs();
}

function renderOutputs() {
	const body = $("outputsBody");
	clear(body);
	if (!state.outputs.length) {
		const tr = make("tr");
		const td = make("td", "muted", "No outputs.");
		td.colSpan = 7;
		tr.appendChild(td);
		body.appendChild(tr);
		return;
	}
	state.outputs.forEach(function (output) {
		const tr = make("tr");
		tr.appendChild(cell(output.id));
		tr.appendChild(cell(output.owner));
		tr.appendChild(cell(output.model));
		tr.appendChild(make("td", "mono", output.filename));
		tr.appendChild(cell(humanBytes(output.sizeBytes), "num"));
		tr.appendChild(make("td", "status status-" + output.state, output.state));
		const preview = make("td");
		if (output.state === "available") {
			const view = make("button", "ghost small", "View");
			view.type = "button";
			view.addEventListener("click", function () { openPreview(output); });
			preview.appendChild(view);
			preview.appendChild(document.createTextNode(" "));
			const dl = make("a", null, "Download");
			dl.href = apiUrl("api/outputs/" + output.id + "/content");
			dl.setAttribute("download", "");
			preview.appendChild(dl);
		}
		tr.appendChild(preview);
		body.appendChild(tr);
	});
}

function openPreview(output) {
	state.lastFocused = document.activeElement;
	$("previewTitle").textContent = output.filename + " \u00b7 " + output.owner;
	const content = $("previewContent");
	clear(content);
	const url = apiUrl("api/outputs/" + output.id + "/content");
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
	$("previewModal").hidden = false;
}

function closePreview() {
	const content = $("previewContent");
	clear(content);
	$("previewModal").hidden = true;
	const previous = state.lastFocused;
	state.lastFocused = null;
	if (previous && typeof previous.focus === "function") previous.focus();
}

function loadJobs() {
	return api("api/jobs").then(function (data) {
		state.jobs = itemsOf(data, "jobs");
		const select = $("logJobSelect");
		const current = select.value;
		clear(select);
		select.appendChild(option("", "Select a job\u2026"));
		state.jobs.forEach(function (job) {
			select.appendChild(option(job.id, job.model + " \u00b7 " + shortId(job.id) + " \u00b7 " + job.status));
		});
		if (current) select.value = current;
	}).catch(function (err) {
		errorNotice("Failed to load jobs: " + err.message);
	});
}

// The status read feeds both the Logs view's snapshot and the Overview's prerequisites, so the caller names the error line that shows a failure of the read: the Logs view names its own line and the Overview names its own.
function loadStatus(errorSlot) {
	return api("api/status").then(function (data) {
		$("statusView").textContent = JSON.stringify(data, null, 2);
		renderPrerequisites(data.prerequisites);
	}).catch(function (err) {
		setError(errorSlot, err.message);
	});
}

function refreshStatusSnapshot() {
	const button = $("refreshStatus");
	setError("statusError", "");
	return withBusyButton(button, function () {
		return loadStatus("statusError");
	}).catch(function (err) {
		setError("statusError", err.message);
	});
}

function renderPrerequisites(report) {
	const dl = $("prereqInfo");
	clear(dl);
	if (!report) {
		dl.appendChild(make("dd", "muted", "not yet probed"));
		return;
	}
	(report.items || []).forEach(function (item) {
		dl.appendChild(make("dt", null, item.name));
		dl.appendChild(make("dd", item.ok ? "ok" : "bad", (item.ok ? "ok" : "fail") + (item.detail ? " \u00b7 " + item.detail : "")));
	});
}

function loadJobLog() {
	const id = $("logJobSelect").value;
	const view = $("jobLogView");
	if (!id) {
		view.textContent = "";
		return Promise.resolve();
	}
	return api("api/jobs/" + encodeURIComponent(id) + "/log").then(function (data) {
		const lines = itemsOf(data, "lines");
		view.textContent = lines.map(function (line) {
			return (line.ts || "") + " [" + line.stream + "] " + line.line;
		}).join("\n");
	}).catch(function (err) {
		view.textContent = err.message;
	});
}

function loadControlLog() {
	if (!(state.user && state.user.isAdmin)) return Promise.resolve();
	return api("api/logs").then(function (data) {
		const lines = itemsOf(data, "lines");
		$("controlLogView").textContent = lines.join("\n");
		// The error line holds until the user dismisses it, so opening the view again clears it only once this read has come back.
		setError("controlLogError", "");
	}).catch(function (err) {
		setError("controlLogError", err.message);
	});
}

function connectEvents() {
	if (state.eventSource) state.eventSource.close();
	const source = new EventSource(apiUrl("api/events"));
	state.eventSource = source;
	source.onopen = function () { setConnection(true); };
	source.onerror = function () { setConnection(false); };
	source.addEventListener("queue.updated", function (event) {
		const data = JSON.parse(event.data);
		state.queue = Array.isArray(data.jobs) ? data.jobs : state.queue;
		if (state.tab === "queue") renderQueue();
	});
	source.addEventListener("job.updated", function () {
		loadQueue();
		loadJobs();
	});
	source.addEventListener("job.progress", function (event) {
		const data = JSON.parse(event.data);
		const job = state.queue.find(function (item) { return item.id === data.jobId; });
		if (job && data.step) job.step = data.step;
	});
	source.addEventListener("output.updated", function () {
		loadOutputs();
	});
	source.addEventListener("instance.status", function () {
		loadInstance();
	});
	source.addEventListener("watchdog.reminder", function (event) {
		const data = JSON.parse(event.data);
		notice("Instance will be torn down in about " + data.minutesRemaining + " minute(s).");
	});
	source.addEventListener("admission", function (event) {
		const data = JSON.parse(event.data);
		if (data.ok === false && data.detail) notice("Admission waiting: " + data.reason + " (" + data.detail + ")");
	});
}

function launchInstance() {
	const button = $("launchBtn");
	setError("instanceError", "");
	return withBusyButton(button, function () {
		return api("api/instance/launch", { method: "POST", json: {} }).then(loadInstance);
	}).catch(function (err) { setError("instanceError", err.message); });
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
	if (running > 0) parts.push(running + (running === 1 ? " job is running" : " jobs are running"));
	if (queued > 0) parts.push(queued + (queued === 1 ? " job is queued" : " jobs are queued"));
	if (interrupted > 0) parts.push(interrupted + (interrupted === 1 ? " job is interrupted" : " jobs are interrupted"));
	if (parts.length === 0) return "No jobs are queued, running, or interrupted on the shared instance.";
	const listed = parts.length === 1 ? parts[0] : parts.slice(0, -1).join(", ") + " and " + parts[parts.length - 1];
	return "Currently " + listed + " on the shared instance.";
}

// The counts are read as the dialog opens, and a read that fails says so instead of reporting an idle instance, so the user never decides on work the page could not see; the host-status probe is left out so a slow or hung instance cannot hold the prompt for its SSH timeout.
function confirmInstanceAction(question) {
	return api("api/status?host=skip").then(function (snapshot) {
		return confirm(question + " " + sharedWorkSummary(snapshot));
	}, function (err) {
		return confirm(question + " The shared instance's queued, running, and interrupted jobs could not be read: " + err.message);
	});
}

function restartInstance() {
	const button = $("restartBtn");
	setError("instanceError", "");
	return withBusyButton(button, function () {
		return confirmInstanceAction("Restart the shared instance for every user? It is unavailable to everyone until it boots again, which can take minutes.").then(function (confirmed) {
			if (!confirmed) return;
			return api("api/instance/restart", { method: "POST" }).then(loadInstance);
		});
	}).catch(function (err) { setError("instanceError", err.message); });
}

function terminateInstance() {
	const button = $("terminateBtn");
	setError("instanceError", "");
	return withBusyButton(button, function () {
		return confirmInstanceAction("Terminate the shared instance for every user? The instance stops being available to everyone.").then(function (confirmed) {
			if (!confirmed) return;
			return api("api/instance/terminate", { method: "POST", json: {} }).then(function () {
				notice("Termination requested.");
				return loadInstance();
			});
		});
	}).catch(function (err) { setError("instanceError", err.message); });
}

function logout() {
	setError("logoutError", "");
	return api("api/auth/logout", { method: "POST" }).then(showLogin).catch(function (err) {
		// A refused logout leaves the session live on the server, so the page stays signed in and names the refusal in the notice rail; a 401 has already put the sign-in form up, which carries that reason on its own error line.
		if (!$("loginView").hidden) return;
		setError("logoutError", err.message);
	});
}

function onLogin(event) {
	event.preventDefault();
	const button = $("loginForm").querySelector("button[type=submit]");
	setError("loginError", "");
	button.disabled = true;
	api("api/auth/login", {
		method: "POST",
		public: true,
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
	setError("changeError", "");
	const next = $("newPassword").value;
	if (next !== $("confirmPassword").value) {
		setError("changeError", "New passwords do not match.");
		return;
	}
	if (next.length < MIN_PASSWORD_LENGTH) {
		setError("changeError", "New password must be at least " + MIN_PASSWORD_LENGTH + " characters.");
		return;
	}
	api("api/auth/change-password", {
		method: "POST",
		json: { currentPassword: $("currentPassword").value, newPassword: next }
	}).then(function (data) {
		if (data && data.user) state.user = data.user;
		else if (state.user) state.user.mustChangePassword = false;
		clearChangeForm();
		return showApp();
	}).catch(function (err) {
		setError("changeError", err.message);
	});
}

function cancelPasswordChange() {
	clearChangeForm();
	return showApp();
}

// The select holds the previous visit's key options until the Massed listing answers again, and a pick in that window has no key list to save against, so the wait shows as a disabled select holding only the placeholder.
function setSshKeySelectPending() {
	const select = $("setExtraSshKeyName");
	clear(select);
	select.appendChild(option("", "attach no extra key"));
	select.disabled = true;
}

function renderSettings(settings) {
	state.runtime = settings;
	$("setPublicOrigin").value = settings.web.publicOrigin;
	$("setLoraUrl").value = settings.tela.loraUrl || "";
	$("setLoraStrength").value = String(settings.tela.loraStrength);
	$("setSampler").value = settings.tela.sampler || "";
	$("setSigmaKnots").value = settings.tela.sigmaKnots || "";
	$("setSteps").value = settings.tela.steps ?? "";
	$("setShift").value = settings.tela.shift || "";
	$("setCfg").value = settings.tela.cfg ?? "";
	// The saved key's label depends on the Massed key listing, so the options wait for loadSshKeys() to answer instead of painting the saved key as unregistered before it does.
	if (state.sshKeysLoaded) renderSshKeyOptions();
}

function renderSshKeyOptions() {
	const select = $("setExtraSshKeyName");
	const current = state.runtime && state.runtime.massed ? state.runtime.massed.extraSshKeyName || "" : select.value;
	clear(select);
	select.appendChild(option("", "attach no extra key"));
	state.sshKeys.forEach(function (key) {
		select.appendChild(option(key.name, key.name));
	});
	// A saved name the account no longer registers stays offered, so the select shows what is stored and saving does not silently drop it.
	const registered = state.sshKeys.some(function (key) { return key.name === current; });
	if (current && !registered) select.appendChild(option(current, current + " (not registered)"));
	select.value = current;
	select.disabled = false;
}

function loadSshKeys() {
	return api("api/settings/ssh-keys")
		.then(function (data) {
			state.sshKeys = itemsOf(data, "sshKeys");
			if (data.sshKeysRead === "failed") {
				setError("sshKeysError", "The Massed SSH key listing could not be read" + (data.sshKeysReadReason ? " (" + data.sshKeysReadReason + ")" : "") + "; only a key already saved is offered.");
			}
		})
		.catch(function (err) {
			setError("sshKeysError", err.message);
		})
		.then(function () {
			state.sshKeysLoaded = true;
			renderSshKeyOptions();
		});
}

function loadSecrets() {
	return api("api/settings/secrets").then(function (data) {
		const status = data.secrets || {};
		// The stored SSH key is generated by the control plane and has no row in this table, so only the secrets the table renders are updated here.
		["massedToken", "hfToken"].forEach(function (name) {
			const node = $("secretStatus-" + name);
			const isSet = status[name] === true;
			node.textContent = isSet ? "set" : "not set";
			node.className = isSet ? "ok" : "muted";
		});
	});
}

// A listing answers with the state the server held when it handled the read, so the mint counter captured here tells the render which mints the answer can know about.
function loadTelaLinks() {
	const listingSeq = state.telaLinkMintSeq;
	return api("api/users").then(function (data) {
		state.telaUsers = itemsOf(data, "users");
		renderTelaLinks(listingSeq);
	}).catch(function (err) {
		setError("telaLinksError", err.message);
	});
}

function renderTelaLinks(listingSeq) {
	pruneTelaLinks(listingSeq);
	const body = $("telaLinksBody");
	clear(body);
	if (!state.telaUsers.length) {
		const tr = make("tr");
		const td = make("td", "muted", "No users.");
		td.colSpan = 5;
		tr.appendChild(td);
		body.appendChild(tr);
		return;
	}
	state.telaUsers.forEach(function (user) {
		const tr = make("tr");
		tr.appendChild(make("td", null, user.username));
		tr.appendChild(make("td", null, user.isAdmin ? "administrator" : "user"));
		tr.appendChild(make("td", user.disabled ? "muted" : null, user.disabled ? "disabled" : "active"));
		tr.appendChild(telaLinkCell(user));
		const actions = make("td");
		const hasLink = Boolean(user.telaSecretCreatedAt);
		const mintOrRotate = make("button", "small", hasLink ? "Rotate" : "Mint");
		mintOrRotate.type = "button";
		mintOrRotate.addEventListener("click", function () { rotateTelaSecret(user.id); });
		actions.appendChild(mintOrRotate);
		if (hasLink) {
			actions.appendChild(document.createTextNode(" "));
			const revoke = make("button", "ghost small danger", "Revoke");
			revoke.type = "button";
			revoke.addEventListener("click", function () { revokeTelaSecret(user.id); });
			actions.appendChild(revoke);
		}
		tr.appendChild(actions);
		body.appendChild(tr);
	});
}

// A minted link is that account's Tela bearer secret, so it is dropped from the map and from the rows when the session ends: a row left in the DOM keeps its value for whoever signs in on this tab next.
function clearTelaLinks() {
	state.telaLinksByUser = {};
	clear($("telaLinksBody"));
}

// The plaintext link is a bearer secret, so a listing drops the entries the server no longer backs: a deleted user, a revoked or reset secret, and a rotation another session performed each leave a link this page must stop showing and holding. A listing requested before a mint finished cannot know about that mint's secret, so it leaves the entry alone and the listing the mint itself starts decides the entry's fate.
function pruneTelaLinks(listingSeq) {
	const usersById = {};
	state.telaUsers.forEach(function (user) {
		usersById[user.id] = user;
	});
	Object.keys(state.telaLinksByUser).forEach(function (id) {
		const entry = state.telaLinksByUser[id];
		if (entry.mintSeq > listingSeq) return;
		const user = usersById[id];
		// The mint response records the creation time of the secret it minted, so a listing reporting another time, or no link at all, is a rotation or revocation this page did not perform.
		if (user === undefined || entry.createdAt !== user.telaSecretCreatedAt) delete state.telaLinksByUser[id];
	});
}

// The plaintext link exists only in the response that minted it, so only a link minted in this page session is rendered; a link minted earlier shows that it exists, because the server keeps only its hash and cannot return it again.
function telaLinkCell(user) {
	const entry = state.telaLinksByUser[user.id];
	if (entry === undefined) {
		const hasLink = Boolean(user.telaSecretCreatedAt);
		return make("td", hasLink ? "ok" : "muted", hasLink ? "set" : "none");
	}
	const link = entry.link;
	const td = make("td");
	const input = make("input", "mono");
	input.type = "text";
	input.readOnly = true;
	input.value = link;
	input.setAttribute("aria-label", "Tela link for " + user.username);
	td.appendChild(input);
	td.appendChild(document.createTextNode(" "));
	const copy = make("button", "small", "Copy");
	copy.type = "button";
	copy.setAttribute("aria-label", "Copy Tela link for " + user.username);
	copy.addEventListener("click", function () { copyTelaLink(input, link); });
	td.appendChild(copy);
	return td;
}

function onCreateUser(event) {
	event.preventDefault();
	setError("createUserError", "");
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
	return api("api/users", {
		method: "POST",
		json: { username: username, password: password, isAdmin: $("newUserIsAdmin").checked }
	}).then(function () {
		clearCreateUserForm();
		notice("User created.");
		return loadTelaLinks();
	}).catch(function (err) {
		setError("createUserError", err.message);
	});
}

function clearCreateUserForm() {
	$("newUsername").value = "";
	$("newUserPassword").value = "";
	$("newUserIsAdmin").checked = false;
}

function rotateTelaSecret(id) {
	setError("telaLinksError", "");
	return api("api/users/" + encodeURIComponent(id) + "/tela-secret", { method: "POST" })
		.then(function (data) {
			state.telaLinkMintSeq += 1;
			state.telaLinksByUser[id] = {
				link: data.link,
				createdAt: typeof data.telaSecretCreatedAt === "string" ? data.telaSecretCreatedAt : null,
				mintSeq: state.telaLinkMintSeq
			};
			notice("Link minted; copy it now. It cannot be shown again once the session ends.");
			return loadTelaLinks();
		})
		.catch(function (err) {
			setError("telaLinksError", err.message);
		});
}

function revokeTelaSecret(id) {
	setError("telaLinksError", "");
	return api("api/users/" + encodeURIComponent(id) + "/tela-secret", { method: "DELETE" })
		.then(function () {
			delete state.telaLinksByUser[id];
			notice("Link revoked.");
			return loadTelaLinks();
		})
		.catch(function (err) {
			setError("telaLinksError", err.message);
		});
}

function copyTelaLink(input, link) {
	if (!navigator.clipboard) {
		input.select();
		notice("Select the link and copy it manually.");
		return Promise.resolve();
	}
	return navigator.clipboard.writeText(link)
		.then(function () { notice("Link copied."); })
		.catch(function () {
			input.select();
			notice("Select the link and copy it manually.");
		});
}

function loadOwnTelaLink() {
	const readSeq = state.ownTelaLinkMintSeq;
	return api("api/users/me/tela-secret").then(function (data) {
		const createdAt = data && typeof data.telaSecretCreatedAt === "string" ? data.telaSecretCreatedAt : null;
		if (state.ownTelaLinkMintSeq === readSeq) {
			pruneOwnTelaLink(createdAt);
			state.ownTelaLinkCreatedAt = createdAt;
		}
		renderOwnTelaLink();
	}).catch(function (err) {
		setError("telaLinkError", err.message);
	});
}

function renderOwnTelaLink() {
	const dl = $("telaLinkInfo");
	clear(dl);
	const createdAt = state.ownTelaLinkCreatedAt;
	const hasLink = Boolean(createdAt || state.ownTelaLink);
	dl.appendChild(make("dt", null, "Status"));
	dl.appendChild(make("dd", hasLink ? "ok" : "muted", hasLink ? "set" : "none"));
	if (createdAt) {
		dl.appendChild(make("dt", null, "Minted"));
		dl.appendChild(make("dd", null, createdAt));
	}
	$("rotateTelaLinkBtn").textContent = hasLink ? "Rotate link" : "Mint link";
	$("revokeTelaLinkBtn").hidden = !hasLink;
	$("telaLinkReveal").hidden = state.ownTelaLink === null;
	$("telaLinkValue").value = state.ownTelaLink === null ? "" : state.ownTelaLink;
}

// The caller runs this before storing the read's own time.
// The mint records the creation time of the secret it minted, so a read reporting another time belongs to a rotation this page did not perform and a read reporting no link belongs to a revocation; either one drops the reveal.
function pruneOwnTelaLink(readCreatedAt) {
	if (state.ownTelaLink === null) return;
	if (state.ownTelaLinkCreatedAt !== readCreatedAt) state.ownTelaLink = null;
}

function rotateOwnTelaLink() {
	const button = $("rotateTelaLinkBtn");
	setError("telaLinkError", "");
	const clearUnwritten = watchErrorWrites(["telaLinkError"]);
	return withBusyButton(button, function () {
		return api("api/users/me/tela-secret", { method: "POST" }).then(function (data) {
			state.ownTelaLinkMintSeq += 1;
			state.ownTelaLink = data.link;
			state.ownTelaLinkCreatedAt = typeof data.telaSecretCreatedAt === "string" ? data.telaSecretCreatedAt : null;
			notice("Link minted; copy it now. It cannot be shown again once the session ends.");
			renderOwnTelaLink();
			return loadOwnTelaLink();
		});
	}).then(clearUnwritten).catch(function (err) {
		setError("telaLinkError", err.message);
	});
}

function revokeOwnTelaLink() {
	const button = $("revokeTelaLinkBtn");
	setError("telaLinkError", "");
	const clearUnwritten = watchErrorWrites(["telaLinkError"]);
	return withBusyButton(button, function () {
		return api("api/users/me/tela-secret", { method: "DELETE" }).then(function () {
			// The sequence advances on a revoke as well as a mint, so a read issued before this revoke cannot repaint the link it just removed.
			state.ownTelaLinkMintSeq += 1;
			state.ownTelaLink = null;
			state.ownTelaLinkCreatedAt = null;
			notice("Link revoked.");
			renderOwnTelaLink();
			return loadOwnTelaLink();
		});
	}).then(clearUnwritten).catch(function (err) {
		setError("telaLinkError", err.message);
	});
}

function clearOwnTelaLink() {
	state.ownTelaLinkMintSeq += 1;
	state.ownTelaLink = null;
	state.ownTelaLinkCreatedAt = null;
	renderOwnTelaLink();
}

function reloadOwnTelaLink() {
	const button = $("refreshTelaLink");
	const clearUnwritten = watchErrorWrites(["telaLinkError"]);
	return withBusyButton(button, function () {
		return loadOwnTelaLink();
	}).then(clearUnwritten);
}

// Opening the Admin view reads it alone: the prerequisite re-check is an admin-only vendor round trip, so only the Re-check button, Reload and the Overview Refresh run it.
function loadSettings() {
	state.sshKeysLoaded = false;
	setSshKeySelectPending();
	return api("api/settings")
		.then(function (data) {
			renderSettings(data.runtime);
			return Promise.all([loadSshKeys(), loadSecrets(), loadTelaLinks()]);
		})
		.catch(function (err) {
			setError("settingsError", err.message);
		});
}

// Reload re-checks the prerequisites as well as re-reading the Admin view, because the reason a registration failed is what an operator comes back to the Admin view to retry; the re-check runs beside the view read so the form repaints without waiting on the vendor, and its outcome lands in the result line or the view's error slot.
function reloadSettings() {
	const button = $("refreshSettings");
	const clearUnwritten = watchErrorWrites(["settingsError", "sshKeysError", "telaLinksError"]);
	return withBusyButton(button, function () {
		return Promise.all([recheckPrerequisitesInSettings(), loadSettings()]);
	}).then(clearUnwritten).catch(function (err) {
		setError("settingsError", err.message);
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
function saveSettings(payload, applySavedRuntime) {
	setError("settingsError", "");
	return api("api/settings", { method: "PUT", json: payload })
		.then(function (data) {
			notice("Settings saved.");
			if (data && data.runtime) applySavedRuntime(data.runtime);
		})
		.catch(function (err) {
			setError("settingsError", err.message);
			// The save was refused, so the select goes back to the stored name instead of showing a key it is not set to; a key listing that has not answered yet leaves the select pending.
			if (state.runtime && state.sshKeysLoaded) renderSshKeyOptions();
		});
}

function onSubmitSettings(event) {
	event.preventDefault();
	// A failed settings load leaves the form empty, so it refuses to save; a key listing that has not answered yet is covered by settingsPayload, which leaves the key name out of the document.
	if (state.runtime === null) return Promise.resolve();
	return saveSettings(settingsPayload($("setPublicOrigin").value.trim(), $("setExtraSshKeyName").value || null, telaPayloadFromForm()), renderSettings);
}

function onExtraSshKeyChange() {
	if (state.runtime === null) return Promise.resolve();
	return saveSettings(settingsPayload(state.runtime.web.publicOrigin, $("setExtraSshKeyName").value || null, state.runtime.tela), applySavedKey);
}

// The verdict beside the Re-check button says only that some checks failed, so the failing rows' own detail goes beside it: an operator who pressed Re-check in Admin reads why the check failed without leaving the view.
function renderRecheckResult(prerequisites) {
	const report = prerequisites || {};
	const details = (report.items || [])
		.filter(function (item) { return Boolean(item) && item.ok === false; })
		.map(function (item) { return item.detail || item.name; });
	$("recheckResult").textContent = report.ok ? "all ok" : "some checks failed";
	$("recheckDetail").textContent = details.join(" \u00b7 ");
}

// A prerequisite re-check is an admin-only vendor round trip, so the Re-check button, the Admin Reload and the Overview Refresh share this one guarded entry point and a non-admin's call posts nothing; for an admin the result line and the detail beside it report the outcome, and a refusal comes back to the caller, which writes it into the error line of the view that started the check.
function recheckPrerequisites() {
	if (!(state.user && state.user.isAdmin)) return Promise.resolve(null);
	$("recheckResult").textContent = "checking\u2026";
	$("recheckDetail").textContent = "";
	return probePrerequisites()
		.then(function (prerequisites) {
			renderRecheckResult(prerequisites);
			return null;
		})
		.catch(function (err) {
			$("recheckResult").textContent = "";
			$("recheckDetail").textContent = "";
			return err.message;
		});
}

// The Re-check and Reload buttons sit on the Admin view, so the refusal of the check they start lands on the Admin view's own error line beside them.
function recheckPrerequisitesInSettings() {
	return recheckPrerequisites().then(function (failure) {
		if (failure !== null) setError("settingsError", failure);
	});
}

function saveSecret(name) {
	setError("settingsError", "");
	const input = $("secretValue-" + name);
	const value = input.value;
	if (!value) {
		setError("settingsError", "Enter a value for " + name + ".");
		return Promise.resolve();
	}
	return api("api/settings/secrets/" + name, { method: "PUT", json: { value: value } })
		.then(function () {
			input.value = "";
			notice(name + " saved.");
			return loadSecrets();
		})
		.catch(function (err) {
			setError("settingsError", err.message);
		});
}

function deleteSecret(name) {
	setError("settingsError", "");
	return api("api/settings/secrets/" + name, { method: "DELETE" })
		.then(function () {
			notice(name + " deleted.");
			return loadSecrets();
		})
		.catch(function (err) {
			setError("settingsError", err.message);
		});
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
			saveSecret(button.dataset.secretSave);
		});
	});
	document.querySelectorAll("[data-secret-delete]").forEach(function (button) {
		button.addEventListener("click", function () {
			deleteSecret(button.dataset.secretDelete);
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
	$("loadControlLog").addEventListener("click", loadControlLog);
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
	checkSession();
}

boot();
