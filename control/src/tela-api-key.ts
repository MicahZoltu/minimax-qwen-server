import { ConfigurationError, type ConfigFileAccess } from "./config-files.ts";

// The engine API key is one credential per deployment: the engine is started with it and every adapter presents it over the tunnel, so it is deployment configuration rather than session state and an instance adopted after a control-plane restart stays reachable.
export interface TelaApiKey {
	// The key this deployment holds, or null when it holds none yet, so a caller deciding whether a running instance can still be used reads the stored answer rather than minting a key the engine never saw.
	telaApiKey(): string | null;
	// The key a launch starts the engine with: the held one, or a freshly minted one written to its file.
	ensureTelaApiKey(): string;
}

export interface TelaApiKeyOptions {
	path: string;
	files: ConfigFileAccess;
	randomKey: () => string;
}

const ENGINE_API_KEY_SHAPE = /^[0-9a-fA-F]{64}$/;

// The engine API key the deployment runs on has one shape, and the file reader and the migration that carries a legacy key across both ask this same rule, so a key one of them accepts is one the other writes and the next boot reads.
export function isEngineApiKey(value: string): boolean {
	return ENGINE_API_KEY_SHAPE.test(value);
}

// The file is read once at boot and written through on change, so deleting it rotates the key at the next boot: this process keeps its held key so a live instance stays reachable, and a launch that finds none mints one.
class StoredTelaApiKey implements TelaApiKey {
	private key: string | null;

	constructor(private readonly options: TelaApiKeyOptions) {
		const stored = options.files.readText(options.path);
		if (stored === null) {
			this.key = null;
			return;
		}
		// A key of the wrong shape is refused here rather than failing every engine request later, and the message names the file and the rule without echoing what it holds.
		const key = stored.trim();
		if (!isEngineApiKey(key)) {
			throw new ConfigurationError(`the engine API key at ${options.path} must be 64 hexadecimal characters`);
		}
		this.key = key;
	}

	telaApiKey(): string | null {
		return this.key;
	}

	ensureTelaApiKey(): string {
		if (this.key !== null) return this.key;
		const minted = this.options.randomKey();
		if (!isEngineApiKey(minted)) {
			throw new Error("the minted engine API key must be 64 hexadecimal characters");
		}
		this.options.files.writeTextAtomic(this.options.path, `${minted}\n`);
		this.key = minted;
		return minted;
	}
}

export function createTelaApiKey(options: TelaApiKeyOptions): TelaApiKey {
	return new StoredTelaApiKey(options);
}
