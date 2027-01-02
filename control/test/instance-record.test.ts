import { describe, expect, test } from "bun:test";
import { createInstanceRecordStore } from "../src/instance-record.ts";
import { makeConfigFiles, makeInstanceRecord, makePaths } from "./fakes.ts";

const RECORD_PATH = makePaths("/control-test").instancePath;
const BOOT_MS = Date.UTC(2026, 0, 2, 0, 0, 0);

function storedDocument(files: Map<string, string>): unknown {
	const text = files.get(RECORD_PATH);
	if (text === undefined) throw new Error("no instance record was written");
	return JSON.parse(text);
}

describe("instance record store", () => {
	test("answers no record for a deployment that has launched nothing", () => {
		const store = createInstanceRecordStore({ path: RECORD_PATH, files: makeConfigFiles(), now: () => BOOT_MS });

		expect(store.current()).toBeNull();
	});

	// The file is what a restarted control plane finds its instance through, so the launch's own facts are what it carries: no credential, and no work state a restart is not required to keep.
	test("writes the launch record through and reads back what the file carries", () => {
		const files = makeConfigFiles();
		const store = createInstanceRecordStore({ path: RECORD_PATH, files, now: () => BOOT_MS });

		store.save(makeInstanceRecord({ priceCentsPerHour: 219, productName: "gpu_1x_pro_6000_blackwell_low_storage" }));

		expect(storedDocument(files.files)).toEqual({
			uuid: "uuid-1",
			name: "tela-control-test",
			productName: "gpu_1x_pro_6000_blackwell_low_storage",
			status: "ready",
			launchedAt: "2026-01-01T00:00:00.000Z",
			priceCentsPerHour: 219,
		});
		const booted = createInstanceRecordStore({ path: RECORD_PATH, files, now: () => BOOT_MS }).current();
		expect(booted?.uuid).toBe("uuid-1");
		expect(booted?.productName).toBe("gpu_1x_pro_6000_blackwell_low_storage");
		expect(booted?.priceCentsPerHour).toBe(219);
		expect(booted?.launchedAt).toBe("2026-01-01T00:00:00.000Z");
		// The vendor-reported details a record holds in memory are read again from the vendor at boot, so the restored record claims none of them.
		expect(booted?.ip).toBeNull();
		expect(booted?.sshUser).toBeNull();
		expect(booted?.active).toBe(false);
	});

	// The file carries no ready time, and the window the previous process ran is not this boot's, so an instance settled ready is not idle-eligible on the first watchdog tick after a restart.
	test("starts the idle window of a ready record at the boot, and gives no ready time to any other status", () => {
		const readyFiles = makeConfigFiles();
		createInstanceRecordStore({ path: RECORD_PATH, files: readyFiles, now: () => BOOT_MS }).save(
			makeInstanceRecord({ status: "ready", readyAt: "2026-01-01T00:05:00.000Z" }),
		);
		const bootedReady = createInstanceRecordStore({
			path: RECORD_PATH,
			files: readyFiles,
			now: () => BOOT_MS,
		}).current();
		expect(bootedReady?.readyAt).toBe(new Date(BOOT_MS).toISOString());

		const bootingFiles = makeConfigFiles();
		createInstanceRecordStore({ path: RECORD_PATH, files: bootingFiles, now: () => BOOT_MS }).save(
			makeInstanceRecord({ status: "booting", readyAt: "2026-01-01T00:05:00.000Z" }),
		);
		const bootedBooting = createInstanceRecordStore({
			path: RECORD_PATH,
			files: bootingFiles,
			now: () => BOOT_MS,
		}).current();
		expect(bootedBooting?.readyAt).toBeNull();
	});

	// A record file that cannot be bound stops the boot with the reason naming the file, because starting without it would leave an instance nothing can name.
	test("refuses a record file that fails its validation, naming the file and the fault", () => {
		const invalid = makeConfigFiles();
		invalid.files.set(RECORD_PATH, JSON.stringify({ uuid: "uuid-1", name: "tela-control-test" }));

		expect(() => createInstanceRecordStore({ path: RECORD_PATH, files: invalid, now: () => BOOT_MS })).toThrow(
			/instance record\.productName/,
		);

		const notJson = makeConfigFiles();
		notJson.files.set(RECORD_PATH, "{not json");
		expect(() => createInstanceRecordStore({ path: RECORD_PATH, files: notJson, now: () => BOOT_MS })).toThrow(
			RECORD_PATH,
		);
	});

	// The uuid is the host field of the instance's host-key pin and the host-key alias every connection carries, so a file whose uuid no pin could match stops the boot rather than leaving the vendor instance named by nothing.
	test("refuses a record whose uuid no host-key pin could name", () => {
		for (const uuid of ["uuid 1", "uuid-1\n", "-uuid-1"]) {
			const files = makeConfigFiles();
			files.files.set(
				RECORD_PATH,
				JSON.stringify({ uuid, name: "n", productName: "p", status: "ready", launchedAt: null, priceCentsPerHour: null }),
			);

			expect(() => createInstanceRecordStore({ path: RECORD_PATH, files, now: () => BOOT_MS })).toThrow(
				/instance record\.uuid/,
			);
		}
	});

	// A record written again without any of its six facts moving — the watchdog's idle stamp does exactly that every 30 s — leaves the file alone.
	test("writes the file only when the launch record itself changes", () => {
		const files = makeConfigFiles();
		const store = createInstanceRecordStore({ path: RECORD_PATH, files, now: () => BOOT_MS });

		store.save(makeInstanceRecord());
		store.save(makeInstanceRecord({ idleSince: "2026-01-01T00:10:00.000Z", updatedAt: "2026-01-01T00:10:00.000Z" }));
		expect(files.writes).toBe(1);

		store.save(makeInstanceRecord({ status: "tearing-down" }));
		expect(files.writes).toBe(2);
		expect(store.current()?.status).toBe("tearing-down");
	});

	// The file names the instance a restart has to find, so a record that names no instance is not written at all.
	test("refuses to write a record without an instance uuid", () => {
		const files = makeConfigFiles();
		const store = createInstanceRecordStore({ path: RECORD_PATH, files, now: () => BOOT_MS });

		expect(() => store.save(makeInstanceRecord({ uuid: "" }))).toThrow(/uuid/);
		expect(files.files.has(RECORD_PATH)).toBe(false);
	});
});
