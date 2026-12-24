import OpenAI, { APIError } from "openai";
import { AppError } from "../utils/errors.js";

/**
 * Turns text into vectors. Texts with similar meaning get vectors that point in similar directions,
 * which is what makes semantic search possible.
 */
export interface EmbeddingProvider {
	readonly model: string;
	readonly dimensions: number;
	/** One vector per text, in the same order. */
	embedDocuments(texts: string[]): Promise<number[][]>;
	embedQuery(text: string): Promise<number[]>;
}

export interface OpenAiCompatibleOptions {
	baseUrl: string;
	apiKey: string;
	model: string;
	dimensions: number;
	/** Sends `dimensions` in the request. Only for models that can shorten their vectors. */
	sendDimensions: boolean;
	batchSize: number;
	timeoutMs: number;
	/** Some models are trained with a different instruction for documents and queries. */
	documentPrefix: string;
	queryPrefix: string;
}

/** Works with any server that speaks OpenAI's `/v1/embeddings`: llama.cpp, Ollama, vLLM, TEI... */
export class OpenAiCompatibleEmbeddingProvider implements EmbeddingProvider {
	readonly model: string;
	readonly dimensions: number;
	private readonly client: OpenAI;

	constructor(private readonly options: OpenAiCompatibleOptions) {
		this.model = options.model;
		this.dimensions = options.dimensions;
		// The SDK retries connection errors, 408, 409, 429 and 5xx with exponential backoff.
		this.client = new OpenAI({
			baseURL: options.baseUrl,
			apiKey: options.apiKey,
			timeout: options.timeoutMs,
			maxRetries: 2,
		});
	}

	async embedDocuments(texts: string[]): Promise<number[][]> {
		const vectors: number[][] = [];
		// Batches run one after another: a local server has one GPU, so parallel requests only queue.
		for (let i = 0; i < texts.length; i += this.options.batchSize) {
			const batch = texts.slice(i, i + this.options.batchSize);
			vectors.push(...(await this.embed(batch.map((t) => this.options.documentPrefix + t))));
		}
		return vectors;
	}

	async embedQuery(text: string): Promise<number[]> {
		const [vector] = await this.embed([this.options.queryPrefix + text]);
		return vector as number[];
	}

	private async embed(input: string[]): Promise<number[][]> {
		let data: OpenAI.Embedding[];
		try {
			const response = await this.client.embeddings.create({
				model: this.model,
				input,
				// The SDK asks for base64 by default, which not every compatible server supports.
				encoding_format: "float",
				...(this.options.sendDimensions && { dimensions: this.dimensions }),
			});
			data = response.data;
		} catch (error) {
			const status = error instanceof APIError ? error.status : undefined;
			throw new AppError(
				502,
				"embedding_provider_error",
				status
					? `The embedding provider answered with status ${status}.`
					: "The embedding provider could not be reached.",
				undefined,
				{ cause: safeCause(error) },
			);
		}
		return this.validate(data, input.length);
	}

	/**
	 * A vector paired with the wrong text would corrupt the search without any error, so the answer is
	 * put in order by `index` and checked before use.
	 */
	private validate(data: OpenAI.Embedding[] | undefined, expected: number): number[][] {
		const vectors: number[][] = [];
		for (const item of data ?? []) vectors[item.index] = item.embedding;

		for (let i = 0; i < Math.max(expected, vectors.length); i++) {
			// Only an array has a size the error can repeat: a server that answers
			// `"embedding": {"length": "text"}` would otherwise put that text in the message
			// below, and the message goes to the caller and to the log.
			const vector: unknown = vectors[i];
			const size = Array.isArray(vector) ? vector.length : undefined;
			if (i < expected && size === this.dimensions) continue;
			throw new AppError(
				502,
				"embedding_provider_mismatch",
				size === undefined || i >= expected
					? "The embedding provider returned a different number of vectors than requested."
					: `The embedding provider returned ${size} dimensions, but EMBEDDING_DIMENSIONS is ${this.dimensions}.`,
			);
		}
		return vectors;
	}
}

/** A network code (e.g. ECONNREFUSED) and nothing else: echoed text never matches. */
const NETWORK_CODE = /^[A-Z][A-Z0-9_]{1,40}$/;

/**
 * What is safe to keep of an error from the SDK, as an Error whose message holds only the class
 * name, the status and the network code, e.g. "BadRequestError 400" or
 * "APIConnectionError ECONNREFUSED".
 *
 * The SDK error itself can carry the response body: a server that echoes the rejected input
 * fills it with the document or query text, and pino appends the message of every error in the
 * cause chain to the message it logs, so the error cannot be the cause as it is. Its `code`
 * field comes from the body of the answer too, and is never read here. When the server could
 * not be reached there is no status and no body: the network code (e.g. ECONNREFUSED) is what
 * tells the operator what is wrong. This Error is made here, so its stack carries no message
 * of the original one.
 */
function safeCause(error: unknown): Error | undefined {
	if (error instanceof APIError) {
		const parts = [error.constructor.name];
		if (error.status !== undefined) parts.push(String(error.status));
		const network = networkCode(error.cause);
		if (typeof network === "string" && NETWORK_CODE.test(network)) parts.push(network);
		return new Error(parts.join(" "));
	}
	if (error instanceof Error) return new Error(error.constructor.name);
	return undefined;
}

/** The network code of a failed connection (e.g. ECONNREFUSED), walking the cause chain. */
function networkCode(error: unknown): string | null | undefined {
	let current = error;
	for (let depth = 0; depth < 5 && typeof current === "object" && current !== null; depth++) {
		const { code } = current as NodeJS.ErrnoException;
		if (typeof code === "string") return code;
		const errors = (current as AggregateError).errors;
		current =
			Array.isArray(errors) && errors.length > 0
				? errors[0]
				: (current as { cause?: unknown }).cause;
	}
	return undefined;
}
