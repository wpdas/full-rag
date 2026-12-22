import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, expect, it } from "vitest";
import { OpenAiCompatibleEmbeddingProvider } from "../../src/providers/embedding.js";

interface RequestBody {
	input: string[];
	encoding_format: string;
	dimensions?: number;
}
type Answer = (body: RequestBody) => { status?: number; data?: unknown };

let server: Server;
let answer: Answer;
let requests: RequestBody[];

beforeEach(async () => {
	requests = [];
	server = createServer(async (req, res) => {
		let raw = "";
		for await (const part of req) raw += part;
		const body = JSON.parse(raw) as RequestBody;
		requests.push(body);
		const { status = 200, data } = answer(body);
		res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify({ data }));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
});
afterEach(() => server.close());

const provider = () =>
	new OpenAiCompatibleEmbeddingProvider({
		baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
		apiKey: "x",
		model: "m",
		dimensions: 2,
		sendDimensions: false,
		batchSize: 2,
		timeoutMs: 5000,
		documentPrefix: "doc: ",
		queryPrefix: "query: ",
	});
const vectorOf = (text: string) => [text.length, 1];

it("sends batches with the prefix and restores the order by index", async () => {
	answer = ({ input }) => ({
		data: input.map((text, index) => ({ index, embedding: vectorOf(text) })).reverse(),
	});
	expect(await provider().embedDocuments(["a", "bb", "ccc"])).toEqual([
		[6, 1],
		[7, 1],
		[8, 1],
	]);
	expect(requests.map(({ input }) => input)).toEqual([["doc: a", "doc: bb"], ["doc: ccc"]]);
	expect(requests[0]).toMatchObject({ encoding_format: "float" });
	expect(requests[0]).not.toHaveProperty("dimensions");
	expect(await provider().embedQuery("a")).toEqual([8, 1]);
});

it("refuses vectors of another size and missing vectors", async () => {
	answer = () => ({ data: [{ index: 0, embedding: [1, 2, 3] }] });
	await expect(provider().embedQuery("a")).rejects.toMatchObject({
		code: "embedding_provider_mismatch",
		message: expect.stringContaining("3 dimensions"),
	});
	answer = () => ({ data: [{ index: 1, embedding: [1, 2] }] });
	await expect(provider().embedDocuments(["a", "b"])).rejects.toMatchObject({
		code: "embedding_provider_mismatch",
	});
});

it("reports a provider error as 502", async () => {
	answer = () => ({ status: 400 });
	await expect(provider().embedQuery("a")).rejects.toMatchObject({
		statusCode: 502,
		code: "embedding_provider_error",
	});
});
