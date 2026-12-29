import { createHash, randomBytes, randomUUID } from "node:crypto";
import { link, mkdir, open, readFile, rename, stat, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import type { KeyAccess } from "../config.js";
import { TENANT_ID_PATTERN } from "../utils/tenant.js";

/** One record of the file: a key, kept only as hashes. */
export interface StoredKeyRecord {
	id: string;
	name: string;
	hash: string;
	/** While a rotation is pending, the hash of the key it replaces. */
	previous_hash?: string;
	tenants: string[];
	access: KeyAccess;
	created_at: string;
}

/** A record for listing: no hashes, and whether a rotation is pending. */
export interface KeyRecordView {
	id: string;
	name: string;
	tenants: string[];
	access: KeyAccess;
	created_at: string;
	rotating: boolean;
}

/** A record as a view for listing: no hashes, and whether a rotation is pending. The `fullrag`
 * command and the panel list from this one mapping, so the two never differ. */
export function keyRecordView(record: StoredKeyRecord): KeyRecordView {
	return {
		id: record.id,
		name: record.name,
		tenants: record.tenants,
		access: record.access,
		created_at: record.created_at,
		rotating: record.previous_hash !== undefined,
	};
}

/** What a create is asked for; the id, the hashes and the date the store makes itself. */
export interface NewKeyRequest {
	name: string;
	tenants: string[];
	access: KeyAccess;
}

/**
 * What one migrated key is asked for: the name, the hash of the key — never the key itself,
 * which stays with the caller — the tenants and the access. The id and the date the store makes
 * itself. Used by the `fullrag keys migrate` command, which moves the keys of API_KEYS in.
 */
export interface MigrateKeyRequest {
	name: string;
	hash: string;
	tenants: string[];
	access: KeyAccess;
}

export type KeyStoreErrorCode =
	| "name_taken"
	| "hash_taken"
	| "not_found"
	| "rotation_pending"
	| "not_rotating"
	| "locked"
	| "invalid_file"
	| "unreadable_file";

/** The failures the store expects, with a code; anything else is a bug. */
export class KeyStoreError extends Error {
	constructor(
		readonly code: KeyStoreErrorCode,
		message: string,
	) {
		super(message);
		this.name = "KeyStoreError";
	}
}

const notFound = (name: string) => new KeyStoreError("not_found", `No key named "${name}".`);

/**
 * What the undo of a create or a rotation did. The undo acts on what the call created — the
 * hashes say it — never on the name alone: a record that is no longer the one created, because
 * another change owns it now, is left alone.
 */
export interface UndoOutcome {
	/** The names the undo acted on: the keys revoked, or the rotation cancelled. */
	done: string[];
	/** The names left alone: the record is no longer the one the call created. */
	leftAlone: string[];
}

/**
 * A new key: `frag_` plus 32 random bytes in base64url. Unsalted SHA-256 is enough to keep it:
 * the key has 256 random bits, so a lookup would have to try 2^256 keys.
 */
export function newKey(): string {
	return `frag_${randomBytes(32).toString("base64url")}`;
}

/** The SHA-256 of a key in hex: what the file keeps, never the key itself. */
export function hashKey(key: string): string {
	return createHash("sha256").update(key).digest("hex");
}

const tenant = z.string().regex(TENANT_ID_PATTERN, "must be a valid tenant id");
const hash = z.string().regex(/^[0-9a-f]{64}$/, "must be a SHA-256 hex digest");

const keyEntry = z.strictObject({
	id: z.uuid("must be a UUID"),
	name: tenant,
	hash,
	previous_hash: hash.optional(),
	tenants: z.array(tenant).min(1, "must list at least one tenant"),
	access: z.enum(["read", "write"], 'must be "read" or "write"'),
	created_at: z.iso.datetime("must be an ISO 8601 date"),
});

const keysFile = z
	.strictObject({
		version: z.literal(1, "must be 1"),
		keys: z.array(keyEntry),
	})
	.superRefine((file, ctx) => {
		// Duplicated names, ids or hashes are invalid: they would make a key ambiguous. Each
		// kind is compared with its own kind — a name equal to another key's id is fine — and
		// the hashes are compared together, current and previous, so no rotation can point at
		// another key's hash.
		const seenNames = new Map<string, { what: string; at: number }>();
		const seenIds = new Map<string, { what: string; at: number }>();
		const seenHashes = new Map<string, { what: string; at: number }>();
		const note = (
			seen: Map<string, { what: string; at: number }>,
			value: string,
			what: string,
			index: number,
		) => {
			const first = seen.get(value);
			if (first !== undefined) {
				ctx.addIssue({
					code: "custom",
					path: ["keys", index],
					message: `repeats the ${first.what} of entry ${first.at + 1}`,
				});
				return;
			}
			seen.set(value, { what, at: index });
		};
		file.keys.forEach((entry, index) => {
			note(seenNames, entry.name, "name", index);
			note(seenIds, entry.id, "id", index);
			note(seenHashes, entry.hash, "hash", index);
			if (entry.previous_hash !== undefined)
				note(seenHashes, entry.previous_hash, "previous hash", index);
		});
	});

/**
 * The detail of a validation error: the position of the entry, never a value, because the
 * messages end up in logs. Zod custom messages name the rule, not what was read.
 */
function zodDetail(error: z.ZodError): string {
	return error.issues
		.map((issue) => {
			const [root, index] = issue.path;
			if (root === "keys" && typeof index === "number") {
				const field = issue.path.length > 2 ? ` (${issue.path.slice(2).join(".")})` : "";
				return `entry ${index + 1}${field}: ${issue.message}`;
			}
			return `${issue.path.length === 0 ? "file" : issue.path.join(".")}: ${issue.message}`;
		})
		.join("; ");
}

const isErrno = (error: unknown, code: string): boolean =>
	typeof error === "object" && error !== null && (error as NodeJS.ErrnoException).code === code;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** How long a change waits for the lock before giving up, and when a held lock is stale. */
const LOCK_RETRY_MS = 5_000;
const LOCK_STALE_MS = 30_000;
const LOCK_POLL_MS = 50;

/** How long the cache waits between two checks of the file. */
const REFRESH_MS = 1_000;

/**
 * The API keys kept as hashes in a file, and the only writer of it. The service reads them
 * through `KeyFileCache`; the command changes them. Every change takes a lock, reads the file
 * again and writes a temp file renamed over the file, so concurrent changes lose nothing, a
 * failed write leaves the previous file intact and an invalid file is never overwritten.
 */
export class KeyStore {
	constructor(readonly file: string) {}

	/**
	 * Reads and validates the file. A missing file means no keys; anything else wrong throws a
	 * `KeyStoreError` that names the file and the position of the entry, never a hash.
	 */
	async load(): Promise<StoredKeyRecord[]> {
		let text: string;
		try {
			text = await readFile(this.file, "utf8");
		} catch (error) {
			if (isErrno(error, "ENOENT")) return [];
			// A read failure (EMFILE, EIO, a permission) is not an invalid file: the file may
			// be perfectly valid, and a revoked key must stop as soon as the read works again.
			// The code tells the two apart.
			throw new KeyStoreError("unreadable_file", `The keys file ${this.file} cannot be read.`);
		}
		let parsed: unknown;
		try {
			parsed = JSON.parse(text);
		} catch {
			// The message of JSON.parse shows a piece of the file, and a piece may hold a hash.
			throw new KeyStoreError("invalid_file", `Invalid keys file ${this.file}: not valid JSON.`);
		}
		const result = keysFile.safeParse(parsed);
		if (!result.success) {
			throw new KeyStoreError(
				"invalid_file",
				`Invalid keys file ${this.file}: ${zodDetail(result.error)}`,
			);
		}
		return result.data.keys;
	}

	/** The records for listing: no hashes, and whether a rotation is pending. */
	async list(): Promise<KeyRecordView[]> {
		const records = await this.load();
		return records.map(keyRecordView);
	}

	/**
	 * Creates all or none in one write, and returns the keys in clear, once: the file keeps
	 * only their hashes.
	 */
	async create(requests: NewKeyRequest[]): Promise<Array<{ name: string; key: string }>> {
		return this.change((records) => {
			const names = new Set(records.map((record) => record.name));
			const added: StoredKeyRecord[] = [];
			const created: Array<{ name: string; key: string }> = [];
			for (const request of requests) {
				const key = newKey();
				const entry = parseNewEntry(request, key);
				if (names.has(entry.name)) {
					throw new KeyStoreError("name_taken", `The name "${entry.name}" is already taken.`);
				}
				names.add(entry.name);
				added.push(entry);
				created.push({ name: entry.name, key });
			}
			return { records: [...records, ...added], value: created };
		});
	}

	/**
	 * Moves keys into the file in ONE change: all of them, or none — the `fullrag keys migrate`
	 * command, which brings in the keys of API_KEYS. It takes the hash of each key, never the
	 * key: the clear key stays with the caller, for as short as possible. The entries are
	 * validated the way a create validates its requests; a name taken, or a hash already in the
	 * file — the current hash or the previous one of any record — is an error, checked again
	 * under the lock, with the file read again, so a concurrent change cannot slip one in.
	 */
	async migrateKeys(requests: MigrateKeyRequest[]): Promise<void> {
		await this.change((records) => {
			const names = new Set(records.map((record) => record.name));
			const hashes = new Set<string>();
			for (const record of records) {
				hashes.add(record.hash);
				if (record.previous_hash !== undefined) hashes.add(record.previous_hash);
			}
			const added: StoredKeyRecord[] = [];
			for (const request of requests) {
				const entry = parseMigratedEntry(request);
				if (names.has(entry.name)) {
					throw new KeyStoreError("name_taken", `The name "${entry.name}" is already taken.`);
				}
				// The key is stored once: the same hash under another name would be ambiguous,
				// and the message names neither the hash nor the key — only that it is there.
				if (hashes.has(entry.hash)) {
					throw new KeyStoreError(
						"hash_taken",
						"The key is already in the file, under another name.",
					);
				}
				names.add(entry.name);
				hashes.add(entry.hash);
				added.push(entry);
			}
			return { records: [...records, ...added], value: undefined };
		});
	}

	/**
	 * Rotates a key: the new hash takes the place of the old, which becomes `previous_hash`
	 * and keeps working until the rotation is finished. Refuses while one is pending.
	 */
	async rotate(name: string): Promise<{ name: string; key: string }> {
		return this.change((records) => {
			const record = records.find((candidate) => candidate.name === name);
			if (record === undefined) throw notFound(name);
			if (record.previous_hash !== undefined) {
				throw new KeyStoreError(
					"rotation_pending",
					`The key "${name}" already has a rotation pending; finish it with \`fullrag keys rotate ${name} --finish\` once the application uses the new value, or cancel it with \`fullrag keys rotate ${name} --cancel\`.`,
				);
			}
			const key = newKey();
			const next = records.map((candidate) =>
				candidate === record
					? { ...candidate, previous_hash: candidate.hash, hash: hashKey(key) }
					: candidate,
			);
			return { records: next, value: { name, key } };
		});
	}

	/** Ends a rotation: the old hash stops working. */
	async finishRotation(name: string): Promise<void> {
		await this.change((records) => {
			const record = records.find((candidate) => candidate.name === name);
			if (record === undefined) throw notFound(name);
			if (record.previous_hash === undefined) {
				throw new KeyStoreError("not_rotating", `The key "${name}" has no rotation pending.`);
			}
			const next = records.map((candidate) => {
				if (candidate !== record) return candidate;
				const finished: StoredKeyRecord = {
					id: candidate.id,
					name: candidate.name,
					hash: candidate.hash,
					tenants: candidate.tenants,
					access: candidate.access,
					created_at: candidate.created_at,
				};
				return finished;
			});
			return { records: next, value: undefined };
		});
	}

	/**
	 * Cancels a pending rotation: the previous hash takes the place of the new one, so the new
	 * value stops working and the old one goes on alone. The way out when a rotated key was
	 * lost, and the undo of a rotation whose new value could not be delivered.
	 */
	async cancelRotation(name: string): Promise<void> {
		await this.change((records) => {
			const record = records.find((candidate) => candidate.name === name);
			if (record === undefined) throw notFound(name);
			const previous = record.previous_hash;
			if (previous === undefined) {
				throw new KeyStoreError("not_rotating", `The key "${name}" has no rotation pending.`);
			}
			const next = records.map((candidate) =>
				candidate === record ? withoutRotation(record) : candidate,
			);
			return { records: next, value: undefined };
		});
	}

	/** Removes the record: the key stops working. */
	async revoke(name: string): Promise<void> {
		await this.change((records) => {
			const record = records.find((candidate) => candidate.name === name);
			if (record === undefined) throw notFound(name);
			return {
				records: records.filter((candidate) => candidate !== record),
				value: undefined,
			};
		});
	}

	/**
	 * The undo of a create, in ONE change: removes the records whose name AND hash are the ones
	 * this call created — a pair is revoked together, never half of it. A record that is no
	 * longer the one created (the name belongs to another key now) is left alone: revoking it
	 * would destroy a key this call did not make. The hash is compared inside the program; it
	 * is never printed.
	 */
	async revokeCreated(
		expected: ReadonlyArray<{ name: string; hash: string }>,
	): Promise<UndoOutcome> {
		return this.change((records) => {
			let next = records;
			const done: string[] = [];
			const leftAlone: string[] = [];
			for (const { name, hash } of expected) {
				const record = next.find((candidate) => candidate.name === name);
				if (record !== undefined && record.hash === hash) {
					next = next.filter((candidate) => candidate !== record);
					done.push(name);
				} else {
					leftAlone.push(name);
				}
			}
			return { records: next, value: { done, leftAlone } };
		});
	}

	/**
	 * The undo of a rotation: cancels the rotation only while the record is still the one the
	 * rotation started — the same new hash, a rotation pending. A record that is no longer the
	 * one started (the rotation was finished or cancelled, or the name given to another key) is
	 * left alone: cancelling it would undo a change this call did not make. The hash is
	 * compared inside the program; it is never printed.
	 */
	async undoRotation(name: string, expectedHash: string): Promise<UndoOutcome> {
		return this.change((records) => {
			const record = records.find((candidate) => candidate.name === name);
			if (
				record === undefined ||
				record.hash !== expectedHash ||
				record.previous_hash === undefined
			) {
				return { records, value: { done: [] as string[], leftAlone: [name] } };
			}
			const next = records.map((candidate) =>
				candidate === record ? withoutRotation(record) : candidate,
			);
			return { records: next, value: { done: [name], leftAlone: [] as string[] } };
		});
	}

	/**
	 * Replaces the whole file with content validated like a load — the `keys import` of a
	 * backup. Unlike every change it does not read the file it replaces: restoring a backup is
	 * the way to fix a file the store would refuse to read. It writes with the lock and the
	 * rename of every change, so the replacement is atomic, and returns how many keys it holds.
	 */
	async importText(text: string): Promise<number> {
		let parsed: unknown;
		try {
			parsed = JSON.parse(text);
		} catch {
			// The message of JSON.parse shows a piece of the file, and a piece may hold a hash.
			throw new KeyStoreError("invalid_file", "The keys to import are not valid JSON.");
		}
		const result = keysFile.safeParse(parsed);
		if (!result.success) {
			throw new KeyStoreError(
				"invalid_file",
				`The keys to import are not valid: ${zodDetail(result.error)}`,
			);
		}
		const keys = result.data.keys;
		await this.withLock(async (token) => {
			await this.write(keys, token);
		});
		return keys.length;
	}

	/**
	 * Every change takes the lock, reads the file again — an invalid file is never overwritten —
	 * changes it and writes it.
	 */
	private async change<T>(
		action: (records: StoredKeyRecord[]) => { records: StoredKeyRecord[]; value: T },
	): Promise<T> {
		return this.withLock(async (token) => {
			const records = await this.load();
			const { records: next, value } = action(records);
			await this.write(next, token);
			return value;
		});
	}

	/**
	 * Writes the file as a temp file with mode 0600, fsyncs it and renames it over the file: a
	 * reader never sees half a file, and a failed write leaves the previous file intact. The
	 * rename commits the change only while the lock still holds this change's token: if the
	 * lock was taken over as stale while the change ran, another writer may have committed too,
	 * and this rename would lose its work.
	 */
	private async write(records: StoredKeyRecord[], token: string): Promise<void> {
		// The whole content is validated before writing: the store must never write a file it
		// would refuse to read, like one with a duplicated name, id or hash. The callers
		// check most of it already; this is the last gate, and it is the same rules.
		const check = keysFile.safeParse({ version: 1, keys: records });
		if (!check.success) {
			throw new Error(`The keys to write are not valid: ${zodDetail(check.error)}`);
		}
		const content = `${JSON.stringify({ version: 1, keys: records }, null, "\t")}\n`;
		const tmp = `${this.file}.${randomBytes(8).toString("hex")}.tmp`;
		try {
			const handle = await open(tmp, "wx", 0o600);
			try {
				await handle.writeFile(content, "utf8");
				// The rename is only safe once the bytes are on disk.
				await handle.sync();
			} finally {
				await handle.close();
			}
			if ((await lockToken(`${this.file}.lock`)) !== token) {
				throw new KeyStoreError(
					"locked",
					`The keys file ${this.file} is locked by another change.`,
				);
			}
			await rename(tmp, this.file);
		} catch (error) {
			await unlink(tmp).catch(() => {});
			throw error;
		}
	}

	/**
	 * Runs the action holding the lock of the file, created with the flag `wx` and retried for
	 * up to 5 s; a lock older than 30 s belongs to a change that died holding it, and is taken
	 * over by renaming it to a unique name. The takeover checks the token: the lock is removed
	 * only while the token read before the rename is still the one of the renamed file — a lock
	 * created in between belongs to a change that is working, and is put back with `link`,
	 * which fails instead of replacing a lock that exists again. The lock holds a random token:
	 * the change commits only while the token is still there, and removes the lock only when it
	 * is still its own. Released in `finally`, so a failed change cannot lock the file.
	 */
	private async withLock<T>(action: (token: string) => Promise<T>): Promise<T> {
		const lock = `${this.file}.lock`;
		// The folder may not exist yet (the default is data/keys.json); the file is made below.
		await mkdir(dirname(this.file), { recursive: true });
		const deadline = performance.now() + LOCK_RETRY_MS;
		for (;;) {
			const token = randomBytes(8).toString("hex");
			try {
				const handle = await open(lock, "wx");
				try {
					await handle.writeFile(token, "utf8");
				} finally {
					await handle.close();
				}
			} catch (error) {
				if (!isErrno(error, "EEXIST")) throw error;
				// The token of the lock, read before the age: the takeover below removes the
				// lock only while this token is still the one at it.
				const seen = await lockToken(lock);
				const age = await lockAge(lock);
				if (seen !== null && age !== null && age > LOCK_STALE_MS) {
					const taken = `${lock}.${randomBytes(8).toString("hex")}`;
					try {
						await rename(lock, taken);
					} catch (takeover) {
						// The rename found the lock gone already: another taker took it first.
						if (!isErrno(takeover, "ENOENT")) throw takeover;
						continue;
					}
					// The renamed file is the lock seen above only while the token is the one
					// read: another lock means a change created one in between, and taking it
					// over would let a third change in beside it. Put it back with `link` —
					// which fails instead of replacing a lock that exists again — and go on
					// waiting. The taken name goes either way, and the folder stays clean.
					if ((await lockToken(taken)) !== seen) {
						try {
							await link(taken, lock);
							await unlink(taken);
						} catch {
							// The put-back failed: the one taken cannot go back. It is gone
							// with its change failing on the token check.
							await unlink(taken).catch(() => {});
						}
						continue;
					}
					await unlink(taken).catch(() => {});
					continue;
				}
				if (performance.now() >= deadline) {
					throw new KeyStoreError(
						"locked",
						`The keys file ${this.file} is locked by another change.`,
					);
				}
				await sleep(LOCK_POLL_MS);
				continue;
			}
			try {
				return await action(token);
			} finally {
				// A failure to close or to remove the lock must not replace the result of the
				// action: the change was saved, and the caller must get it, not an error about
				// the lock. The lock may also be gone already, taken over as stale.
				await releaseLock(lock, token);
			}
		}
	}
}

/**
 * Removes the lock only while it is still the one this change holds: the token says so. A lock
 * taken over while the change ran belongs to the taker, and removing it would let a third
 * change in while the taker works.
 */
async function releaseLock(lock: string, token: string): Promise<void> {
	try {
		if ((await readFile(lock, "utf8")).trim() !== token) return;
		await unlink(lock);
	} catch {
		// The lock is gone already, or cannot be read: there is nothing to remove.
	}
}

/** The token of the lock, or null when the lock is gone or cannot be read. */
async function lockToken(lock: string): Promise<string | null> {
	try {
		return (await readFile(lock, "utf8")).trim();
	} catch {
		return null;
	}
}

/** How long the lock file has existed, or null if it is already gone. */
async function lockAge(lock: string): Promise<number | null> {
	try {
		const info = await stat(lock);
		return Date.now() - info.mtimeMs;
	} catch {
		return null;
	}
}

/** A record whose pending rotation is cancelled: the previous hash takes the place of the
 * new one, alone. */
function withoutRotation(record: StoredKeyRecord): StoredKeyRecord {
	return {
		id: record.id,
		name: record.name,
		hash: record.previous_hash ?? record.hash,
		tenants: record.tenants,
		access: record.access,
		created_at: record.created_at,
	};
}

/** The record of a new key; the input is validated the same way the file is. */
function parseNewEntry(request: NewKeyRequest, key: string): StoredKeyRecord {
	const result = keyEntry.safeParse({
		id: randomUUID(),
		name: request.name,
		hash: hashKey(key),
		tenants: request.tenants,
		access: request.access,
		created_at: new Date().toISOString(),
	});
	if (!result.success) {
		// The caller gave a bad name, tenant or access: a plain error, like the config gives.
		throw new Error(`The new key is not valid: ${zodDetail(result.error)}`);
	}
	return result.data;
}

/** The record of a migrated key: the hash is the one given — never the key, which the store
 * never sees — and the input is validated the way a create validates its request. The detail of
 * a failure names the rule, never a value, so a hash cannot reach a message. */
function parseMigratedEntry(request: MigrateKeyRequest): StoredKeyRecord {
	const result = keyEntry.safeParse({
		id: randomUUID(),
		name: request.name,
		hash: request.hash,
		tenants: request.tenants,
		access: request.access,
		created_at: new Date().toISOString(),
	});
	if (!result.success) {
		throw new Error(`The key to migrate is not valid: ${zodDetail(result.error)}`);
	}
	return result.data;
}

/** What the cache needs of the service's logger: one error per change of the file. */
export interface KeyStoreLog {
	error(objects: object, message: string): void;
}

interface FileStamp {
	inode: number;
	mtimeMs: number;
	size: number;
}

const sameStamp = (a: FileStamp | null, b: FileStamp | null): boolean =>
	a !== null && b !== null && a.inode === b.inode && a.mtimeMs === b.mtimeMs && a.size === b.size;

/**
 * The stored keys in memory, kept in step with the file without a restart. The identify hook
 * calls `refresh()` before every comparison: at most one `stat` per second, and a load when the
 * file changed. Requests that arrive while a refresh runs wait for the same promise. A file
 * that disappeared means no keys; an invalid one keeps the last good keys until the file
 * changes, and one that cannot be read is read again at the next refresh, so a revoked key
 * stops as soon as the read works. Each failure is logged once, never one per request. No
 * timers and no fs.watch.
 */
export class KeyFileCache {
	private records: StoredKeyRecord[];
	/** The stamp of the file the records came from, or the last one an error was reported for. */
	private processed: FileStamp | null = null;
	/** Negative, so the first refresh is due even seconds after the process started. */
	private lastCheck = -REFRESH_MS;
	private pending: Promise<void> | null = null;
	private statFailed = false;
	/** True while the file cannot be read, so the error is logged once per run of failures. */
	private loadFailed = false;

	constructor(
		private readonly store: KeyStore,
		private readonly log: KeyStoreLog,
		initial: StoredKeyRecord[] = [],
	) {
		this.records = initial;
	}

	/** The keys as of the last refresh. */
	get keys(): readonly StoredKeyRecord[] {
		return this.records;
	}

	async refresh(): Promise<void> {
		// A refresh already running answers every request that arrives while it runs.
		if (this.pending !== null) return this.pending;
		// performance.now() is monotonic: with the clock, a clock moved back would delay the
		// check, and with it the revocation of a key.
		if (performance.now() - this.lastCheck < REFRESH_MS) return;
		this.lastCheck = performance.now();
		this.pending = this.update().finally(() => {
			this.pending = null;
		});
		return this.pending;
	}

	private async update(): Promise<void> {
		let stamp: FileStamp;
		try {
			const info = await stat(this.store.file);
			stamp = { inode: Number(info.ino), mtimeMs: info.mtimeMs, size: info.size };
			this.statFailed = false;
		} catch (error) {
			if (isErrno(error, "ENOENT")) {
				// The file disappeared: there are no stored keys.
				this.records = [];
				this.processed = null;
				return;
			}
			// Unreadable: the last good keys stay, and one error per change, not per request.
			if (!this.statFailed) {
				this.statFailed = true;
				this.log.error(
					{ file: this.store.file },
					"The keys file could not be read; the service keeps the keys it has.",
				);
			}
			return;
		}
		if (sameStamp(this.processed, stamp)) return;
		try {
			this.records = await this.store.load();
			this.processed = stamp;
			this.loadFailed = false;
		} catch (error) {
			if (error instanceof KeyStoreError && error.code === "unreadable_file") {
				// A read failure is not an invalid file: the stamp is NOT processed, so the
				// next refresh reads again — a revoked key must stop as soon as the read
				// works. One error per run of failures, not one per request.
				if (!this.loadFailed) {
					this.loadFailed = true;
					this.log.error(
						{ file: this.store.file },
						"The keys file could not be read; the service keeps the keys it has.",
					);
				}
				return;
			}
			// Invalid: the last good keys stay. The stamp counts as processed, so the error is
			// logged once per change of the file, not once per request.
			this.processed = stamp;
			this.loadFailed = false;
			this.log.error(
				{ file: this.store.file },
				"The keys file is invalid; the service keeps the last good keys.",
			);
		}
	}
}
