import { describe, expect, test } from "bun:test";
import { checkMassedToken, type CandidateTokenReads } from "../src/massed/token-check.ts";
import { MassedAuthError, MassedPermissionError, MassedTransportError } from "../src/massed/types.ts";

const CREDENTIAL = "user_uuid.candidate_api_key";

function reads(overrides: Partial<CandidateTokenReads> = {}): CandidateTokenReads {
	return {
		tokenValidation: async () => ({ valid: true, message: null }),
		sshKeyListing: async () => {},
		billing: async () => {},
		...overrides,
	};
}

describe("massed candidate token check", () => {
	test("passes a token the vendor accepts and both permission reads answer", async () => {
		expect(await checkMassedToken(reads(), CREDENTIAL)).toEqual([]);
	});

	test("names the token as rejected when the vendor's validation declines it, without running the permission reads", async () => {
		let permissionReads = 0;
		const failures = await checkMassedToken(
			reads({
				tokenValidation: async () => ({ valid: false, message: "Invalid Token" }),
				sshKeyListing: async () => {
					permissionReads += 1;
				},
				billing: async () => {
					permissionReads += 1;
				},
			}),
			CREDENTIAL,
		);

		expect(permissionReads).toBe(0);
		expect(failures).toHaveLength(1);
		expect(failures[0]?.check).toBe("token");
		expect(failures[0]?.detail).toContain("rejected the token");
		expect(failures[0]?.detail).toContain("Invalid Token");
	});

	test("reads a vendor 401 as a rejected token and a vendor 403 as a missing permission apart", async () => {
		const rejected = await checkMassedToken(
			reads({
				tokenValidation: async () => {
					throw new MassedAuthError(401, "unauthorized", `token ${CREDENTIAL} is not valid`);
				},
			}),
			CREDENTIAL,
		);
		const missingPermission = await checkMassedToken(
			reads({
				sshKeyListing: async () => {
					throw new MassedPermissionError(403, "forbidden", "insufficient scope");
				},
			}),
			CREDENTIAL,
		);

		expect(rejected).toHaveLength(1);
		expect(rejected[0]?.detail).toContain("rejected the token");
		expect(rejected[0]?.detail).not.toContain(CREDENTIAL);
		expect(missingPermission).toHaveLength(1);
		expect(missingPermission[0]?.detail).not.toContain("rejected the token");
		expect(missingPermission[0]?.detail).toContain("insufficient scope");
		expect(missingPermission[0]?.detail).not.toContain(CREDENTIAL);
	});

	test("reports each refused permission as its own check", async () => {
		const failures = await checkMassedToken(
			reads({
				sshKeyListing: async () => {
					throw new MassedPermissionError(403, "forbidden", "scope ssh-keys:read required");
				},
				billing: async () => {
					throw new MassedPermissionError(403, "forbidden", "scope billing:read required");
				},
			}),
			CREDENTIAL,
		);

		expect(failures.map((failure) => failure.check)).toEqual(["ssh-key", "billing"]);
		const sshKey = failures.find((failure) => failure.check === "ssh-key");
		const billing = failures.find((failure) => failure.check === "billing");
		expect(sshKey?.detail).toContain("SSH keys");
		expect(billing?.detail).toContain("View billing");
		expect(sshKey?.detail).toContain("scope ssh-keys:read required");
		expect(billing?.detail).toContain("scope billing:read required");
	});

	test("names a read that never answered as unable to run rather than as a missing permission", async () => {
		const failures = await checkMassedToken(
			reads({
				billing: async () => {
					throw new MassedTransportError(`connect ECONNREFUSED api_key=${CREDENTIAL}`);
				},
			}),
			CREDENTIAL,
		);

		expect(failures).toHaveLength(1);
		expect(failures[0]?.check).toBe("billing");
		expect(failures[0]?.detail).toContain("could not run");
		expect(failures[0]?.detail).not.toContain("View billing");
		expect(failures[0]?.detail).not.toContain(CREDENTIAL);
	});

	test("lets a programming error through rather than reporting it as a failed credential", async () => {
		await expect(
			checkMassedToken(
				reads({
					tokenValidation: async () => {
						throw new TypeError("a defect");
					},
				}),
				CREDENTIAL,
			),
		).rejects.toThrow("a defect");
	});
});
