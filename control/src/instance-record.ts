import { ConfigurationError, type ConfigFileAccess } from "./config-files.ts";
import { parseJsonText } from "./json.ts";
import type { InstanceRecord, InstanceStatus } from "./types.ts";

const INSTANCE_STATUSES: readonly InstanceStatus[] = [
	"launching",
	"booting",
	"ready",
	"tearing-down",
	"terminated",
	"error",
];

// What the instance record file holds: the facts that find the instance again after a restart and nothing else, so no credential and no work state ever reaches it.
export interface InstanceRecordDocument {
	uuid: string;
	name: string;
	status: InstanceStatus;
	launchedAt: string | null;
	priceCentsPerHour: number | null;
	productName: string;
}

export interface InstanceRecordStoreOptions {
	path: string;
	files: ConfigFileAccess;
	now: () => number;
}

// A deployment has one instance record: global concurrency is one, and the record file is the only means by which a control plane finds an instance it launched before a restart, so no listing of the vendor account stands in for it.
export interface InstanceRecordStore {
	// The record this process holds: what the file held when the store opened, or what this process last saved, and null for a deployment that has launched nothing.
	current(): InstanceRecord | null;
	// Writes the record through to the file, so the instance this record names can be found after a restart.
	save(record: InstanceRecord): void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireDocument(value: unknown): Record<string, unknown> {
	if (!isRecord(value)) throw new ConfigurationError("the instance record must be an object");
	return value;
}

function requireString(record: Record<string, unknown>, field: string): string {
	const value = record[field];
	if (typeof value !== "string" || value.length === 0) {
		throw new ConfigurationError(`instance record.${field} must be a non-empty string`);
	}
	return value;
}

// A value carrying whitespace or a control character is refused because the uuid is the host field of the instance's host-key pin, which is a known-hosts line, and the host-key alias every ssh connection to that instance carries, so such a uuid records a pin nothing can match; a leading `-` is read as an option where the uuid reaches a command line.
function requireUuid(record: Record<string, unknown>): string {
	const value = requireString(record, "uuid");
	if (value.startsWith("-") || /[\s\u0000-\u001f\u007f-\u009f]/.test(value)) {
		throw new ConfigurationError("instance record.uuid must not start with \"-\" or carry whitespace or a control character");
	}
	return value;
}

function requireNullableString(record: Record<string, unknown>, field: string): string | null {
	const value = record[field];
	if (value === null) return null;
	if (typeof value !== "string") throw new ConfigurationError(`instance record.${field} must be a string or null`);
	return value;
}

function requireNullableInteger(record: Record<string, unknown>, field: string): number | null {
	const value = record[field];
	if (value === null) return null;
	if (typeof value !== "number" || !Number.isInteger(value)) {
		throw new ConfigurationError(`instance record.${field} must be a whole number or null`);
	}
	return value;
}

function requireStatus(record: Record<string, unknown>): InstanceStatus {
	const value = record.status;
	for (const status of INSTANCE_STATUSES) {
		if (status === value) return status;
	}
	throw new ConfigurationError(`instance record.status must be one of ${INSTANCE_STATUSES.join(", ")}`);
}

// The file is the control plane's own, so a malformed one stops the boot with the reason rather than starting as a deployment that never launched anything: an instance nothing names keeps billing.
export function decodeInstanceRecordDocument(value: unknown): InstanceRecordDocument {
	const record = requireDocument(value);
	return {
		uuid: requireUuid(record),
		name: requireString(record, "name"),
		productName: requireString(record, "productName"),
		status: requireStatus(record),
		launchedAt: requireNullableString(record, "launchedAt"),
		priceCentsPerHour: requireNullableInteger(record, "priceCentsPerHour"),
	};
}

export function instanceRecordDocumentText(document: InstanceRecordDocument): string {
	return `${JSON.stringify(document, null, "\t")}\n`;
}

function documentOf(record: InstanceRecord): InstanceRecordDocument {
	return {
		uuid: record.uuid,
		name: record.name,
		productName: record.productName,
		status: record.status,
		launchedAt: record.launchedAt,
		priceCentsPerHour: record.priceCentsPerHour,
	};
}

// The file carries the launch's own facts, and everything else the record holds in memory is either the vendor's own answer, read again at boot, or work state the control plane is not required to keep across a restart.
// A record the previous process settled ready carries no ready window of its own: the file holds none and the previous process's window is not this boot's, so the window starts at the boot and the instance is not idle-eligible on the first watchdog tick.
function recordFromDocument(document: InstanceRecordDocument, now: string): InstanceRecord {
	return {
		uuid: document.uuid,
		name: document.name,
		productName: document.productName,
		region: "",
		imageId: 0,
		ip: null,
		sshUser: null,
		status: document.status,
		osBooted: false,
		active: false,
		degraded: false,
		priceCentsPerHour: document.priceCentsPerHour,
		launchWarning: null,
		launchedAt: document.launchedAt,
		readyAt: document.status === "ready" ? now : null,
		idleSince: null,
		terminatedAt: null,
		lastError: null,
		createdAt: document.launchedAt ?? now,
		updatedAt: now,
	};
}

interface LoadedRecord {
	record: InstanceRecord;
	// The text the record's own document serialises to, so a record written again without any of its six facts moving rewrites nothing.
	text: string;
}

// The record file is read once when the store opens, so a file that cannot be read or fails its validation stops the boot with the reason instead of being overwritten by the next write.
function loadRecord(options: InstanceRecordStoreOptions): LoadedRecord | null {
	const text = options.files.readText(options.path);
	if (text === null) return null;
	const parsed = parseJsonText(text);
	if (parsed.kind === "not-json") {
		// The parser's own message quotes the text it failed on, so the fault is named without echoing it.
		throw new ConfigurationError(`the instance record at ${options.path} is not valid JSON`);
	}
	const document = decodeInstanceRecordDocument(parsed.value);
	return {
		record: recordFromDocument(document, new Date(options.now()).toISOString()),
		text: instanceRecordDocumentText(document),
	};
}

export function createInstanceRecordStore(options: InstanceRecordStoreOptions): InstanceRecordStore {
	const loaded = loadRecord(options);
	let record = loaded === null ? null : loaded.record;
	let written = loaded === null ? null : loaded.text;
	return {
		current() {
			return record === null ? null : { ...record };
		},
		save(next) {
			if (next.uuid.length === 0) {
				throw new ConfigurationError("the instance record file names an instance, so a record without a uuid cannot be written");
			}
			// The idle stamp and every vendor read write the record again without moving any of the six facts the file carries, so the file is written only when the launch record itself changed.
			const text = instanceRecordDocumentText(documentOf(next));
			if (text !== written) {
				options.files.writeTextAtomic(options.path, text);
				written = text;
			}
			record = { ...next };
		},
	};
}
