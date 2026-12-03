-- CJK is written without spaces, so whole runs would be one search word: add every pair of adjacent
-- characters as a word of its own.
CREATE FUNCTION assistant_memory_terms(body text) RETURNS text LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
	SELECT lower(body) || coalesce(' ' || (
		SELECT string_agg(substr(body, i, 2), ' ')
		FROM generate_series(1, length(body) - 1) AS i
		WHERE substr(body, i, 2) ~ '^[぀-ヿ㐀-䶿一-鿿가-힯]{2}$'
	), '')
$$;
--> statement-breakpoint
CREATE TABLE "assistant_memories" (
	"user_id" text NOT NULL,
	"id" text NOT NULL,
	"text" text NOT NULL,
	"source" text NOT NULL,
	"importance" integer NOT NULL,
	"expires_at" bigint,
	"provenance" text NOT NULL,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL,
	"last_used_at" bigint,
	"search" "tsvector" GENERATED ALWAYS AS (to_tsvector('english'::regconfig, assistant_memory_terms("text"))) STORED,
	CONSTRAINT "assistant_memories_user_id_id_pk" PRIMARY KEY("user_id","id")
);
--> statement-breakpoint
ALTER TABLE "assistant_events" ADD COLUMN "private" boolean;--> statement-breakpoint
ALTER TABLE "assistant_messages" ADD COLUMN "private" boolean;--> statement-breakpoint
ALTER TABLE "assistant_runs" ADD COLUMN "private" boolean;--> statement-breakpoint
ALTER TABLE "assistant_memories" ADD CONSTRAINT "assistant_memories_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "assistant_memories_search_idx" ON "assistant_memories" USING gin ("search");--> statement-breakpoint
-- Notes become memories (pinned ones as important) and the owner-profile note becomes the profile.
INSERT INTO "assistant_memories" ("user_id", "id", "text", "source", "importance", "provenance", "created_at", "updated_at")
SELECT "user_id", substr(md5("key"), 1, 8), "note"->>'text', 'bot',
	CASE WHEN "note"->>'pinned' = 'true' THEN 4 ELSE 3 END,
	"provenance", "updated_at", "updated_at"
FROM (
	SELECT "user_id", "key", "provenance", "updated_at", CASE WHEN "body" IS JSON OBJECT THEN "body"::json END AS "note"
	FROM "assistant_docs" WHERE "namespace" = 'notes' AND "key" <> 'owner-profile'
) AS "notes"
WHERE coalesce(btrim("note"->>'text'), '') <> ''
ON CONFLICT DO NOTHING;--> statement-breakpoint
INSERT INTO "assistant_docs" ("user_id", "namespace", "key", "body", "version", "provenance", "updated_at")
SELECT "user_id", 'profile', 'owner', "note"->>'text', 1, "provenance", "updated_at"
FROM (
	SELECT "user_id", "provenance", "updated_at", CASE WHEN "body" IS JSON OBJECT THEN "body"::json END AS "note"
	FROM "assistant_docs" WHERE "namespace" = 'notes' AND "key" = 'owner-profile'
) AS "profile"
WHERE coalesce(btrim("note"->>'text'), '') <> ''
ON CONFLICT DO NOTHING;--> statement-breakpoint
DELETE FROM "assistant_docs" WHERE "namespace" = 'notes' OR ("namespace" = 'dreaming' AND "key" = 'snapshot');
