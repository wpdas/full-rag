# Embedding models

The service works with any server that offers OpenAI's `POST /v1/embeddings`. The model is chosen in
`.env`.

## Supported models

| | `bge-m3` (default) | `nomic-embed-text` v1.5 |
| --- | --- | --- |
| Hugging Face | [BAAI/bge-m3](https://huggingface.co/BAAI/bge-m3) | [nomic-ai/nomic-embed-text-v1.5](https://huggingface.co/nomic-ai/nomic-embed-text-v1.5) |
| GGUF files | [gpustack/bge-m3-GGUF](https://huggingface.co/gpustack/bge-m3-GGUF) (community) | [nomic-ai/nomic-embed-text-v1.5-GGUF](https://huggingface.co/nomic-ai/nomic-embed-text-v1.5-GGUF) |
| Ollama | [bge-m3](https://ollama.com/library/bge-m3) | [nomic-embed-text](https://ollama.com/library/nomic-embed-text) |
| Dimensions | 1024 | 768 |
| Context | 8192 tokens | 8192 tokens |
| File size, FP16 / Q8 / Q4_K_M | 1158 / 635 / 438 MB | 274 / 146 / 84 MB |
| Languages | More than 100 | English |
| Portuguese | Good | Weak: it was not trained for it |
| Prefixes | None | `search_document: ` and `search_query: ` |
| License | MIT | Apache 2.0 |

File sizes were read from Hugging Face in December 2026. The server needs at least that much memory,
plus its context. The row about Portuguese follows from the languages each model was trained for; it
is not a benchmark of this project.

Use `bge-m3` unless the hardware cannot run it. `nomic-embed-text` is about five times smaller and
faster, but misses nuances in Portuguese, which means worse passages for the LLM.

## Serving `bge-m3`

### llama.cpp

```bash
llama-server -m bge-m3-Q8_0.gguf --embedding --pooling cls \
  -c 8192 -b 8192 -ub 8192 --host 0.0.0.0 --port 8081 --api-key "$EMBEDDING_API_KEY"
```

- `--pooling cls` is how this model produces its dense vector.
- `-ub` must fit a whole input. With its default of 512 tokens, longer texts are refused.
- `--host 0.0.0.0` accepts connections from the network, so set a key.

```dotenv
EMBEDDING_BASE_URL=http://<host>:8081/v1
EMBEDDING_API_KEY=<key>
EMBEDDING_MODEL=BAAI/bge-m3
EMBEDDING_DIMENSIONS=1024
```

Check it before starting the API. The answer must be 1024:

```bash
curl -s http://<host>:8081/v1/embeddings -H "Authorization: Bearer $EMBEDDING_API_KEY" \
  -H 'content-type: application/json' -d '{"model":"BAAI/bge-m3","input":["Olá"]}' \
  | jq '.data[0].embedding | length'
```

### Ollama

```bash
ollama pull bge-m3
```

Use `EMBEDDING_BASE_URL=http://<host>:11434/v1` and `EMBEDDING_MODEL=bge-m3`.

`<host>` is seen from the API container: `localhost` there is the container itself. For a server on the
same machine use `host.docker.internal` (Docker Desktop).

## Using `nomic-embed-text`

```dotenv
EMBEDDING_MODEL=nomic-embed-text
EMBEDDING_DIMENSIONS=768
EMBEDDING_DOCUMENT_PREFIX="search_document: "
EMBEDDING_QUERY_PREFIX="search_query: "
QDRANT_COLLECTION=knowledge_base_nomic
```

The prefixes are not optional: the model was trained with them. Keep the quotes, because of the space
at the end.

## Changing the model requires indexing everything again

> **Warning.** Never point an existing collection at another model.

An embedding only means something in relation to others **of the same model**. Each model learns its
own space: position 17 of a `bge-m3` vector has nothing to do with position 17 of another model.

- **Another number of dimensions**: a Qdrant collection has a fixed vector size and refuses the rest.
- **The same number of dimensions**: worse, because nothing fails. Qdrant compares unrelated numbers
  and returns arbitrary passages with plausible scores.

That is why the API stores the model name in the collection and refuses to start if the model or the
dimensions differ. The comparison uses the text of `EMBEDDING_MODEL`: `bge-m3` and `BAAI/bge-m3` count
as different, so keep the same name when you move to another server. Quantizations of one model (Q8,
FP16) are close enough to be mixed; changing the prefixes also requires indexing again, and that is
**not** detected.

To change:

1. Set the new model, dimensions, prefixes **and a new `QDRANT_COLLECTION`**.
2. Start the API; it creates the collection with the right size.
3. Send all documents again from their original sources. They get new ids.
4. Check the results and the `score_threshold`: each model spreads its scores differently.
5. Delete the previous collection when it is no longer needed. Until then, going back is only a matter
   of restoring the settings.
