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
			const size = vectors[i]?.length;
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

/**
 * What is safe to keep of an error from the SDK: the status, the code and the class name.
 *
 * The SDK error itself can carry the response body: a server that echoes the rejected input
 * fills it with the document or query text, and pino appends the message of every error in the
 * cause chain to the message it logs, so the error cannot be the cause as it is. When the server
 * could not be reached there is no status and no body: the network code (e.g. ECONNREFUSED) is
 * what tells the operator what is wrong.
 */
function safeCause(error: unknown): { status?: number; code?: string | null; name?: string } {
	if (error instanceof APIError) {
		return {
			status: error.status,
			code: error.code ?? networkCode(error.cause),
			name: error.constructor.name,
		};
	}
	return { name: error instanceof Error ? error.constructor.name : undefined };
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
