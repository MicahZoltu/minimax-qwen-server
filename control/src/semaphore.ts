export class Semaphore {
	private active = 0;
	private readonly waiters: (() => void)[] = [];

	constructor(private readonly limit: number) {}

	get activeCount(): number {
		return this.active;
	}

	tryAcquire(): boolean {
		if (this.active >= this.limit) return false;
		this.active += 1;
		return true;
	}

	async acquire(): Promise<void> {
		while (this.active >= this.limit) {
			await new Promise<void>((resolve) => this.waiters.push(resolve));
		}
		this.active += 1;
	}

	release(): void {
		if (this.active > 0) this.active -= 1;
		const next = this.waiters.shift();
		if (next !== undefined) next();
	}
}
