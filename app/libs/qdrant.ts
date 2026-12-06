/**
 * QDRANT VECTOR DATABASE CLIENT
 *
 * WHAT IS QDRANT?
 * Qdrant is a vector database that stores and searches high-dimensional embeddings.
 * Think of it as a specialized database optimized for "similarity search" rather than
 * exact matches like traditional databases.
 *
 * WHY DO WE NEED IT?
 * When you embed text using OpenAI (convert text to numbers), you get a 512-dimensional
 * vector. Qdrant stores these vectors and can quickly find the most similar ones using
 * mathematical distance calculations (cosine similarity).
 *
 * HOW IT WORKS:
 * 1. You upload vectors with metadata (the actual text, source URL, etc.)
 * 2. When a user asks a question, you convert their question to a vector
 * 3. Qdrant finds the closest matching vectors in the database
 * 4. You use those results as context for your LLM to generate an answer
 *
 * CLOUD vs LOCAL:
 * - Cloud (what we use): Qdrant hosts the database for you at a URL
 * - Local: You can run Qdrant on your machine with Docker
 *
 * Learn more: https://qdrant.tech/documentation/
 */

import dotenv from "dotenv";
import {
  QdrantClient,
  QdrantClientResourceExhaustedError,
  QdrantClientTimeoutError,
  type Schemas,
} from "@qdrant/js-client-rest";

// Load environment variables when running scripts (Next.js loads them automatically)
if (typeof window === "undefined" && !process.env.NEXT_RUNTIME) {
  dotenv.config();
}

/**
 * REQUEST TIMEOUT
 *
 * Left unset, the client waits up to 300 seconds for a response, so a stalled
 * cluster would hold a chat request open for minutes. Inside the app a request
 * gives up after 10 seconds and then fails like any other Qdrant error.
 *
 * Local scripts (collection setup, transcript upload) are not answering a
 * visitor and wait for each write to be applied, so they get a longer limit.
 * NEXT_RUNTIME is only set when the code runs inside Next.js.
 */
const QDRANT_TIMEOUT_MS = process.env.NEXT_RUNTIME ? 10_000 : 60_000;

/**
 * Initialize Qdrant client with cloud credentials.
 *
 * The client connects to your Qdrant cloud instance using:
 * - url: Your unique Qdrant cluster endpoint
 * - apiKey: Authentication key to access your data
 * - timeout: How long to wait for a response, in milliseconds
 *
 * This client will be used throughout the app to:
 * - Upload embeddings (upsert operation)
 * - Search for similar vectors (search operation)
 * - Manage collections (create, delete)
 */
export const qdrantClient = new QdrantClient({
  url: process.env.QDRANT_URL!,
  apiKey: process.env.QDRANT_API_KEY,
  timeout: QDRANT_TIMEOUT_MS,
});

// Import types for helper functions
import type { Chunk, YouTubeTranscript } from "./chunking";

/**
 * COLLECTION NAMES
 *
 * We use separate collections for different content types because:
 * - Different metadata schemas (articles have title/author; posts have likes)
 * - Different retrieval patterns (may want to search only articles or only posts)
 * - Easier to manage and scale independently
 * - Can apply different indexing strategies per collection
 */
export const TRANSCRIPTS_COLLECTION = "transcripts";

/**
 * COLLECTION SETTINGS THE APP DEPENDS ON
 *
 * - Vector size 512: queries and chunks are embedded with text-embedding-3-small
 *   at 512 dimensions, and a collection only accepts vectors of its own size.
 * - Cosine distance: the similarity threshold in the guardrails assumes it.
 * - Keyword index on `channelName`: the chat search filters on this field to
 *   stay within one mentor's content. The cluster runs in strict mode, which
 *   refuses filters on fields that have no index.
 */
export const TRANSCRIPTS_VECTOR_SIZE = 512;
export const TRANSCRIPTS_DISTANCE = "Cosine";
export const CHANNEL_NAME_FIELD = "channelName";

/**
 * HTTP status of a failed Qdrant call, when the cluster answered at all.
 */
export function getQdrantErrorStatus(error: unknown): number | undefined {
  const status = (error as { status?: unknown } | null | undefined)?.status;
  return typeof status === "number" ? status : undefined;
}

/**
 * One-line description of a failed Qdrant call, for logs.
 *
 * The raw client error carries the cluster URL, the response headers and the
 * response body, so this reports only the HTTP status, or the kind of failure
 * when there was no response.
 */
export function describeQdrantError(error: unknown): string {
  if (error instanceof QdrantClientTimeoutError) {
    return `no response within ${QDRANT_TIMEOUT_MS / 1000} s`;
  }
  if (error instanceof QdrantClientResourceExhaustedError) {
    return "HTTP 429 rate limited";
  }

  const status = getQdrantErrorStatus(error);
  if (status !== undefined) {
    const statusText = (error as { statusText?: unknown }).statusText;
    return typeof statusText === "string" && statusText
      ? `HTTP ${status} ${statusText}`
      : `HTTP ${status}`;
  }

  // Network failures ("fetch failed") carry the reason as a code on `cause`.
  const code = (error as { cause?: { code?: unknown } } | null | undefined)
    ?.cause?.code;
  if (typeof code === "string") return `network error (${code})`;

  return error instanceof Error ? error.name : "unknown error";
}

/**
 * Settings of a collection's default (unnamed) vector, which is the one the
 * app searches and uploads to.
 *
 * Qdrant reports them either directly as { size, distance } or under the
 * empty name "" (the form used by collections created in the Qdrant Cloud UI).
 */
function getDefaultVectorParams(
  vectors: Schemas["CollectionParams"]["vectors"],
): Schemas["VectorParams"] | undefined {
  if (!vectors) return undefined;
  if (typeof vectors.size === "number") {
    return vectors as Schemas["VectorParams"];
  }
  return (vectors as Record<string, Schemas["VectorParams"] | undefined>)[""];
}

/**
 * Outcome of ensureTranscriptsCollection().
 */
export interface TranscriptsSetupResult {
  collection: "created" | "exists";
  channelNameIndex: "created" | "exists" | "not created";
  /**
   * Differences between what already exists and what the app expects.
   * Nothing is created or changed once a difference is found.
   */
  problems: string[];
}

/**
 * Creates whatever the app needs in Qdrant that does not exist yet: the
 * "transcripts" collection and the keyword index on `channelName`.
 *
 * SAFE TO REPEAT:
 * Existing pieces are left exactly as they are; nothing is deleted or modified.
 * When both already exist, this only reads.
 *
 * Creating either piece is a write, so it needs a write-capable API key.
 */
export async function ensureTranscriptsCollection(): Promise<TranscriptsSetupResult> {
  const result: TranscriptsSetupResult = {
    collection: "exists",
    channelNameIndex: "not created",
    problems: [],
  };

  // 1. The collection itself
  const { exists } = await qdrantClient.collectionExists(
    TRANSCRIPTS_COLLECTION,
  );

  if (!exists) {
    await qdrantClient.createCollection(TRANSCRIPTS_COLLECTION, {
      vectors: {
        size: TRANSCRIPTS_VECTOR_SIZE,
        distance: TRANSCRIPTS_DISTANCE,
      },
    });
    result.collection = "created";
  }

  const info = await qdrantClient.getCollection(TRANSCRIPTS_COLLECTION);

  // An existing collection is never altered, only checked.
  const defaultVector = getDefaultVectorParams(info.config.params.vectors);
  if (
    defaultVector?.size !== TRANSCRIPTS_VECTOR_SIZE ||
    defaultVector?.distance !== TRANSCRIPTS_DISTANCE
  ) {
    result.problems.push(
      `Collection "${TRANSCRIPTS_COLLECTION}" has vector settings ${JSON.stringify(info.config.params.vectors)}, ` +
        `but the app needs a default (unnamed) vector with size ${TRANSCRIPTS_VECTOR_SIZE} and distance ${TRANSCRIPTS_DISTANCE}.`,
    );
    return result;
  }

  // 2. The keyword index the chat search filters on
  const existingIndex = info.payload_schema[CHANNEL_NAME_FIELD];

  if (!existingIndex) {
    await qdrantClient.createPayloadIndex(TRANSCRIPTS_COLLECTION, {
      field_name: CHANNEL_NAME_FIELD,
      field_schema: "keyword",
      wait: true,
    });
    result.channelNameIndex = "created";
  } else if (existingIndex.data_type === "keyword") {
    result.channelNameIndex = "exists";
  } else {
    result.problems.push(
      `Field "${CHANNEL_NAME_FIELD}" is indexed as "${existingIndex.data_type}", but the app needs a "keyword" index.`,
    );
  }

  return result;
}

/**
 * Number of points stored in the transcripts collection, or null when the
 * collection does not exist. Read-only.
 */
export async function countTranscriptPoints(): Promise<number | null> {
  const { exists } = await qdrantClient.collectionExists(
    TRANSCRIPTS_COLLECTION,
  );
  if (!exists) return null;

  const { count } = await qdrantClient.count(TRANSCRIPTS_COLLECTION, {
    exact: true,
  });
  return count;
}

/**
 * Upserts transcript chunks to the Qdrant "transcripts" collection.
 *
 * WHY CHUNK TRANSCRIPTS?
 * YouTube transcripts are long (5,000-50,000+ characters) and need chunking for:
 * - Precise retrieval: Return only the relevant section, not the whole transcript
 * - Semantic coherence: Spoken content is less dense than written, needs larger chunks
 * - Context preservation: 200-char overlap captures pronoun resolution in speech
 *
 * CHUNK PARAMETERS:
 * - Size: 1000 characters (2x article chunks because spoken content is ~2x less dense)
 * - Overlap: 200 characters (captures pronoun antecedents in conversational speech)
 *
 * @param chunks - Array of text chunks with metadata (from chunkText())
 * @param embeddings - Array of 512-dimensional vectors (from OpenAI)
 * @param transcript - Original transcript metadata for enriching each chunk
 */
export async function upsertTranscriptChunks(
  chunks: Chunk[],
  embeddings: number[][],
  transcript: Omit<YouTubeTranscript, "text">,
): Promise<void> {
  const points = chunks.map((chunk, index) => ({
    id: crypto.randomUUID(),
    vector: embeddings[index],
    payload: {
      // Chunk-level metadata
      ...chunk.metadata,
      content: chunk.content,
      // Transcript-level metadata for filtering and attribution
      videoId: transcript.videoId,
      videoUrl: transcript.videoUrl,
      channelName: transcript.channelName,
      channelUrl: transcript.channelUrl,
      title: transcript.title,
      viewCount: transcript.viewCount,
      duration: transcript.duration,
      publishedTime: transcript.publishedTime,
      contentType: "transcript",
    },
  }));

  await qdrantClient.upsert(TRANSCRIPTS_COLLECTION, {
    wait: true,
    points,
  });
}
