export enum HeaderType {
	Transient,
	Persistent,
}

export type TApiClientResult<TData> = [TData | null, Response];

export class StreamResponseError extends Error {
	constructor(public readonly response: Response) {
		super("Stream request failed with HTTP " + response.status);
		this.name = "StreamResponseError";
	}
}

async function* readStream(response: Response) {
	if (!response.ok) return { data: undefined, response };
	if (!response.body) throw new Error("Response body is null");

	const reader = response.body.getReader();
	let finished = false;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) {
				finished = true;
				return;
			}
			yield value;
		}
	} finally {
		try {
			if (!finished) await reader.cancel();
		} finally {
			reader.releaseLock();
		}
	}
}

// Raw iterators return the failed Response. A for-await loop would lose that return value.
async function* checkedStream(source: ReturnType<typeof readStream>) {
	const failure = yield* source;
	if (failure) throw new StreamResponseError(failure.response);
}

async function* eventFrames(chunks: AsyncIterable<Uint8Array>, allowLegacy = false) {
	const decoder = new TextDecoder();
	let line = "";
	let afterCR = false;
	let lines: string[] = [];
	let first = true;
	for await (const chunk of chunks) {
		for (const char of decoder.decode(chunk, { stream: true })) {
			if (afterCR && char === "\n") {
				afterCR = false;
				continue;
			}
			afterCR = char === "\r";
			if (!afterCR && char !== "\n") {
				line += char;
				continue;
			}
			if (line) {
				lines.push(line);
				line = "";
			} else {
				if (lines.length) yield lines;
				lines = [];
				first = false;
			}
		}
	}

	// Older *Iterable clients also accept one event/id/data record ending in a single newline.
	if (allowLegacy && first && !line && !decoder.decode() && lines.length === 3 &&
		lines[0].startsWith("event:") && lines[1].startsWith("id:") && lines[2].startsWith("data:")) {
		yield lines;
	}
}

function parseEvent(lines: string[], id = "") {
	let event = "";
	const data: string[] = [];
	for (const line of lines) {
		const colon = line.indexOf(":");
		const field = colon < 0 ? line : line.slice(0, colon);
		const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
		if (field === "data") data.push(value);
		if (field === "event") event = value;
		if (field === "id" && !value.includes("\0")) id = value;
	}
	return { event: event || "message", id, data: data.length ? data.join("\n") : undefined };
}

/** Read raw SSE fields without JSON decoding. Only a blank line dispatches an event. */
export async function* readSseEvents(chunks: AsyncIterable<Uint8Array>) {
	let lastId = "";
	for await (const lines of eventFrames(chunks)) {
		const { event, id, data } = parseEvent(lines, lastId);
		lastId = id;
		if (data !== undefined) yield { event, id, data };
	}
}

export abstract class ApiClient {
	private _baseUrl: string;
	private _defaultToUseBearerToken = false;
	private _bearerTokenProvider?: () => Promise<string>;

	public constructor(baseUrl: string) {
		// Add a trailing slash to the baseUrl if there isn't one
		if (baseUrl && !baseUrl.endsWith("/")) {
			baseUrl = baseUrl + "/";
		}
		this._baseUrl = baseUrl;
	}

	public get baseUrl(): string {
		return this._baseUrl;
	}

	public buildUrl(path: string): string {
		if (path.startsWith("/")) {
			path = path.substring(1);
		}
		return `${this.baseUrl}${path}`;
	}

	protected basicHeaders: Record<string, string> = {};

	protected transientHeaders: Record<string, string> = {};

	protected persistentHeaders: Record<string, string> = {};

	public useBearerTokenProvider(provider: () => Promise<string>): void {
		this._bearerTokenProvider = provider;
	}

	public useBearerTokenByDefault(value: boolean) {
		this._defaultToUseBearerToken = value;
	}

	public setHeader(key: string, value: string, headerType: HeaderType = HeaderType.Transient): void {
		if (headerType === HeaderType.Transient) {
			this.transientHeaders[key] = value;
		} else if (headerType === HeaderType.Persistent) {
			this.persistentHeaders[key] = value;
		} else {
			throw new Error("Invalid header type");
		}
	}

	protected async buildHeaders(options?: TApiRequestOptions): Promise<Record<string, string>> {
		const headers = options?.requestHeaders || {};
		for (const [key, value] of Object.entries(this.basicHeaders)) {
			headers[key] = value;
		}

		if (options?.useBearerToken) {
			const token = await this._bearerTokenProvider?.();
			if (!token) {
				throw new Error("Bearer token is not provided");
			}

			headers["Authorization"] = `Bearer ${token}`;
		}

		for (const [key, value] of Object.entries(this.transientHeaders)) {
			if (!headers[key]) {
				headers[key] = value;
			}
		}

		for (const [key, value] of Object.entries(this.persistentHeaders)) {
			if (!headers[key]) {
				headers[key] = value;
			}
		}

		// reset transient headers after building the request
		this.transientHeaders = {};

		return headers;
	}

	protected buildRequestOptions(options?: TApiRequestOptions): TApiRequestOptions {
		if (!options) options = {};

		if (options.requestHeaders) {
			for (const [key, value] of Object.entries(this.basicHeaders)) {
				if (!options.requestHeaders[key]) {
					options.requestHeaders[key] = value;
				}
			}
		}
		if (options.useBearerToken === undefined) {
			options.useBearerToken = this._defaultToUseBearerToken;
		}
		if (options.expectedDataResponseType === undefined) {
			options.expectedDataResponseType = EExpectedDataResponseType.Json;
		}
		if (options.expectedDataResponseType !== EExpectedDataResponseType.Json) {
			throw new Error("Only Json response type is supported.");
		}
		return options;
	}

	public async get<T>(path: string, options?: TApiRequestOptions): Promise<TApiResponse<T>> {
		const url = this.buildUrl(path);
		options = this.buildRequestOptions(options);
		const response = await fetch(url, {
			method: "GET",
			headers: await this.buildHeaders(options),
		});

		if (!response.ok) {
			return { data: undefined, response };
		}

		let data: T | undefined;
		if (!options.skipJsonParsing) {
			const text = await response.text();
			if (text) {
				data = JSON.parse(text) as T;
			}
		}

		return { data, response };
	}

	public async post<T>(
		path: string,
		body: unknown,
		options?: TApiRequestOptions
	): Promise<TApiResponse<T>> {
		const url = this.buildUrl(path);
		options = this.buildRequestOptions(options);
		const bodyJson = JSON.stringify(body ?? {});
		const headers = await this.buildHeaders(options);
		if (!headers["Content-Type"]) {
			headers["Content-Type"] = "application/json";
		}
		const response = await fetch(url, {
			method: "POST",
			headers,
			body: bodyJson,
		});

		if (!response.ok) {
			return { data: undefined, response };
		}

		let data: T | undefined;
		if (!options.skipJsonParsing) {
			const text = await response.text();
			if (text) {
				data = JSON.parse(text) as T;
			}
		}

		return { data, response };
	}

	public async postFormData<T>(path: string, formData: FormData, options?: TApiRequestOptions): Promise<TApiResponse<T>> {
		const url = this.buildUrl(path);
		options = this.buildRequestOptions(options);
		const headers = await this.buildHeaders(options);
		// Do NOT set Content-Type — the browser sets it with the multipart boundary
		delete headers["Content-Type"];

		const response = await fetch(url, {
			method: "POST",
			headers,
			body: formData,
		}); 

		if (!response.ok) { 
			return { data: undefined, response }
		}

		let data: T | undefined;
		if (!options.skipJsonParsing) {
			const text = await response.text();
			if (text) {
				data = JSON.parse(text) as T;
			}
		}

		return { data, response };
	}

	public async put<T>(path: string, body: unknown, options?: TApiRequestOptions): Promise<TApiResponse<T>> {
		const url = this.buildUrl(path);
		options = this.buildRequestOptions(options);
		const headers = await this.buildHeaders(options);
		if (!headers["Content-Type"]) {
			headers["Content-Type"] = "application/json";
		}
		const response = await fetch(url, {
			method: "PUT",
			headers,
			body: JSON.stringify(body ?? {}),
		});

		if (!response.ok) {
			return { data: undefined, response };
		}

		let data: T | undefined;
		if (!options.skipJsonParsing) {
			const text = await response.text();
			if (text) {
				data = JSON.parse(text) as T;
			}
		}

		return { data, response };
	}

	public async patch<T>(
		path: string,
		body: unknown,
		options?: TApiRequestOptions
	): Promise<TApiResponse<T>> {
		const url = this.buildUrl(path);
		options = this.buildRequestOptions(options);
		const headers = await this.buildHeaders(options);
		if (!headers["Content-Type"]) {
			headers["Content-Type"] = "application/json";
		}
		const response = await fetch(url, {
			method: "PATCH",
			headers,
			body: JSON.stringify(body ?? {}),
		});

		if (!response.ok) {
			return { data: undefined, response };
		}

		let data: T | undefined;
		if (!options.skipJsonParsing) {
			const text = await response.text();
			if (text) {
				data = JSON.parse(text) as T;
			}
		}

		return { data, response };
	}

	public async delete<T>(
		path: string,
		body?: unknown,
		options?: TApiRequestOptions
	): Promise<TApiResponse<T>> {
		const url = this.buildUrl(path);
		options = this.buildRequestOptions(options);
		const headers = await this.buildHeaders(options);
		if (!headers["Content-Type"] && !!body) {
			headers["Content-Type"] = "application/json";
		}
		if (!body) {
			delete headers["Content-Type"];
		}
		const response = await fetch(url, {
			method: "DELETE",
			body: body ? JSON.stringify(body) : undefined,
			headers,
		});

		let data: T | undefined;
		if (!options.skipJsonParsing) {
			const text = await response.text();
			if (text) {
				data = JSON.parse(text) as T;
			}
		}

		return { data, response };
	}

	public async *getRawIterable(path: string, options?: TApiRequestOptions) {
		const url = this.buildUrl(path);
		options = this.buildRequestOptions(options);
		const response = await fetch(url, {
			signal: options.signal,
			method: "GET",
			headers: await this.buildHeaders(options),
		});
		return yield* readStream(response);
	}

	public async *postRawIterable(path: string, body: unknown, options?: TApiRequestOptions) {
		const url = this.buildUrl(path);
		options = this.buildRequestOptions(options);
		const bodyJson = JSON.stringify(body);
		const headers = await this.buildHeaders(options);
		if (!headers["Content-Type"]) {
			headers["Content-Type"] = "application/json";
		}
		const response = await fetch(url, {
			signal: options.signal,
			method: "POST",
			body: bodyJson,
			headers,
		});
		return yield* readStream(response);
	}

	public async *putRawIterable(path: string, body: unknown, options?: TApiRequestOptions) {
		const url = this.buildUrl(path);
		options = this.buildRequestOptions(options);
		const bodyJson = JSON.stringify(body);
		const headers = await this.buildHeaders(options);
		if (!headers["Content-Type"]) {
			headers["Content-Type"] = "application/json";
		}
		const response = await fetch(url, {
			signal: options.signal,
			method: "PUT",
			body: bodyJson,
			headers,
		});
		return yield* readStream(response);
	}

	public async *patchRawIterable(path: string, body: unknown, options?: TApiRequestOptions) {
		const url = this.buildUrl(path);
		options = this.buildRequestOptions(options);
		const bodyJson = JSON.stringify(body);
		const headers = await this.buildHeaders(options);
		if (!headers["Content-Type"]) {
			headers["Content-Type"] = "application/json";
		}
		const response = await fetch(url, {
			signal: options.signal,
			method: "PATCH",
			body: bodyJson,
			headers,
		});
		return yield* readStream(response);
	}

	public async *deleteRawIterable(path: string, options?: TApiRequestOptions) {
		const url = this.buildUrl(path);
		options = this.buildRequestOptions(options);
		const headers = await this.buildHeaders(options);
		if (!headers["Content-Type"]) {
			headers["Content-Type"] = "application/json";
		}
		const response = await fetch(url, {
			signal: options.signal,
			method: "DELETE",
			headers,
		});
		return yield* readStream(response);
	}

	/** Receives one complete SSE frame, with line endings normalized to LF. */
	protected handleResponseChunk<T>(chunk: Uint8Array<ArrayBufferLike>): T {
		const text = new TextDecoder().decode(chunk);
		if (!text) throw new Error("Response body is null");
		const lines = text.split("\n");
		const { data } = parseEvent(lines);
		if (data !== undefined) return JSON.parse(data) as T;

		// Preserve the protected helper's original third-line fallback for direct callers.
		if (!lines[2]) throw new Error("Streamed response chunk is not valid.");
		return JSON.parse(lines[2].substring(lines[2].indexOf("{"))) as T;
	}

	private async *readJsonEvents<T>(source: ReturnType<typeof readStream>) {
		const encoder = new TextEncoder();
		for await (const lines of eventFrames(checkedStream(source), true)) {
			if (!lines.some(line => line === "data" || line.startsWith("data:"))) continue;
			yield this.handleResponseChunk<T>(encoder.encode(lines.join("\n") + "\n\n"));
		}
	}

	public async *getIterable<T>(path: string, options?: TApiRequestOptions): AsyncGenerator<T> {
		yield* this.readJsonEvents<T>(this.getRawIterable(path, options));
	}

	public async *postIterable<T>(
		path: string,
		body: unknown,
		options?: TApiRequestOptions
	): AsyncGenerator<T> {
		yield* this.readJsonEvents<T>(this.postRawIterable(path, body, options));
	}

	public async *postFormDataRawIterable(path: string, formData: FormData, options?: TApiRequestOptions) {
		const url = this.buildUrl(path);
		options = this.buildRequestOptions(options);
		const headers = await this.buildHeaders(options);
		// Do NOT set Content-Type — the browser sets it with the multipart boundary
		delete headers["Content-Type"];
		const response = await fetch(url, {
			signal: options.signal,
			method: "POST",
			body: formData,
			headers,
		});
		return yield* readStream(response);
	}

	public async *postFormDataIterable<T>(
		path: string,
		formData: FormData,
		options?: TApiRequestOptions
	): AsyncGenerator<T> {
		yield* this.readJsonEvents<T>(this.postFormDataRawIterable(path, formData, options));
	}

	public async *putIterable<T>(
		path: string,
		body: unknown,
		options?: TApiRequestOptions
	): AsyncGenerator<T> {
		yield* this.readJsonEvents<T>(this.putRawIterable(path, body, options));
	}

	public async *patchIterable<T>(
		path: string,
		body: unknown,
		options?: TApiRequestOptions
	): AsyncGenerator<T> {
		yield* this.readJsonEvents<T>(this.patchRawIterable(path, body, options));
	}

	public async *deleteIterable<T>(path: string, options?: TApiRequestOptions): AsyncGenerator<T> {
		yield* this.readJsonEvents<T>(this.deleteRawIterable(path, options));
	}
}

export enum EExpectedDataResponseType {
	Json = "json",
	Text = "text",
	Blob = "blob",
}

export type TApiRequestOptions = {
	/** Passed through to fetch for streaming requests. */
	signal?: AbortSignal;
	requestHeaders?: Record<string, string>;
	useBearerToken?: boolean;
	// not implemented yet
	expectedDataResponseType?: EExpectedDataResponseType;
	skipJsonParsing?: boolean;
};

export type TApiResponse<T> = {
	data?: T;
	response: Response;
};

const DEFAULT_REQUEST_OPTIONS: TApiRequestOptions = {
	requestHeaders: { "Content-Type": "application/json" },
	useBearerToken: false,
	expectedDataResponseType: EExpectedDataResponseType.Json,
	skipJsonParsing: false,
} as const;
