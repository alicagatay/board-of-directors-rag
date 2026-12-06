/**
 * COLLECTION SETUP SCRIPT - Preparing Qdrant for the Board of Directors app
 *
 * WHAT THIS SCRIPT DOES:
 * Creates the two things the app needs in Qdrant before any transcript can be
 * uploaded or searched:
 * 1. The "transcripts" collection (512-dimensional vectors, cosine distance)
 * 2. A keyword payload index on `channelName`
 *
 * WHY THE INDEX?
 * The chat search filters on `channelName` so that each mentor only answers from
 * their own videos. The cluster runs in strict mode, which refuses filters on
 * fields that have no index - without it every search fails.
 *
 * SAFE TO RE-RUN:
 * Whatever already exists is left exactly as it is. Nothing is deleted or
 * modified. If an existing collection or index does not match what the app
 * expects, the script says so and changes nothing.
 *
 * WHEN TO RUN:
 * Once on a new or rebuilt cluster, before `yarn upload:transcripts`.
 *
 * API KEY:
 * Creating a collection or an index is a write. The key in .env and in Vercel is
 * read-only, so supply a write-capable key for this run only (see .env.example):
 *   QDRANT_API_KEY=<write-capable key> yarn setup:collection
 *
 * USAGE:
 * Run: yarn setup:collection
 */

import dotenv from "dotenv";
dotenv.config();

import {
  CHANNEL_NAME_FIELD,
  TRANSCRIPTS_COLLECTION,
  TRANSCRIPTS_DISTANCE,
  TRANSCRIPTS_VECTOR_SIZE,
  countTranscriptPoints,
  describeQdrantError,
  ensureTranscriptsCollection,
  getQdrantErrorStatus,
} from "../libs/qdrant";

async function main() {
  console.log("🔧 Setting up Qdrant for the Board of Directors app...\n");
  console.log("─".repeat(60) + "\n");

  try {
    const result = await ensureTranscriptsCollection();

    console.log(
      result.collection === "created"
        ? `  ✅ Collection "${TRANSCRIPTS_COLLECTION}": created (${TRANSCRIPTS_VECTOR_SIZE} dimensions, ${TRANSCRIPTS_DISTANCE})`
        : `  ⏭️  Collection "${TRANSCRIPTS_COLLECTION}": already exists, left as it is`,
    );

    if (result.channelNameIndex === "created") {
      console.log(
        `  ✅ Payload index on "${CHANNEL_NAME_FIELD}": created (keyword)`,
      );
    } else if (result.channelNameIndex === "exists") {
      console.log(
        `  ⏭️  Payload index on "${CHANNEL_NAME_FIELD}": already exists, left as it is`,
      );
    }

    if (result.problems.length > 0) {
      console.error("\n❌ Found something the app cannot work with:\n");
      for (const problem of result.problems) {
        console.error(`   - ${problem}`);
      }
      console.error("\n   Nothing was changed.");
      process.exit(1);
    }

    const points = (await countTranscriptPoints()) ?? 0;

    console.log("\n" + "─".repeat(60) + "\n");
    console.log("✅ Qdrant is ready.\n");
    console.log(
      points === 0
        ? "   The collection is empty. Next: yarn upload:transcripts"
        : `   The collection holds ${points.toLocaleString("en-US")} points.`,
    );
  } catch (error) {
    console.error(`\n❌ Setup failed: ${describeQdrantError(error)}`);

    const status = getQdrantErrorStatus(error);
    if (status === 401 || status === 403) {
      console.error(
        "   The API key in use was refused. Creating a collection or an index needs a\n" +
          "   write-capable key, supplied for this run only (see .env.example):\n" +
          "     QDRANT_API_KEY=<write-capable key> yarn setup:collection",
      );
    } else {
      console.error(error);
    }

    process.exit(1);
  }
}

main();
