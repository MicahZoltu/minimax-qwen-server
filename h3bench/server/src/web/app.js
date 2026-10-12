const CSRF_HEADER = "X-H3Bench";
const ALL_JOBS = "__all__";

const FALLBACK_ARMS = [
	{ id: "bf16", label: "H3 BF16 (native)" },
	{ id: "fp8", label: "H3 FP8 (near-lossless)" },
	{ id: "bf16_8step", label: "H3 BF16 @ 8 steps (control)" },
	{ id: "fp8_8step", label: "H3 FP8 @ 8 steps" },
	{ id: "fp8_10step", label: "H3 FP8 @ 10 steps" },
	{ id: "fp8_15step", label: "H3 FP8 @ 15 steps" },
	{ id: "fp8_25step", label: "H3 FP8 @ 25 steps" },
	{ id: "lightx2v_8step", label: "LightX2V Turbo 8-step" }
];

const JOB_LABELS = {
	"setup-host": "Installing host prerequisites",
	"setup-models": "Downloading models",
	"setup-image": "Building the runtime image",
	benchmark: "Running benchmark"
};

const state = {
	authenticated: false,
	connected: false,
	noticeShown: false,
	eventSource: null,
	activeJobId: null,
	activeJob: null,
	hfTokenPending: null,
	lastFocused: null,
	status: null,
	gpuHistory: {},
	arms: FALLBACK_ARMS.slice(),
	cases: [],
	jobs: [],
	runs: [],
	summaries: [],
	setupLogTimer: null,
	filters: { arm: "", case: "" }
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
	if (opts.body !== undefined) init.body = opts.body;
	return fetch(path, init).then(function (res) {
		if (res.status === 401 && !opts.public) {
			handleUnauthorized();
			throw new Error("Session expired");
		}
		return readJson(res).then(function (data) {
			if (!res.ok) {
				const message = data && typeof data.error === "string" ? data.error : "HTTP " + res.status;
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

function extractJobId(data) {
	if (!data) return null;
	if (typeof data === "string") return data;
	if (typeof data.id === "string") return data.id;
	if (typeof data.jobId === "string") return data.jobId;
	if (typeof data.job === "string") return data.job;
	if (data.job && typeof data.job.id === "string") return data.job.id;
	return null;
}

function humanMs(ms) {
	if (ms === null || ms === undefined || Number.isNaN(ms)) return "—";
	if (ms < 1000) return ms + " ms";
	const seconds = ms / 1000;
	if (seconds < 60) return seconds.toFixed(2) + " s";
	const minutes = Math.floor(seconds / 60);
	return minutes + "m " + (seconds - minutes * 60).toFixed(1) + "s";
}

function humanMb(mb) {
	if (mb === null || mb === undefined || Number.isNaN(mb)) return "—";
	if (mb >= 1024) return (mb / 1024).toFixed(1) + " GB";
	return mb + " MB";
}

function shortId(id) {
	return id ? String(id).slice(0, 8) : "—";
}

function setConnection(connected) {
	state.connected = connected;
	const node = $("connection");
	const label = connected ? "connected" : "disconnected";
	node.textContent = label;
	node.className = "conn " + (connected ? "conn-on" : "conn-off");
	node.setAttribute("aria-label", "Connection status: " + label);
}

function cell(value, className) {
	return make("td", className, value === null || value === undefined ? "—" : value);
}

function emptyRow(colspan, text) {
	const tr = make("tr");
	const td = make("td", "muted", text);
	td.colSpan = colspan;
	tr.appendChild(td);
	return tr;
}

function statusCell(status) {
	return make("td", "status status-" + status, status || "—");
}

function progressBar(pct) {
	const track = make("div", "bar");
	const fill = make("div", "bar-fill");
	fill.style.width = Math.max(0, Math.min(100, pct)) + "%";
	track.appendChild(fill);
	return track;
}

function sparkline(values) {
	const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
	svg.setAttribute("viewBox", "0 0 100 24");
	svg.setAttribute("preserveAspectRatio", "none");
	svg.setAttribute("class", "spark");
	if (values.length >= 2) {
		const step = 100 / (values.length - 1);
		const points = values.map(function (value, index) {
			const y = 24 - (Math.max(0, Math.min(100, value)) / 100) * 24;
			return (index * step).toFixed(1) + "," + y.toFixed(1);
		}).join(" ");
		const poly = document.createElementNS("http://www.w3.org/2000/svg", "polyline");
		poly.setAttribute("points", points);
		poly.setAttribute("class", "spark-line");
		svg.appendChild(poly);
	}
	return svg;
}

function pushGpuHistory(gpus) {
	gpus.forEach(function (gpu) {
		const key = String(gpu.index);
		if (!state.gpuHistory[key]) state.gpuHistory[key] = [];
		state.gpuHistory[key].push(gpu.utilization || 0);
		while (state.gpuHistory[key].length > 60) state.gpuHistory[key].shift();
	});
}

function renderGpus(gpus) {
	const grid = $("gpuGrid");
	clear(grid);
	if (!gpus.length) {
		grid.appendChild(make("div", "muted", "No GPU data."));
		return;
	}
	gpus.forEach(function (gpu) {
		const card = make("div", "gpu-card");
		card.appendChild(make("div", "gpu-name", (gpu.name || "GPU") + " #" + gpu.index));
		const utilPct = gpu.utilization || 0;
		card.appendChild(make("div", "util-label", "GPU " + utilPct + "%"));
		card.appendChild(progressBar(utilPct));
		card.appendChild(sparkline(state.gpuHistory[String(gpu.index)] || []));
		const memPct = gpu.totalMb ? Math.round((gpu.usedMb / gpu.totalMb) * 100) : 0;
		card.appendChild(make("div", "util-label", "VRAM " + memPct + "%"));
		card.appendChild(progressBar(memPct));
		card.appendChild(make("div", "mono gpu-meta", humanMb(gpu.usedMb) + " / " + humanMb(gpu.totalMb)));
		const extras = [];
		if (gpu.temperatureC !== null && gpu.temperatureC !== undefined) extras.push(gpu.temperatureC + "°C");
		if (gpu.powerDrawW !== null && gpu.powerDrawW !== undefined) {
			let power = Math.round(gpu.powerDrawW) + "W";
			if (gpu.powerLimitW) power += " / " + Math.round(gpu.powerLimitW) + "W";
			extras.push(power);
		}
		if (extras.length) card.appendChild(make("div", "gpu-meta muted", extras.join(" · ")));
		grid.appendChild(card);
	});
}

function utilRow(label, pct, text) {
	const row = make("div", "util-row");
	row.appendChild(make("span", "util-name", label));
	const body = make("div", "util-body");
	body.appendChild(progressBar(pct === null ? 0 : pct));
	body.appendChild(make("span", "util-text muted", text));
	row.appendChild(body);
	return row;
}

function renderHostUtil(host) {
	const box = $("hostUtil");
	clear(box);
	if (!host) {
		box.appendChild(make("div", "muted", "No host data."));
		return;
	}
	const cpuPct = typeof host.cpuPercent === "number" ? host.cpuPercent : null;
	const load = typeof host.load1 === "number" ? host.load1.toFixed(2) : "—";
	box.appendChild(utilRow("CPU", cpuPct, (cpuPct === null ? "—" : cpuPct + "%") + " · " + (host.cpuCores || 0) + " cores · load " + load));
	const memPct = host.memTotalMb ? Math.round((host.memUsedMb / host.memTotalMb) * 100) : null;
	const memText = host.memTotalMb ? humanMb(host.memUsedMb) + " / " + humanMb(host.memTotalMb) + " (" + memPct + "%)" : "—";
	box.appendChild(utilRow("RAM", memPct, memText));
}

function addKv(dl, key, value, ok) {
	dl.appendChild(make("dt", null, key));
	dl.appendChild(make("dd", ok ? "ok" : "bad", value));
}

function renderHost(host) {
	const dl = $("hostInfo");
	clear(dl);
	addKv(dl, "Docker", host.docker ? "present" : "missing", !!host.docker);
	addKv(dl, "NVIDIA", host.nvidia ? "present" : "missing", !!host.nvidia);
	addKv(dl, "Bun", host.bun || "unknown", true);
}

function renderModels(models) {
	const list = $("modelList");
	clear(list);
	const keys = Object.keys(models || {});
	if (!keys.length) {
		list.appendChild(make("li", "muted", "No model data."));
		return;
	}
	keys.forEach(function (key) {
		const present = !!models[key];
		list.appendChild(make("li", "chip " + (present ? "ok" : "bad"), key + " — " + (present ? "present" : "missing")));
	});
}

function renderImage(image) {
	const node = $("imageInfo");
	clear(node);
	const present = !!(image && image.present);
	node.textContent = present ? "present" : "missing";
	node.className = present ? "ok" : "bad";
}

function renderActiveJob(job) {
	const node = $("activeJob");
	clear(node);
	if (!job) {
		node.textContent = "None";
		node.className = "muted";
		return;
	}
	node.textContent = job.kind + " · " + job.status + " · " + shortId(job.id);
	node.className = "mono";
}

function jobIsRunning(job) {
	return !!job && (job.status === "queued" || job.status === "running");
}

function elapsedText(startedAt) {
	if (!startedAt) return "";
	const ms = Date.now() - Date.parse(startedAt);
	if (!Number.isFinite(ms) || ms < 0) return "";
	const seconds = Math.floor(ms / 1000);
	const minutes = Math.floor(seconds / 60);
	return minutes > 0 ? minutes + "m " + (seconds % 60) + "s" : seconds + "s";
}

function renderProgress() {
	const node = $("progress");
	const job = state.activeJob;
	if (!jobIsRunning(job)) {
		node.hidden = true;
		return;
	}
	node.hidden = false;
	$("progressLabel").textContent = JOB_LABELS[job.kind] || "Working";
	const progress = job.progress || null;
	const parts = [];
	if (progress && progress.step) parts.push(progress.step);
	if (progress && typeof progress.total === "number" && progress.total > 0) {
		const pct = Math.min(100, Math.round((progress.current / progress.total) * 100));
		parts.push(progress.current + " of " + progress.total + " (" + pct + "%)");
		$("progressFill").style.width = pct + "%";
		node.classList.remove("indeterminate");
	} else {
		parts.push("working…");
		$("progressFill").style.width = "";
		node.classList.add("indeterminate");
	}
	const elapsed = elapsedText(job.startedAt);
	if (elapsed) parts.push(elapsed);
	$("progressDetail").textContent = parts.join(" · ");
}

function renderStatus(snapshot) {
	if (!snapshot) return;
	const gpus = Array.isArray(snapshot.gpus) ? snapshot.gpus : [];
	pushGpuHistory(gpus);
	renderGpus(gpus);
	renderHostUtil(snapshot.host || {});
	renderHost(snapshot.host || {});
	renderModels(snapshot.models || {});
	renderImage(snapshot.image || {});
	renderHfTokenStatus();
	renderActiveJob(snapshot.activeJob || null);
	const updated = $("utilUpdated");
	if (updated) updated.textContent = "updated " + new Date().toLocaleTimeString();
	state.activeJob = snapshot.activeJob || null;
	renderProgress();
}

function renderCases() {
	const body = $("casesBody");
	clear(body);
	if (!state.cases.length) {
		body.appendChild(emptyRow(7, "No cases. Upload .zip files or rescan."));
		return;
	}
	state.cases.forEach(function (item) {
		const tr = make("tr");
		tr.appendChild(cell(item.id));
		tr.appendChild(cell((item.task || "—") + " / " + (item.partition || "—")));
		tr.appendChild(cell((item.durationSeconds === null || item.durationSeconds === undefined ? "—" : item.durationSeconds) + "s"));
		tr.appendChild(cell(item.aspectRatio || "—"));
		tr.appendChild(cell((item.media || []).length));
		tr.appendChild(cell((item.conditions || []).length));
		tr.appendChild(cell(item.notes || ""));
		body.appendChild(tr);
	});
}

function renderArmChoices() {
	const box = $("armChoices");
	clear(box);
	if (!state.arms.length) {
		box.appendChild(make("span", "muted", "No arms available."));
		return;
	}
	state.arms.forEach(function (arm) {
		const label = make("label", "check");
		const input = make("input");
		input.type = "checkbox";
		input.value = arm.id;
		input.dataset.armId = arm.id;
		label.appendChild(input);
		label.appendChild(make("span", null, arm.label || arm.id));
		box.appendChild(label);
	});
}

function renderCaseChoices() {
	const box = $("caseChoices");
	clear(box);
	if (!state.cases.length) {
		box.appendChild(make("span", "muted", "No cases loaded."));
		return;
	}
	state.cases.forEach(function (item) {
		const label = make("label", "check");
		const input = make("input");
		input.type = "checkbox";
		input.value = item.id;
		input.dataset.caseId = item.id;
		label.appendChild(input);
		label.appendChild(make("span", null, item.id));
		box.appendChild(label);
	});
}

function renderArmFilter() {
	const select = $("filterArm");
	clear(select);
	select.appendChild(option("", "All arms"));
	state.arms.forEach(function (arm) {
		select.appendChild(option(arm.id, arm.label || arm.id));
	});
	select.value = state.filters.arm;
}

function renderCaseFilter() {
	const select = $("filterCase");
	clear(select);
	select.appendChild(option("", "All cases"));
	state.cases.forEach(function (item) {
		select.appendChild(option(item.id, item.id));
	});
	select.value = state.filters.case;
}

function renderRuns() {
	const body = $("runsBody");
	clear(body);
	if (!state.runs.length) {
		body.appendChild(emptyRow(9, "No runs."));
		return;
	}
	state.runs.forEach(function (run) {
		const tr = make("tr");
		tr.appendChild(cell(run.armId));
		tr.appendChild(cell(run.caseId));
		tr.appendChild(cell(run.partition));
		tr.appendChild(cell(run.runIndex));
		tr.appendChild(cell(run.seed, "mono"));
		tr.appendChild(statusCell(run.status));
		tr.appendChild(cell(humanMs(run.durationMs), "mono"));
		tr.appendChild(cell(humanMb(run.vramPeakMb), "mono"));
		const out = make("td");
		if (run.outputPath || run.status === "completed") {
			const play = make("button", "link", "Play");
			play.type = "button";
			play.addEventListener("click", function () {
				openVideo(run.id, run.armId + " / " + run.caseId + " run " + run.runIndex);
			});
			out.appendChild(play);
			out.appendChild(document.createTextNode(" "));
			const download = make("a", "link", "Download");
			download.href = "/api/runs/" + run.id + "/output";
			download.setAttribute("download", "");
			out.appendChild(download);
		} else {
			out.appendChild(make("span", "muted", "—"));
		}
		tr.appendChild(out);
		body.appendChild(tr);
	});
}

function renderSummary() {
	const body = $("summaryBody");
	clear(body);
	const rows = state.summaries.filter(function (row) {
		if (state.filters.arm && row.armId !== state.filters.arm) return false;
		if (state.filters.case && row.caseId !== state.filters.case) return false;
		return true;
	});
	if (!rows.length) {
		body.appendChild(emptyRow(10, "No summary data."));
		return;
	}
	rows.forEach(function (row) {
		const tr = make("tr");
		tr.appendChild(cell(row.armId));
		tr.appendChild(cell(row.caseId));
		tr.appendChild(cell(row.partition));
		tr.appendChild(cell(row.runs));
		tr.appendChild(cell(row.completed));
		tr.appendChild(cell(row.failed));
		tr.appendChild(cell(humanMs(row.medianMs), "mono"));
		tr.appendChild(cell(humanMs(row.minMs), "mono"));
		tr.appendChild(cell(humanMs(row.maxMs), "mono"));
		tr.appendChild(cell(humanMb(row.vramPeakMb), "mono"));
		body.appendChild(tr);
	});
}

function renderJobSelect() {
	const select = $("logJobSelect");
	const current = select.value || state.activeJobId || ALL_JOBS;
	clear(select);
	select.appendChild(option(ALL_JOBS, "All jobs"));
	state.jobs.forEach(function (job) {
		select.appendChild(option(job.id, job.kind + " · " + shortId(job.id) + " · " + job.status));
	});
	if (state.activeJobId && !state.jobs.some(function (job) { return job.id === state.activeJobId; })) {
		select.appendChild(option(state.activeJobId, "active · " + shortId(state.activeJobId)));
	}
	select.value = current;
	if (!select.value) select.value = ALL_JOBS;
	renderLogError();
}

function renderLogError() {
	const select = $("logJobSelect");
	const job = state.jobs.find(function (item) { return item.id === select.value; });
	setError("logError", job && job.error ? job.error : "");
}

function appendLog(entry) {
	const view = $("logView");
	const line = make("div", "log-line " + (entry.stream === "stderr" ? "log-stderr" : "log-stdout"));
	if ($("logJobSelect").value === ALL_JOBS && entry.jobId) {
		line.appendChild(make("span", "log-job", shortId(entry.jobId)));
	}
	line.appendChild(make("span", "log-stream", entry.stream === "stderr" ? "err" : "out"));
	line.appendChild(make("span", "log-text", entry.line));
	view.appendChild(line);
	while (view.childElementCount > 2000) view.removeChild(view.firstChild);
	if ($("autoScroll").checked) view.scrollTop = view.scrollHeight;
}

function openVideo(runId, title) {
	state.lastFocused = document.activeElement;
	$("videoTitle").textContent = title;
	const player = $("videoPlayer");
	player.src = "/api/runs/" + runId + "/output";
	const modal = $("videoModal");
	modal.hidden = false;
	const body = modal.querySelector(".modal-body");
	if (body) body.focus();
	const play = player.play();
	if (play && typeof play.catch === "function") play.catch(function () {});
}

function closeVideo() {
	const player = $("videoPlayer");
	player.pause();
	player.removeAttribute("src");
	player.load();
	$("videoModal").hidden = true;
	const previous = state.lastFocused;
	state.lastFocused = null;
	if (previous && typeof previous.focus === "function") previous.focus();
}

function showLogin() {
	state.authenticated = false;
	$("loginView").hidden = false;
	$("dashboardView").hidden = true;
	if (state.eventSource) {
		state.eventSource.close();
		state.eventSource = null;
	}
	stopSetupLogPoll();
	setConnection(false);
	state.activeJob = null;
	$("progress").hidden = true;
	const password = $("password");
	if (password) password.value = "";
}

function showDashboard() {
	state.authenticated = true;
	$("loginView").hidden = true;
	$("dashboardView").hidden = false;
	setError("loginError", "");
	if (!state.noticeShown) {
		state.noticeShown = true;
		$("certNotice").hidden = false;
	}
	return refreshAll().then(function () {
		connectEvents();
		startSetupLogPoll();
		return loadJobLog($("logJobSelect").value);
	});
}

function handleUnauthorized() {
	if (!state.authenticated) return;
	showLogin();
	setError("loginError", "Session expired. Sign in again.");
}

function refreshAll() {
	return Promise.all([
		loadArms(),
		loadCases(),
		loadJobs(),
		loadStatus(),
		loadRuns(),
		loadSummary()
	]);
}

function loadArms() {
	return api("/api/arms").then(function (data) {
		const arms = itemsOf(data, "arms");
		if (arms.length) {
			state.arms = arms.map(function (arm) {
				return { id: arm.id, label: arm.label || arm.id };
			});
		}
		renderArmChoices();
		renderArmFilter();
	}).catch(function () {
		state.arms = FALLBACK_ARMS.slice();
		renderArmChoices();
		renderArmFilter();
	});
}

function loadCases() {
	return api("/api/cases").then(function (data) {
		setError("casesError", "");
		state.cases = itemsOf(data, "cases");
		renderCases();
		renderCaseChoices();
		renderCaseFilter();
	}).catch(function (err) {
		setError("casesError", err.message);
	});
}

function loadJobs() {
	return api("/api/jobs").then(function (data) {
		state.jobs = itemsOf(data, "jobs");
		renderJobSelect();
	}).catch(function () {
		state.jobs = [];
		renderJobSelect();
	});
}

function loadStatus() {
	return api("/api/status").then(function (data) {
		setError("systemError", "");
		state.status = data;
		renderStatus(data);
		setConnection(true);
	}).catch(function (err) {
		if (state.authenticated) setError("systemError", err.message);
	});
}

function loadRuns() {
	const params = new URLSearchParams();
	if (state.filters.arm) params.set("arm", state.filters.arm);
	if (state.filters.case) params.set("case", state.filters.case);
	const query = params.toString();
	return api("/api/runs" + (query ? "?" + query : "")).then(function (data) {
		setError("runsError", "");
		state.runs = itemsOf(data, "runs");
		renderRuns();
	}).catch(function (err) {
		setError("runsError", err.message);
	});
}

function loadSummary() {
	return api("/api/results/summary").then(function (data) {
		setError("summaryError", "");
		state.summaries = itemsOf(data, "summary");
		renderSummary();
	}).catch(function (err) {
		if (state.authenticated) setError("summaryError", err.message);
	});
}

function connectEvents() {
	if (state.eventSource) state.eventSource.close();
	const source = new EventSource("/api/events");
	state.eventSource = source;
	source.onopen = function () {
		setConnection(true);
	};
	source.onerror = function () {
		setConnection(false);
	};
	source.addEventListener("log", function (event) {
		handleLog(JSON.parse(event.data));
	});
	source.addEventListener("job", function (event) {
		handleJob(JSON.parse(event.data));
	});
	source.addEventListener("run", function (event) {
		handleRun(JSON.parse(event.data));
	});
	source.addEventListener("status", function (event) {
		handleStatus(JSON.parse(event.data));
	});
}

function handleLog(entry) {
	const select = $("logJobSelect");
	if (entry.jobId && select.value !== ALL_JOBS && select.value !== entry.jobId) return;
	if (entry.jobId && !state.jobs.some(function (job) { return job.id === entry.jobId; })) {
		const wasAll = select.value === ALL_JOBS;
		state.jobs.unshift({ id: entry.jobId, kind: "job", status: "running", params: {}, error: null, startedAt: null, finishedAt: null, createdAt: null });
		renderJobSelect();
		if (!wasAll) select.value = entry.jobId;
	}
	appendLog(entry);
}

function handleJob(event) {
	const patch = {
		id: event.jobId,
		kind: event.kind,
		status: event.status,
		params: {},
		error: event.error,
		startedAt: event.startedAt,
		finishedAt: event.finishedAt,
		createdAt: null
	};
	const index = state.jobs.findIndex(function (job) { return job.id === event.jobId; });
	if (index >= 0) {
		state.jobs[index] = Object.assign({}, state.jobs[index], patch);
	} else {
		state.jobs.unshift(patch);
	}
	const active = {
		id: event.jobId,
		kind: event.kind,
		status: event.status,
		startedAt: event.startedAt,
		progress: event.progress || null
	};
	if (event.status === "queued" || event.status === "running") {
		state.activeJobId = event.jobId;
		state.activeJob = active;
	} else if (state.activeJob && state.activeJob.id === event.jobId) {
		state.activeJob = active;
	}
	renderJobSelect();
	renderActiveJob({ id: event.jobId, kind: event.kind, status: event.status });
	renderProgress();
	if (event.status === "completed" || event.status === "failed" || event.status === "cancelled" || event.status === "interrupted") {
		loadStatus();
		loadRuns();
		loadSummary();
	}
}

function handleRun(event) {
	if (state.filters.arm && event.armId !== state.filters.arm) return;
	if (state.filters.case && event.caseId !== state.filters.case) return;
	const index = state.runs.findIndex(function (run) { return run.id === event.runId; });
	if (index >= 0) {
		const existing = state.runs[index];
		state.runs[index] = Object.assign({}, existing, {
			status: event.status,
			durationMs: event.durationMs
		});
	} else {
		state.runs.push({
			id: event.runId,
			armId: event.armId,
			caseId: event.caseId,
			partition: event.partition,
			runIndex: event.runIndex,
			seed: null,
			status: event.status,
			durationMs: event.durationMs,
			vramPeakMb: null,
			loadMs: null,
			outputPath: null,
			error: null,
			startedAt: null,
			finishedAt: null
		});
	}
	renderRuns();
	if (event.status === "completed" || event.status === "failed") {
		loadRuns();
		loadSummary();
	}
}

function handleStatus(event) {
	setConnection(true);
	state.status = Object.assign({}, state.status || {}, event);
	renderStatus(state.status);
}

function selectedValues(containerId, dataKey) {
	const values = [];
	$(containerId).querySelectorAll("input[type=checkbox]").forEach(function (input) {
		if (input.checked) values.push(input.dataset[dataKey]);
	});
	return values;
}

function setAllChecks(containerId, checked) {
	$(containerId).querySelectorAll("input[type=checkbox]").forEach(function (input) {
		input.checked = checked;
	});
}

function loadJobLog(jobId) {
	const view = $("logView");
	clear(view);
	if (jobId && jobId !== ALL_JOBS) {
		return api("/api/jobs/" + encodeURIComponent(jobId) + "/log?offset=0").then(function (data) {
			itemsOf(data, "lines").forEach(function (line) {
				appendLog({ jobId: jobId, stream: line.stream, line: line.line });
			});
		}).catch(function () {});
	}
	return api("/api/logs?offset=0").then(function (data) {
		itemsOf(data, "lines").forEach(function (line) {
			appendLog({ jobId: line.jobId, stream: line.stream, line: line.line });
		});
	}).catch(function () {});
}

function loadSetupLog() {
	const name = $("setupLogName").value || "install-deps";
	const view = $("setupLogView");
	return api("/api/setup/log?name=" + encodeURIComponent(name)).then(function (data) {
		const text = data && typeof data.text === "string" ? data.text : "";
		view.textContent = text.length ? text : "(empty)";
		if ($("setupLogAuto").checked) view.scrollTop = view.scrollHeight;
	}).catch(function (err) {
		if (err && err.message === "not found") {
			view.textContent = name + ".log is not available yet.";
		} else {
			view.textContent = "Cannot load " + name + ".log: " + (err && err.message ? err.message : "error");
		}
	});
}

function startSetupLogPoll() {
	stopSetupLogPoll();
	loadSetupLog();
	state.setupLogTimer = setInterval(function () {
		if (state.authenticated) loadSetupLog();
	}, 4000);
}

function stopSetupLogPoll() {
	if (state.setupLogTimer) {
		clearInterval(state.setupLogTimer);
		state.setupLogTimer = null;
	}
}

function hfTokenSet() {
	return !!(state.status && state.status.hfTokenSet);
}

function renderHfTokenStatus() {
	const node = $("hfTokenStatus");
	if (!node) return;
	const set = hfTokenSet();
	node.textContent = set ? "set" : "not set";
	node.className = set ? "ok" : "muted";
}

function openHfTokenModal(pending) {
	state.hfTokenPending = pending || null;
	setError("hfTokenError", "");
	const input = $("hfTokenInput");
	input.value = "";
	$("hfTokenModal").hidden = false;
	input.focus();
}

function closeHfTokenModal() {
	$("hfTokenModal").hidden = true;
	state.hfTokenPending = null;
}

function onHfTokenSubmit(event) {
	event.preventDefault();
	const token = $("hfTokenInput").value.trim();
	if (!token) {
		setError("hfTokenError", "Enter a token.");
		return Promise.resolve();
	}
	const pending = state.hfTokenPending;
	const button = $("hfTokenSave");
	button.disabled = true;
	setError("hfTokenError", "");
	return api("/api/setup/hf-token", { method: "POST", json: { token: token } })
		.then(function () {
			if (state.status) state.status.hfTokenSet = true;
			renderHfTokenStatus();
			closeHfTokenModal();
			if (pending === "models") return runSetup("models");
		})
		.catch(function (err) {
			setError("hfTokenError", err.message);
		})
		.then(function () {
			button.disabled = false;
		});
}

function runSetup(kind) {
	const paths = { host: "/api/setup/host", models: "/api/setup/models", image: "/api/setup/image" };
	setError("setupError", "");
	$("setupStatus").textContent = "Starting " + kind + " job…";
	const options = { method: "POST" };
	if (kind === "models") options.json = {};
	return api(paths[kind], options).then(function (data) {
		const jobId = extractJobId(data);
		if (jobId) {
			state.activeJobId = jobId;
			$("setupStatus").textContent = "Started " + kind + " (" + shortId(jobId) + "). Live log below.";
		} else {
			$("setupStatus").textContent = "Started " + kind + ". Live log below.";
		}
		return loadJobs().then(function () {
			renderJobSelect();
			if (jobId) {
				$("logJobSelect").value = jobId;
				return loadJobLog(jobId);
			}
		}).then(function () {
			if (kind === "image") $("setupLogName").value = "build";
			return loadSetupLog();
		});
	}).catch(function (err) {
		setError("setupError", err.message);
		$("setupStatus").textContent = "";
	});
}

function uploadOneFile(file, statusNode, fillNode) {
	return new Promise(function (resolve, reject) {
		const xhr = new XMLHttpRequest();
		xhr.open("POST", "/api/cases/upload");
		xhr.withCredentials = true;
		xhr.setRequestHeader(CSRF_HEADER, "1");
		xhr.upload.onprogress = function (event) {
			if (!event.lengthComputable) return;
			const pct = Math.round((event.loaded / event.total) * 100);
			fillNode.style.width = pct + "%";
			statusNode.className = "upload-pct";
			statusNode.textContent = pct + "%";
		};
		xhr.onload = function () {
			if (xhr.status >= 200 && xhr.status < 300) {
				fillNode.style.width = "100%";
				statusNode.className = "upload-pct ok";
				statusNode.textContent = "done";
				resolve();
				return;
			}
			if (xhr.status === 401) {
				handleUnauthorized();
				reject(new Error("Session expired"));
				return;
			}
			let message = "HTTP " + xhr.status;
			try {
				const data = JSON.parse(xhr.responseText);
				if (data && typeof data.error === "string") message = data.error;
			} catch (err) {}
			fillNode.classList.add("bad");
			statusNode.className = "upload-pct bad";
			statusNode.textContent = "failed";
			reject(new Error(message));
		};
		xhr.onerror = function () {
			fillNode.classList.add("bad");
			statusNode.className = "upload-pct bad";
			statusNode.textContent = "failed";
			reject(new Error("network error"));
		};
		const form = new FormData();
		form.append("files", file, file.name);
		xhr.send(form);
	});
}

function uploadCases(fileList) {
	const files = Array.prototype.slice.call(fileList || []);
	if (!files.length) return Promise.resolve();
	setError("casesError", "");
	const list = $("uploadList");
	clear(list);
	const rows = files.map(function (file) {
		const row = make("div", "upload-item");
		const head = make("div", "upload-head");
		head.appendChild(make("span", "upload-name", file.name));
		const status = make("span", "upload-pct muted", "waiting");
		head.appendChild(status);
		const track = make("div", "upload-track");
		const fill = make("div", "upload-fill");
		track.appendChild(fill);
		row.appendChild(head);
		row.appendChild(track);
		list.appendChild(row);
		return { file: file, status: status, fill: fill };
	});
	$("casesStatus").textContent = "Uploading " + files.length + " file(s)…";
	let chain = Promise.resolve();
	rows.forEach(function (row) {
		chain = chain.then(function () {
			return uploadOneFile(row.file, row.status, row.fill);
		});
	});
	return chain
		.then(function () {
			$("casesStatus").textContent = "Scanning…";
			return api("/api/cases/rescan", { method: "POST" });
		})
		.then(function () {
			$("casesStatus").textContent = "Uploaded and scanned " + files.length + " file(s).";
			return loadCases();
		})
		.catch(function (err) {
			setError("casesError", err.message);
			$("casesStatus").textContent = "";
		})
		.then(function () {
			$("caseFiles").value = "";
		});
}

function rescanCases() {
	setError("casesError", "");
	$("casesStatus").textContent = "Rescanning…";
	return api("/api/cases/rescan", { method: "POST" }).then(function () {
		$("casesStatus").textContent = "Rescan complete.";
		return loadCases();
	}).catch(function (err) {
		setError("casesError", err.message);
		$("casesStatus").textContent = "";
	});
}

function startBenchmark() {
	const arms = selectedValues("armChoices", "armId");
	const cases = selectedValues("caseChoices", "caseId");
	const runs = parseInt($("runsPerCase").value, 10);
	if (!arms.length) {
		setError("benchmarkError", "Select at least one arm.");
		return Promise.resolve();
	}
	setError("benchmarkError", "");
	$("benchmarkStatus").textContent = "Starting benchmark…";
	const body = { arms: arms, runs: Number.isFinite(runs) && runs > 0 ? runs : 3 };
	if (cases.length) body.cases = cases;
	return api("/api/benchmark/start", { method: "POST", json: body }).then(function (data) {
		const jobId = extractJobId(data);
		state.activeJobId = jobId;
		$("benchmarkStatus").textContent = "Benchmark started" + (jobId ? " (" + shortId(jobId) + ")" : "") + ".";
		return loadJobs().then(function () {
			renderJobSelect();
			if (jobId) {
				$("logJobSelect").value = jobId;
				return loadJobLog(jobId);
			}
		});
	}).catch(function (err) {
		setError("benchmarkError", err.message);
		$("benchmarkStatus").textContent = "";
	});
}

function stopBenchmark() {
	setError("benchmarkError", "");
	return api("/api/benchmark/stop", { method: "POST" }).then(function () {
		$("benchmarkStatus").textContent = "Stop requested.";
	}).catch(function (err) {
		setError("benchmarkError", err.message);
	});
}

function logout() {
	api("/api/logout", { method: "POST" }).catch(function () {}).then(function () {
		showLogin();
	});
}

function onLogin(event) {
	event.preventDefault();
	const password = $("password").value;
	const button = $("loginForm").querySelector("button[type=submit]");
	setError("loginError", "");
	button.disabled = true;
	api("/api/login", { method: "POST", json: { password: password }, public: true }).then(function () {
		return showDashboard();
	}).catch(function (err) {
		setError("loginError", err.message);
	}).then(function () {
		button.disabled = false;
	});
}

function wireEvents() {
	$("loginForm").addEventListener("submit", onLogin);
	$("logoutBtn").addEventListener("click", logout);
	$("dismissCert").addEventListener("click", function () {
		$("certNotice").hidden = true;
	});
	$("refreshStatus").addEventListener("click", loadStatus);
	document.querySelectorAll("[data-setup]").forEach(function (button) {
		button.addEventListener("click", function () {
			const kind = button.dataset.setup;
			if (kind === "models" && !hfTokenSet()) {
				openHfTokenModal("models");
				return;
			}
			runSetup(kind);
		});
	});
	$("setHfToken").addEventListener("click", function () {
		openHfTokenModal(null);
	});
	$("hfTokenForm").addEventListener("submit", onHfTokenSubmit);
	$("hfTokenClose").addEventListener("click", closeHfTokenModal);
	$("hfTokenModal").addEventListener("click", function (event) {
		if (event.target === $("hfTokenModal")) closeHfTokenModal();
	});
	$("caseFiles").addEventListener("change", function (event) {
		uploadCases(event.target.files);
	});
	$("rescanCases").addEventListener("click", rescanCases);
	document.querySelectorAll("[data-check-all]").forEach(function (button) {
		button.addEventListener("click", function () {
			setAllChecks(button.dataset.checkAll, true);
		});
	});
	document.querySelectorAll("[data-check-none]").forEach(function (button) {
		button.addEventListener("click", function () {
			setAllChecks(button.dataset.checkNone, false);
		});
	});
	$("setupLogName").addEventListener("change", loadSetupLog);
	$("startBenchmark").addEventListener("click", startBenchmark);
	$("stopBenchmark").addEventListener("click", stopBenchmark);
	$("filterArm").addEventListener("change", function (event) {
		state.filters.arm = event.target.value;
		loadRuns();
		renderSummary();
	});
	$("filterCase").addEventListener("change", function (event) {
		state.filters.case = event.target.value;
		loadRuns();
		renderSummary();
	});
	$("logJobSelect").addEventListener("change", function (event) {
		loadJobLog(event.target.value);
	});
	$("clearLog").addEventListener("click", function () {
		clear($("logView"));
	});
	$("videoClose").addEventListener("click", closeVideo);
	$("videoModal").addEventListener("click", function (event) {
		if (event.target === $("videoModal")) closeVideo();
	});
	document.addEventListener("keydown", function (event) {
		if (event.key !== "Escape") return;
		if (!$("hfTokenModal").hidden) closeHfTokenModal();
		else if (!$("videoModal").hidden) closeVideo();
	});
}

function checkSession() {
	fetch("/api/session", { credentials: "same-origin" }).then(function (res) {
		return readJson(res).then(function (data) {
			if (res.ok && data && data.authenticated) return showDashboard();
			showLogin();
		});
	}).catch(function (err) {
		showLogin();
		setError("loginError", "Cannot reach server: " + err.message);
	});
}

function boot() {
	wireEvents();
	renderArmChoices();
	renderArmFilter();
	renderCaseChoices();
	renderCaseFilter();
	renderJobSelect();
	checkSession();
	setInterval(function () {
		if (state.authenticated && !state.connected) loadStatus();
	}, 15000);
	setInterval(function () {
		if (state.authenticated && jobIsRunning(state.activeJob)) renderProgress();
	}, 1000);
}

boot();
