import type { Store } from "./store.ts";

/** Sends one message per problem until it is resolved. Works with ntfy topic URLs. */
export class Notifier {
	readonly #store: Store;
	readonly #url: string | undefined;
	readonly #fetch: typeof fetch;

	constructor(store: Store, url: string | undefined, fetcher: typeof fetch = fetch) {
		this.#store = store;
		this.#url = url;
		this.#fetch = fetcher;
	}

	/** Messages must not contain movie, order or account details. */
	async send(message: string): Promise<boolean> {
		if (!this.#url) return true;
		try {
			const response = await this.#fetch(this.#url, {
				method: "POST",
				body: `AMC status: ${message}`,
				signal: AbortSignal.timeout(10_000),
			});
			if (response.ok) return true;
			console.error(`Alert could not be sent: HTTP ${response.status}`);
		} catch {
			console.error("Alert could not be sent."); // The URL itself may be a secret.
		}
		return false;
	}

	async problem(key: string, message: string): Promise<void> {
		if (this.#store.isAlerted(key)) return;
		if (await this.send(message)) this.#store.setAlerted(key, true);
	}

	resolved(key: string): void {
		this.#store.setAlerted(key, false);
	}
}
