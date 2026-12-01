/** A reload transaction for the currently supported Pi AgentSession entry point. */
import { AgentSession, type ExtensionContext } from "@earendil-works/pi-coding-agent";

type Session = ExtensionContext["sessionManager"];
type Slot = { state: unknown; discard?: () => void };
type Reload = { slots: Map<string, Slot>; resume: Array<() => void> };
type Boundaries = {
	sessions: WeakSet<Session>;
	active: WeakMap<Session, Reload>;
	wrapped: WeakSet<object>;
};
const key = Symbol.for("pi-cc:reload-boundary");
const processGlobal = globalThis as typeof globalThis & { [key: symbol]: unknown };
const boundaries = (processGlobal[key] ??= { sessions: new WeakSet(), active: new WeakMap(), wrapped: new WeakSet() }) as Boundaries;

export async function withinReload<T>(session: Session, reload: () => Promise<T>): Promise<T> {
	if (boundaries.active.has(session)) throw new Error("A reload is already in progress for this Pi session");
	const current: Reload = { slots: new Map(), resume: [] };
	boundaries.active.set(session, current);
	try { return await reload(); }
	finally {
		boundaries.active.delete(session);
		// Unconsumed slots belong to a failed load or a now-absent extension.
		// Never let a later /reload read them, even if both packages are absent.
		for (const { discard } of current.slots.values()) if (discard) finishReload(discard);
		for (const resume of current.resume) finishReload(resume);
	}
}

function finishReload(callback: () => void): void {
	try { callback(); }
	catch (error) {
		// A consumer's cleanup/activation must not hide the host reload result
		// or prevent the other package from releasing its own slot.
		process.emitWarning(error instanceof Error ? error : String(error));
	}
}

export function trackReloads(session: Session): void {
	boundaries.sessions.add(session);
	const host = AgentSession.prototype;
	if (boundaries.wrapped.has(host)) return;
	// Pi has no pre-reload event. Wrap the exported method once without
	// changing its own checks/loader or intercepting unrelated SDK sessions.
	const reload = host.reload;
	host.reload = function (...args) {
		const session = this.sessionManager;
		if (!boundaries.sessions.has(session)) return reload.apply(this, args);
		return withinReload(session, () => reload.apply(this, args));
	};
	boundaries.wrapped.add(host);
}

export function isReloading(session: Session | undefined): boolean {
	return session !== undefined && boundaries.active.has(session);
}

export function afterReload(session: Session, resume: () => void): void {
	const current = boundaries.active.get(session);
	if (current) current.resume.push(resume);
	else resume();
}

export function createReloadHandoff<State>(name: string) {
	function remove(session: Session): Slot | undefined {
		const slots = boundaries.active.get(session)?.slots;
		const slot = slots?.get(name);
		slots?.delete(name);
		return slot;
	}
	return {
		save(session: Session, state: State, discard?: () => void): void {
			const current = boundaries.active.get(session);
			if (!current) { discard?.(); return; }
			remove(session)?.discard?.();
			current.slots.set(name, { state, discard });
		},
		take(session: Session): State | undefined { return remove(session)?.state as State | undefined; },
		clear(session: Session): void { remove(session)?.discard?.(); },
	};
}
