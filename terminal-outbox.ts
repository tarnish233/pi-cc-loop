/** Session-local terminal messages; never durable and never a runner queue. */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

type TerminalMessage = Parameters<ExtensionAPI["sendMessage"]>[0];
type PendingMessage = { message: TerminalMessage };
type IdleWake = { kind: "batch"; signal?: AbortSignal } | { kind: "retry"; entry: PendingMessage };
const IDLE_FALLBACK_MS = 200;

/** Optional ordered live output, kept outside the terminal fact queue. */
interface LivePrefix {
	hasPending(): boolean;
	/** Return true if an accepted live item requested a reply. */
	flush(allowWake: boolean): boolean;
}

export class TerminalOutbox<Key> {
	private readonly pending = new Map<Key, PendingMessage>();
	private idleWake?: IdleWake;
	private timer?: ReturnType<typeof setTimeout>;
	private disposed = false;
	private flushing = false;

	constructor(
		private readonly pi: Pick<ExtensionAPI, "sendMessage">,
		private readonly isIdle: () => boolean,
		private readonly onHandoff?: () => void,
		private readonly canDeliver: () => boolean = () => true,
		private readonly live?: LivePrefix,
	) {}

	has(key: Key): boolean { return this.pending.has(key); }
	get size(): number { return this.pending.size; }
	private hasPending(): boolean { return this.pending.size > 0 || this.live?.hasPending() === true; }

	delete(key: Key): void {
		if (this.idleWake?.kind === "retry" && this.pending.get(key) === this.idleWake.entry) this.idleWake = undefined;
		this.pending.delete(key);
		this.pendingChanged();
	}

	enqueue(key: Key, message: TerminalMessage, wakeIfIdle = true): void {
		if (this.disposed) return;
		this.pending.set(key, { message });
		if (wakeIfIdle && this.idle()) this.flush(true);
		this.pendingChanged();
	}

	/** A successful compaction authorizes an idle batch; Esc may still abort its signal before idle. */
	deferWakeUntilIdle(signal?: AbortSignal): void {
		if (this.disposed) return;
		this.idleWake = { kind: "batch", signal };
		this.pendingChanged();
	}

	/** A new manual session operation supersedes the old idle opportunity. */
	cancelIdleWake(): void {
		this.idleWake = undefined;
		this.pendingChanged();
	}

	/** A new run takes over delivery, but must still honor any late compaction abort. */
	cancelWakeRetry(): void {
		if (this.idleWake?.kind === "retry") this.cancelIdleWake();
	}

	/** Flush live then terminal facts; true if an accepted fact warrants a continuation. */
	flush(triggerTurn: boolean): boolean {
		return this.flushBatch(triggerTurn);
	}

	private flushBatch(triggerTurn: boolean, retry?: PendingMessage): boolean {
		if (this.disposed || this.flushing || !this.canDeliver()) return false;
		const allowReply = this.idleWake?.kind !== "batch" || this.idleWake.signal?.aborted !== true;
		this.idleWake = undefined;
		if (!this.hasPending()) {
			this.pendingChanged();
			return false;
		}
		this.flushing = true;
		let handedOff = false;
		const queued = [...this.pending];
		const wake = allowReply && triggerTurn && this.idle() && (!retry || queued.at(-1)?.[1] === retry);
		try {
			const liveWantsReply = this.live?.flush(wake && queued.length === 0);
			for (let index = 0; index < queued.length; index++) {
				if (this.disposed) break;
				const [key, entry] = queued[index]!;
				if (this.pending.get(key) !== entry) continue;
				const wakeThis = wake && index === queued.length - 1;
				// An earlier handoff may have already started a run. Do not put
				// another terminal wake into the ordinary, Esc-clearable queue.
				if (wakeThis && !this.idle()) break;
				try {
					this.pi.sendMessage(entry.message, { deliverAs: "followUp", triggerTurn: wakeThis });
				} catch {
					// Earlier facts from this idle batch are already stored. Retry its
					// sole wake once, only for the same entry and idle opportunity.
					if (wakeThis && !retry && handedOff && this.pending.get(key) === entry && this.idle()) this.idleWake = { kind: "retry", entry };
					continue; // A synchronous rejection remains due.
				}
				if (this.pending.get(key) === entry) this.pending.delete(key);
				handedOff = true;
			}
			return allowReply && (handedOff || liveWantsReply === true);
		} finally {
			this.flushing = false;
			this.pendingChanged();
			if (handedOff && !this.disposed) this.onHandoff?.();
		}
	}

	private idle(): boolean {
		try { return this.isIdle(); } catch { return false; }
	}

	/** Reconcile the single idle timer when terminal or live work changes. */
	pendingChanged(): void {
		if (this.disposed || (!this.hasPending() && this.idleWake?.kind !== "batch")) {
			if (this.timer) clearTimeout(this.timer);
			this.timer = undefined;
			return;
		}
		if (this.timer) return;
		this.timer = setTimeout(() => {
			this.timer = undefined;
			if (this.disposed) return;
			// Mere recovery to idle does not authorize a wake. An authorized
			// batch waits for idle, but a retry gets just one chance.
			const wake = this.idleWake;
			if (wake?.kind === "retry") this.idleWake = undefined;
			if (this.idle()) this.flushBatch(wake !== undefined, wake?.kind === "retry" ? wake.entry : undefined);
			this.pendingChanged();
		}, IDLE_FALLBACK_MS);
		this.timer.unref?.();
	}

	/** Hand off only facts that Pi has not already accepted. No timer or API is transferred. */
	takePending(): Array<[Key, TerminalMessage]> {
		const queued = [...this.pending].map(([key, entry]): [Key, TerminalMessage] => [key, entry.message]);
		this.pending.clear();
		this.cancelIdleWake();
		return queued;
	}

	dispose(): void {
		this.disposed = true;
		this.pending.clear();
		this.cancelIdleWake();
	}
}
