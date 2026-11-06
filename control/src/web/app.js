const CSRF_HEADER = "x-control-csrf";

const state = {
	user: null,
	connected: false,
	eventSource: null,
	tab: "dashboard",
	queue: [],
	outputs: [],
	jobs: [],
	instance: null,
	noticeTimer: null,
	lastFocused: null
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

function setError(id, message) {
	const node = $(id);
	if (!node) return;
	if (message) {
		node.textContent = message;
		node.hidden = false;
	} else {
		node.textContent = "";
		node.hidden = true;
	}
}

function notice(message) {
	const node = $("notice");
	node.textContent = message;
	node.hidden = false;
	if (state.noticeTimer) clearTimeout(state.noticeTimer);
	state.noticeTimer = setTimeout(function () {
		node.hidden = true;
	}, 6000);
}

function readJson(res) {
	return res.text().then(function (text) {
		if (!text) return null;
		try {
			return JSON.parse(text);
		} catch (err) {
			return { error: text };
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
	return fetch(path, init).then(function (res) {
		if (res.status === 401 && !opts.public) {
			handleUnauthorized();
			throw new Error("Session expired");
		}
		return readJson(res).then(function (data) {
			if (!res.ok) {
				const message = data && typeof data.error === "string" ? data.error : "HTTP " + res.status;
				if (res.status === 403 && message === "password change required") showChange();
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
	if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KB";
	if (bytes < 1024 * 1024 * 1024) return (bytes / 1024 / 1024).toFixed(1) + " MB";
	return (bytes / 1024 / 1024 / 1024).toFixed(2) + " GB";
}

function centsText(cents) {
	if (cents === null || cents === undefined) return "unknown";
	return "$" + (cents / 100).toFixed(2);
}

function humanMs(ms) {
	if (ms === null || ms === undefined || Number.isNaN(ms) || ms < 0) return "\u2014";
	const seconds = Math.floor(ms / 1000);
	const minutes = Math.floor(seconds / 60);
	if (minutes > 0) return minutes + "m " + (seconds % 60) + "s";
	return seconds + "s";
}

function setConnection(connected) {
	state.connected = connected;
	const node = $("connection");
	node.textContent = connected ? "connected" : "disconnected";
	node.className = "conn " + (connected ? "conn-on" : "conn-off");
}

function showLogin() {
	state.user = null;
	$("loginView").hidden = false;
	$("changeView").hidden = true;
	$("appView").hidden = true;
	if (state.eventSource) {
		state.eventSource.close();
		state.eventSource = null;
	}
	setConnection(false);
}

function showChange() {
	$("loginView").hidden = true;
	$("changeView").hidden = false;
	$("appView").hidden = true;
	if (state.eventSource) {
		state.eventSource.close();
		state.eventSource = null;
	}
	setConnection(false);
}

function showApp() {
	if (state.user && state.user.mustChangePassword) {
		showChange();
		return Promise.resolve();
	}
	$("loginView").hidden = true;
	$("changeView").hidden = true;
	$("appView").hidden = false;
	$("whoami").textContent = state.user ? state.user.username + (state.user.isAdmin ? " (admin)" : "") : "";
	document.querySelectorAll(".admin-only").forEach(function (node) {
		node.hidden = !(state.user && state.user.isAdmin);
	});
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
	document.querySelectorAll(".tab").forEach(function (node) {
		node.classList.toggle("active", node.dataset.tab === name);
	});
	document.querySelectorAll("main > .panel").forEach(function (node) {
		node.classList.toggle("active", node.id === "view-" + name);
	});
	if (name === "queue") loadQueue();
	if (name === "outputs") loadOutputs();
	if (name === "tools") loadTools();
	if (name === "settings") loadSettings();
	if (name === "logs") loadStatus();
}

function refreshAll() {
	return Promise.all([loadInstance(), loadQueue(), loadOutputs(), loadJobs(), loadStatus()]);
}

function loadInstance() {
	return api("/api/instance").then(function (data) {
		setError("instanceError", "");
		state.instance = data;
		renderInstance(data);
	}).catch(function (err) {
		setError("instanceError", err.message);
	}).then(loadCost);
}

function loadCost() {
	return Promise.all([
		api("/api/instance/availability").catch(function () { return null; }),
		api("/api/instance/balance").catch(function () { return null; })
	]).then(function (results) {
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
}

function renderCost(availability, balance) {
	const dl = $("costInfo");
	clear(dl);
	if (availability && availability.availability) {
		const a = availability.availability;
		dl.appendChild(make("dt", null, "Capacity"));
		dl.appendChild(make("dd", a.capacityAvailable ? "ok" : "bad", a.capacityAvailable ? "available" : "unavailable"));
		if (a.regionsWithCapacityAvailable && a.regionsWithCapacityAvailable.length) {
			dl.appendChild(make("dt", null, "Regions"));
			dl.appendChild(make("dd", null, a.regionsWithCapacityAvailable.join(", ")));
		}
	}
	if (balance) {
		dl.appendChild(make("dt", null, "Balance"));
		if (balance.balance && balance.balance.status === "available") {
			dl.appendChild(make("dd", null, centsText(balance.balance.cents)));
		} else {
			dl.appendChild(make("dd", "muted", "unavailable (degraded)"));
		}
		dl.appendChild(make("dt", null, "Session spend"));
		dl.appendChild(make("dd", null, centsText(balance.spendCents)));
	}
}

function loadQueue() {
	return api("/api/queue").then(function (data) {
		setError("queueError", "");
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
		tr.appendChild(cell(index));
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
	return api("/api/queue/" + encodeURIComponent(id), { method: "PATCH", json: { position: position } })
		.then(loadQueue)
		.catch(function (err) { setError("queueError", err.message); });
}

function bumpJob(id) {
	return api("/api/queue/" + encodeURIComponent(id) + "/bump", { method: "POST" })
		.then(loadQueue)
		.catch(function (err) { setError("queueError", err.message); });
}

function cancelJob(id) {
	return api("/api/queue/" + encodeURIComponent(id), { method: "DELETE" })
		.then(loadQueue)
		.catch(function (err) { setError("queueError", err.message); });
}

function loadGraphFile(event) {
	const file = event.target.files && event.target.files[0];
	if (!file) return Promise.resolve();
	return file.text().then(function (text) {
		$("jobGraph").value = text;
	}).catch(function (err) {
		setError("queueError", "Could not read the workflow file: " + err.message);
	});
}

function submitJob(event) {
	event.preventDefault();
	setError("queueError", "");
	let graph;
	try {
		graph = JSON.parse($("jobGraph").value || "");
	} catch (err) {
		setError("queueError", "Workflow graph must be valid JSON.");
		return Promise.resolve();
	}
	if (!graph || typeof graph !== "object" || Array.isArray(graph)) {
		setError("queueError", "Workflow graph must be a ComfyUI API prompt object.");
		return Promise.resolve();
	}
	const kind = $("jobKind").value.trim();
	if (!kind) {
		setError("queueError", "Kind is required.");
		return Promise.resolve();
	}
	const params = { graph: graph };
	const tag = $("jobTag").value.trim();
	if (tag) params.tag = tag;
	const payload = { model: "comfy", kind: kind, params: params };
	return api("/api/queue", { method: "POST", json: payload }).then(function () {
		notice("Workflow submitted.");
		$("jobKind").value = "";
		$("jobTag").value = "";
		$("jobGraph").value = "";
		$("jobGraphFile").value = "";
		return loadQueue();
	}).catch(function (err) {
		setError("queueError", err.message);
	});
}

function loadOutputs() {
	const params = new URLSearchParams();
	if ($("filterUser").value.trim()) params.set("user", $("filterUser").value.trim());
	if ($("filterModel").value) params.set("model", $("filterModel").value);
	if ($("filterStatus").value) params.set("status", $("filterStatus").value);
	const query = params.toString();
	return api("/api/outputs" + (query ? "?" + query : "")).then(function (data) {
		setError("outputsError", "");
		state.outputs = itemsOf(data, "outputs");
		renderOutputs();
	}).catch(function (err) {
		setError("outputsError", err.message);
	});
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
		tr.appendChild(cell(humanBytes(output.sizeBytes)));
		tr.appendChild(make("td", "status status-" + output.state, output.state));
		const preview = make("td");
		if (output.state === "available") {
			const view = make("button", "ghost small", "View");
			view.type = "button";
			view.addEventListener("click", function () { openPreview(output); });
			preview.appendChild(view);
			preview.appendChild(document.createTextNode(" "));
			const dl = make("a", "link", "Download");
			dl.href = "/api/outputs/" + output.id + "/content";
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
	const url = "/api/outputs/" + output.id + "/content";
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
		const link = make("a", "link", "Download " + output.filename);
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

function loadTools() {
	return api("/api/tools").then(function (data) {
		const tools = itemsOf(data, "tools");
		const list = $("toolList");
		clear(list);
		tools.forEach(function (tool) {
			const li = make("li");
			li.appendChild(make("strong", null, tool.name || tool.id));
			if (tool.description) li.appendChild(make("div", "muted", tool.description));
			const open = make("button", "small", "Open");
			open.type = "button";
			open.addEventListener("click", function () { openTool(tool); });
			li.appendChild(open);
			list.appendChild(li);
		});
	}).catch(function (err) {
		clear($("toolList"));
		notice("Failed to load tools: " + err.message);
	});
}

function openTool(tool) {
	const frame = $("comfyFrame");
	frame.src = tool.path || "/comfy/";
	frame.hidden = false;
}

function loadJobs() {
	return api("/api/jobs").then(function (data) {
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
		notice("Failed to load jobs: " + err.message);
	});
}

function loadStatus() {
	return api("/api/status").then(function (data) {
		setError("statusError", "");
		$("statusView").textContent = JSON.stringify(data, null, 2);
		renderPrerequisites(data.prerequisites);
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
	return api("/api/jobs/" + encodeURIComponent(id) + "/log").then(function (data) {
		const lines = itemsOf(data, "lines");
		view.textContent = lines.map(function (line) {
			return (line.ts || "") + " [" + line.stream + "] " + line.line;
		}).join("\n");
	}).catch(function (err) {
		view.textContent = err.message;
	});
}

function connectEvents() {
	if (state.eventSource) state.eventSource.close();
	const source = new EventSource("/api/events");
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
	source.addEventListener("instance.teardown", function (event) {
		const data = JSON.parse(event.data);
		if (data.synced === false) {
			notice("Teardown finished without a confirmed volume sync: " + (data.detail || "unknown"));
		}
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
	setError("instanceError", "");
	return api("/api/instance/launch", { method: "POST", json: {} })
		.then(loadInstance)
		.catch(function (err) { setError("instanceError", err.message); });
}

function restartInstance() {
	setError("instanceError", "");
	return api("/api/instance/restart", { method: "POST" })
		.then(loadInstance)
		.catch(function (err) { setError("instanceError", err.message); });
}

function terminateInstance() {
	setError("instanceError", "");
	return api("/api/instance/terminate", { method: "POST", json: {} })
		.then(function () { notice("Termination requested."); return loadInstance(); })
		.catch(function (err) { setError("instanceError", err.message); });
}

function logout() {
	api("/api/auth/logout", { method: "POST" }).catch(function (err) {
		console.error("logout failed", err);
	}).then(showLogin);
}

function onLogin(event) {
	event.preventDefault();
	const button = $("loginForm").querySelector("button[type=submit]");
	setError("loginError", "");
	button.disabled = true;
	api("/api/auth/login", {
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

function onChangePassword(event) {
	event.preventDefault();
	setError("changeError", "");
	const next = $("newPassword").value;
	if (next !== $("confirmPassword").value) {
		setError("changeError", "New passwords do not match.");
		return;
	}
	if (next.length < 8) {
		setError("changeError", "New password must be at least 8 characters.");
		return;
	}
	api("/api/auth/change-password", {
		method: "POST",
		json: { currentPassword: $("currentPassword").value, newPassword: next }
	}).then(function (data) {
		if (data && data.user) state.user = data.user;
		else if (state.user) state.user.mustChangePassword = false;
		$("currentPassword").value = "";
		$("newPassword").value = "";
		$("confirmPassword").value = "";
		return showApp();
	}).catch(function (err) {
		setError("changeError", err.message);
	});
}

function renderDeployment(deployment) {
	const dl = $("deploymentInfo");
	clear(dl);
	dl.appendChild(make("dt", null, "Listen host"));
	dl.appendChild(make("dd", "mono", deployment.host));
	dl.appendChild(make("dt", null, "Listen port"));
	dl.appendChild(make("dd", "mono", deployment.port));
	dl.appendChild(make("dt", null, "Trust proxy"));
	dl.appendChild(make("dd", null, deployment.trustProxy ? "yes" : "no"));
}

function renderSettings(settings) {
	$("setPublicOrigin").value = settings.web.publicOrigin;
	$("setSessionHours").value = settings.web.sessionHours;
	$("setMassedBaseUrl").value = settings.massed.baseUrl;
	$("setMassedRegion").value = settings.massed.regionName;
	$("setMassedProduct").value = settings.massed.productName;
	$("setMassedImageId").value = settings.massed.imageId === null || settings.massed.imageId === undefined ? "" : settings.massed.imageId;
	$("setMassedImageName").value = settings.massed.imageName || "";
	$("setMassedVolume").value = settings.massed.volumeName;
	$("setMassedInstancePrefix").value = settings.massed.instanceNamePrefix;
	$("setMassedSshKeyName").value = settings.massed.sshKeyName || "";
	$("setMassedInventoryPoll").value = settings.massed.inventoryPollSec;
	$("setMassedLaunchTimeout").value = settings.massed.launchTimeoutSec;
	$("setSshUser").value = settings.ssh.user;
	$("setSshPort").value = settings.ssh.port;
	$("setSshKnownHosts").value = settings.ssh.knownHostsPath || "";
	$("setModelsSource").value = settings.artifacts.models.source;
	$("setImageSource").value = settings.artifacts.image.source;
	$("setQueueMaxDepth").value = settings.queue.maxDepth;
	$("setQueueMaxAttempts").value = settings.queue.maxAttempts;
	$("setWatchdogIdle").value = settings.watchdog.idleMinutes;
	$("setWatchdogReminders").value = (settings.watchdog.reminderMinutes || []).join(",");
	$("setWatchdogPoll").value = settings.watchdog.pollIntervalSec;
}

function collectSettings() {
	const reminders = $("setWatchdogReminders").value
		.split(",")
		.map(function (value) { return parseInt(value.trim(), 10); })
		.filter(function (value) { return !Number.isNaN(value); });
	const imageId = $("setMassedImageId").value.trim();
	return {
		web: {
			publicOrigin: $("setPublicOrigin").value.trim(),
			sessionHours: Number($("setSessionHours").value)
		},
		massed: {
			baseUrl: $("setMassedBaseUrl").value.trim(),
			regionName: $("setMassedRegion").value.trim(),
			productName: $("setMassedProduct").value.trim(),
			imageId: imageId === "" ? null : Number(imageId),
			imageName: $("setMassedImageName").value.trim() || null,
			volumeName: $("setMassedVolume").value.trim(),
			instanceNamePrefix: $("setMassedInstancePrefix").value.trim(),
			sshKeyName: $("setMassedSshKeyName").value.trim() || null,
			inventoryPollSec: Number($("setMassedInventoryPoll").value),
			launchTimeoutSec: Number($("setMassedLaunchTimeout").value)
		},
		ssh: {
			user: $("setSshUser").value.trim(),
			port: Number($("setSshPort").value),
			knownHostsPath: $("setSshKnownHosts").value.trim() || null
		},
		artifacts: {
			models: { source: $("setModelsSource").value },
			image: { source: $("setImageSource").value }
		},
		queue: {
			maxDepth: Number($("setQueueMaxDepth").value),
			maxAttempts: Number($("setQueueMaxAttempts").value)
		},
		watchdog: {
			idleMinutes: Number($("setWatchdogIdle").value),
			reminderMinutes: reminders,
			pollIntervalSec: Number($("setWatchdogPoll").value)
		}
	};
}

function loadSecrets() {
	return api("/api/settings/secrets").then(function (data) {
		const status = data.secrets || {};
		["massedToken", "sshPrivateKey", "hfToken"].forEach(function (name) {
			const node = $("secretStatus-" + name);
			const isSet = status[name] === true;
			node.textContent = isSet ? "set" : "not set";
			node.className = isSet ? "ok" : "muted";
		});
	});
}

function loadSettings() {
	return api("/api/settings").then(function (data) {
		setError("settingsError", "");
		renderDeployment(data.deployment);
		renderSettings(data.runtime);
		return loadSecrets();
	}).catch(function (err) {
		setError("settingsError", err.message);
	});
}

function saveSettings(event) {
	event.preventDefault();
	setError("settingsError", "");
	return api("/api/settings", { method: "PUT", json: collectSettings() })
		.then(function (data) {
			notice("Settings saved.");
			if (data && data.runtime) renderSettings(data.runtime);
		})
		.catch(function (err) {
			setError("settingsError", err.message);
		});
}

function recheckPrerequisites() {
	const result = $("recheckResult");
	result.textContent = "checking\u2026";
	return api("/api/prerequisites", { method: "POST" })
		.then(function (data) {
			renderPrerequisites(data.prerequisites);
			result.textContent = data.prerequisites && data.prerequisites.ok ? "all ok" : "some checks failed";
			notice("Prerequisite probe complete.");
		})
		.catch(function (err) {
			result.textContent = "";
			setError("settingsError", err.message);
		});
}

function saveSecret(name) {
	const input = $("secretValue-" + name);
	const value = input.value;
	if (!value) {
		setError("settingsError", "Enter a value for " + name + ".");
		return Promise.resolve();
	}
	return api("/api/settings/secrets/" + name, { method: "PUT", json: { value: value } })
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
	return api("/api/settings/secrets/" + name, { method: "DELETE" })
		.then(function () {
			notice(name + " deleted.");
			return loadSecrets();
		})
		.catch(function (err) {
			setError("settingsError", err.message);
		});
}

function checkSession() {
	return fetch("/api/auth/session", { credentials: "same-origin" }).then(function (res) {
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
	$("settingsForm").addEventListener("submit", saveSettings);
	$("refreshSettings").addEventListener("click", loadSettings);
	$("recheckPrereqs").addEventListener("click", recheckPrerequisites);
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
	$("logoutBtn").addEventListener("click", logout);
	$("tabs").addEventListener("click", function (event) {
		const tab = event.target.closest(".tab");
		if (tab) selectTab(tab.dataset.tab);
	});
	$("refreshDashboard").addEventListener("click", loadInstance);
	$("refreshStatus").addEventListener("click", loadStatus);
	$("launchBtn").addEventListener("click", launchInstance);
	$("restartBtn").addEventListener("click", restartInstance);
	$("terminateBtn").addEventListener("click", terminateInstance);
	$("jobForm").addEventListener("submit", submitJob);
	$("jobGraphFile").addEventListener("change", loadGraphFile);
	$("applyFilters").addEventListener("click", loadOutputs);
	$("loadLog").addEventListener("click", loadJobLog);
	$("previewClose").addEventListener("click", closePreview);
	$("previewModal").addEventListener("click", function (event) {
		if (event.target === $("previewModal")) closePreview();
	});
	document.addEventListener("keydown", function (event) {
		if (event.key === "Escape" && !$("previewModal").hidden) closePreview();
	});
}

function boot() {
	wire();
	selectTab("dashboard");
	checkSession();
}

boot();
