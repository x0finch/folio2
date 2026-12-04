-- Memories, goals, the profile and skills become plain files the assistant reads and writes itself.
-- Each insert appends to a file the user already has at that path rather than replace it.
INSERT INTO "assistant_files" ("user_id", "path", "content", "size", "provenance", "updated_at")
SELECT "user_id", 'memory/notes.md', "content", octet_length("content"), 'self', "updated_at"
FROM (
	SELECT "user_id", max("updated_at") AS "updated_at",
		string_agg(
			'- ' || regexp_replace(btrim("text"), '\s*\n\s*', ' ', 'g')
				|| CASE WHEN "expires_at" IS NULL THEN ''
					ELSE ' (until ' || to_char(to_timestamp("expires_at" / 1000.0) AT TIME ZONE 'UTC', 'YYYY-MM-DD') || ')' END,
			E'\n' ORDER BY "importance" DESC, "updated_at" DESC
		) || E'\n' AS "content"
	FROM "assistant_memories" WHERE btrim("text") <> '' GROUP BY "user_id"
) AS "memories"
ON CONFLICT ("user_id", "path") DO UPDATE SET
	"content" = "assistant_files"."content" || E'\n' || excluded."content",
	"size" = octet_length("assistant_files"."content" || E'\n' || excluded."content");--> statement-breakpoint
INSERT INTO "assistant_files" ("user_id", "path", "content", "size", "provenance", "updated_at")
SELECT "user_id", CASE "namespace" WHEN 'goals' THEN 'memory/goals.md' ELSE 'memory/profile.md' END,
	btrim("body") || E'\n', octet_length(btrim("body") || E'\n'), "provenance", "updated_at"
FROM "assistant_docs"
WHERE (("namespace" = 'goals' AND "key" = 'current') OR ("namespace" = 'profile' AND "key" = 'owner'))
	AND btrim("body") <> ''
ON CONFLICT ("user_id", "path") DO UPDATE SET
	"content" = "assistant_files"."content" || E'\n' || excluded."content",
	"size" = octet_length("assistant_files"."content" || E'\n' || excluded."content");--> statement-breakpoint
CREATE TEMPORARY TABLE "skill_moves" AS
SELECT "user_id", "key", "skill", "provenance", "updated_at",
	CASE WHEN count(*) OVER (PARTITION BY "user_id", "slug") > 1 THEN "slug" || '-' || "key" ELSE "slug" END AS "name"
FROM (
	SELECT "user_id", "key", "skill", "provenance", "updated_at",
		coalesce(nullif(left(btrim(regexp_replace(lower("skill"->>'name'), '[^a-z0-9]+', '-', 'g'), '-'), 60), ''), 'skill-' || "key") AS "slug"
	FROM (
		SELECT "user_id", "key", "provenance", "updated_at", CASE WHEN "body" IS JSON OBJECT THEN "body"::json END AS "skill"
		FROM "assistant_docs" WHERE "namespace" = 'skills'
	) AS "parsed"
	WHERE "skill" IS NOT NULL
) AS "named";--> statement-breakpoint
INSERT INTO "assistant_files" ("user_id", "path", "content", "size", "provenance", "updated_at")
SELECT "user_id", 'skills/' || "name" || '.md', "content", octet_length("content"), "provenance", "updated_at"
FROM (
	SELECT "user_id", "name", "provenance", "updated_at",
		coalesce(nullif(btrim("skill"->>'description'), ''), "skill"->>'name') || E'\n\n'
			|| '# ' || ("skill"->>'name') || E'\n\n'
			|| coalesce("skill"->>'body', '')
			|| CASE WHEN "skill"->>'enabled' = 'false' THEN E'\n\nDisabled by the user: do not follow it until they enable it again.' ELSE '' END
			|| coalesce((
				SELECT string_agg(E'\n\n## ' || ("attachment"->>'name') || E'\n\n' || ("attachment"->>'text'), '')
				FROM json_array_elements(CASE WHEN json_typeof("skill"->'attachments') = 'array' THEN "skill"->'attachments' ELSE '[]'::json END) AS "attachment"
			), '') || E'\n' AS "content"
	FROM "skill_moves"
) AS "skills"
ON CONFLICT ("user_id", "path") DO UPDATE SET
	"content" = "assistant_files"."content" || E'\n' || excluded."content",
	"size" = octet_length("assistant_files"."content" || E'\n' || excluded."content");--> statement-breakpoint
-- A wake-up named its skill by the document's key and its request by a memory id; now by the
-- skill's name, and by whether the user asked for it.
UPDATE "assistant_events" AS "event" SET "payload" = (
	("event"."payload"::jsonb - 'memory' - 'skill')
		|| CASE WHEN "event"."payload"::jsonb ? 'memory' THEN '{"requested": true}'::jsonb ELSE '{}'::jsonb END
		|| coalesce((
			SELECT jsonb_build_object('skill', "move"."name") FROM "skill_moves" AS "move"
			WHERE "move"."user_id" = "event"."user_id" AND "move"."key" = "event"."payload"::jsonb->>'skill'
		), CASE WHEN "event"."payload"::jsonb ? 'skill' THEN jsonb_build_object('skill', "event"."payload"::jsonb->'skill') ELSE '{}'::jsonb END)
)::text
WHERE "event"."payload" IS JSON OBJECT AND ("event"."payload"::jsonb ? 'memory' OR "event"."payload"::jsonb ? 'skill');--> statement-breakpoint
DROP TABLE "skill_moves";--> statement-breakpoint
INSERT INTO "assistant_files" ("user_id", "path", "content", "size", "provenance", "updated_at")
SELECT "user_id", 'memory/MEMORY.md', "content", octet_length("content"), 'self', "updated_at"
FROM (
	SELECT "user_id", max("updated_at") AS "updated_at",
		string_agg(
			CASE "path"
				WHEN 'memory/notes.md' THEN '- [Notes](notes.md): what the user said and what you learned about them'
				WHEN 'memory/goals.md' THEN '- [Goals](goals.md): what the user wants their money to achieve'
				ELSE '- [Profile](profile.md): your understanding of the user'
			END, E'\n' ORDER BY "path"
		) || E'\n' AS "content"
	FROM "assistant_files"
	WHERE "path" IN ('memory/notes.md', 'memory/goals.md', 'memory/profile.md')
	GROUP BY "user_id"
) AS "indexes"
ON CONFLICT ("user_id", "path") DO UPDATE SET
	"content" = "assistant_files"."content" || E'\n' || excluded."content",
	"size" = octet_length("assistant_files"."content" || E'\n' || excluded."content");--> statement-breakpoint
DELETE FROM "assistant_docs" WHERE "namespace" IN ('goals', 'profile', 'skills', 'skill-use', 'dreaming');--> statement-breakpoint
DROP TABLE "assistant_memories" CASCADE;--> statement-breakpoint
DROP FUNCTION "assistant_memory_terms"(text);
