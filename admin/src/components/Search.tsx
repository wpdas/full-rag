import { type FormEvent, useEffect, useRef, useState } from "react";
import { type ApiClient, errorMessage, isAborted } from "../lib/api.js";
import { formatScore } from "../lib/format.js";
import { buildHash } from "../lib/route.js";
import { passesCut, SEARCH_NO_CUT, searchSummary } from "../lib/search.js";
import type { SearchResult } from "../lib/types.js";
import { TenantTabs } from "./TenantTabs.js";

interface SearchProps {
	api: ApiClient;
	tenant: string;
}

/** The limits of the API's `top_k` and `score_threshold`, which the controls mirror. */
const TOP_K_MIN = 1;
const TOP_K_MAX = 50;
/** The `top_k` the search sends when the field is empty or not a number: the API's default. */
const TOP_K_DEFAULT = 5;
const THRESHOLD_MIN = -1;
const THRESHOLD_MAX = 1;

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

/**
 * The search test: a question, `top_k` and `score_threshold`, the same limits as the API. The
 * service is asked once with no cut, so it returns the best passages whatever their score; the
 * operator's threshold then marks, on the spot, which of those the application would receive. Moving
 * the threshold needs no new request. A new search clears the results of the last one, so the screen
 * never shows the answer of a question that is no longer asked.
 */
export function Search({ api, tenant }: SearchProps) {
	const [query, setQuery] = useState("");
	const [topKInput, setTopKInput] = useState(String(TOP_K_DEFAULT));
	const [thresholdInput, setThresholdInput] = useState("0.5");
	const [results, setResults] = useState<SearchResult[] | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [searching, setSearching] = useState(false);
	const controllerRef = useRef<AbortController | null>(null);

	// A search under way is cancelled when the page is left: it is a read, so it may be.
	useEffect(() => () => controllerRef.current?.abort(), []);

	// An empty field is the default, not a zero the clamp would turn into the minimum: only a number
	// the operator typed is read, and it is clamped to the limits of the API.
	const parsedTopK = topKInput.trim() === "" ? Number.NaN : Number(topKInput);
	const topK = Number.isFinite(parsedTopK)
		? clamp(Math.round(parsedTopK), TOP_K_MIN, TOP_K_MAX)
		: TOP_K_DEFAULT;
	const parsedCut = Number(thresholdInput);
	const cut = Number.isFinite(parsedCut) ? clamp(parsedCut, THRESHOLD_MIN, THRESHOLD_MAX) : 0.5;

	const runSearch = async (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		if (searching) return;
		const question = query.trim();
		if (question === "") return;
		setSearching(true);
		setError(null);
		// The results of the last question are cleared with the new search starting.
		setResults(null);
		controllerRef.current?.abort();
		const controller = new AbortController();
		controllerRef.current = controller;
		try {
			// The service is asked with no cut, so the threshold can move without a new request.
			const found = await api.search(
				tenant,
				{ query: question, topK, scoreThreshold: SEARCH_NO_CUT },
				controller.signal,
			);
			if (controller.signal.aborted) return;
			setResults(found);
		} catch (caught) {
			if (!isAborted(caught) && !controller.signal.aborted) setError(errorMessage(caught));
		} finally {
			if (!controller.signal.aborted) setSearching(false);
		}
	};

	const kept = results === null ? 0 : results.filter((hit) => passesCut(hit.score, cut)).length;

	return (
		<>
			<h1 className="tenant-title" tabIndex={-1}>
				{tenant}
			</h1>
			<TenantTabs tenant={tenant} current="search" />
			<form className="search-form" onSubmit={(event) => void runSearch(event)}>
				<div className="field search-question">
					<label htmlFor="search-query">Question</label>
					<input
						id="search-query"
						name="search-query"
						value={query}
						onChange={(event) => setQuery(event.target.value)}
						placeholder="When does a purchase go to the next invoice?"
					/>
				</div>
				<div className="field search-top-k">
					<label htmlFor="search-top-k">top_k</label>
					<input
						id="search-top-k"
						name="search-top-k"
						type="number"
						min={TOP_K_MIN}
						max={TOP_K_MAX}
						value={topKInput}
						onChange={(event) => setTopKInput(event.target.value)}
					/>
				</div>
				<button
					type="submit"
					className="button button-primary"
					disabled={searching || query.trim() === ""}
				>
					{searching ? "Searching…" : "Search"}
				</button>
			</form>
			<div className="threshold-box">
				<label htmlFor="search-threshold">score_threshold</label>
				<input
					id="search-threshold"
					name="search-threshold"
					type="range"
					className="threshold-range"
					min={THRESHOLD_MIN}
					max={THRESHOLD_MAX}
					step={0.01}
					value={thresholdInput}
					onChange={(event) => setThresholdInput(event.target.value)}
				/>
				<input
					type="number"
					className="threshold-number"
					min={THRESHOLD_MIN}
					max={THRESHOLD_MAX}
					step={0.01}
					aria-label="score_threshold"
					value={thresholdInput}
					onChange={(event) => setThresholdInput(event.target.value)}
				/>
				<output className="threshold-value" htmlFor="search-threshold">
					{cut.toFixed(2)}
				</output>
				{results !== null && results.length > 0 && (
					<span className="threshold-summary">{searchSummary(kept, results.length)}</span>
				)}
			</div>
			{error !== null && (
				<div className="error" role="alert">
					{error}
				</div>
			)}
			{results !== null && results.length === 0 && (
				<p className="status">No passages matched this question.</p>
			)}
			{results !== null && results.length > 0 && (
				<section aria-label="Results" className="results">
					{results.map((hit) => {
						const passed = passesCut(hit.score, cut);
						return (
							<article
								className={passed ? "result result-passed" : "result result-below"}
								key={`${hit.docId}-${hit.chunkIndex}`}
							>
								<div className="result-score">
									<div className={passed ? "score-value passed" : "score-value below"}>
										{formatScore(hit.score)}
									</div>
									<div className="score-state">{passed ? "returned" : "below the cut"}</div>
								</div>
								<div className="result-body">
									<div className="result-line">
										<a
											className="result-title"
											href={buildHash({ kind: "document", tenant, docId: hit.docId })}
										>
											{hit.title}
										</a>
										<span className="result-chunk">chunk {hit.chunkIndex}</span>
									</div>
									<p className="result-text">{hit.text}</p>
								</div>
							</article>
						);
					})}
				</section>
			)}
		</>
	);
}
