// One user's admissions inside the window: the timestamp arrives with each check, so the window is measured on the clock the caller supplies.
export interface SubmissionWindow {
	admit(userId: number, at: number): boolean;
}

// A Tela link is an internet-facing credential and every admitted job can provision a billed GPU, so one user's submissions pass a sliding window; the two submission paths share one window because they enqueue the same job type.
export function createSubmissionWindow(limit: number, windowMs: number): SubmissionWindow {
	const admissionsByUser = new Map<number, number[]>();
	return {
		admit(userId, at) {
			const since = at - windowMs;
			const recent = (admissionsByUser.get(userId) ?? []).filter((entry) => entry > since);
			if (recent.length >= limit) {
				admissionsByUser.set(userId, recent);
				return false;
			}
			recent.push(at);
			admissionsByUser.set(userId, recent);
			return true;
		},
	};
}
