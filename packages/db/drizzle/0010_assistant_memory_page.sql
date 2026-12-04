-- Memory becomes one page, memory/MEMORY.md. Each index line that points to another memory file
-- is replaced by that file's text; files no line points to are appended; then they are removed.
CREATE TEMPORARY TABLE "memory_parts" AS
SELECT "user_id", "path", btrim("content", E' \t\r\n') AS "text", "updated_at"
FROM "assistant_files"
WHERE "path" LIKE 'memory/%' AND "path" <> 'memory/MEMORY.md';--> statement-breakpoint
CREATE TEMPORARY TABLE "memory_lines" AS
SELECT "page"."user_id", "line"."n", "line"."text",
	CASE WHEN "line"."link" LIKE 'memory/%' THEN "line"."link" ELSE 'memory/' || "line"."link" END AS "target"
FROM "assistant_files" AS "page"
CROSS JOIN LATERAL (
	SELECT "split"."n", "split"."text", (regexp_match("split"."text", '\]\(([^)\s]+)\)'))[1] AS "link"
	FROM regexp_split_to_table("page"."content", E'\n') WITH ORDINALITY AS "split"("text", "n")
) AS "line"
WHERE "page"."path" = 'memory/MEMORY.md'
	AND "page"."user_id" IN (SELECT "user_id" FROM "memory_parts");--> statement-breakpoint
INSERT INTO "assistant_files" ("user_id", "path", "content", "size", "provenance", "updated_at")
SELECT "user_id", 'memory/MEMORY.md', "content", octet_length("content"), 'self', "updated_at"
FROM (
	SELECT "user_id",
		btrim(string_agg("text", E'\n' ORDER BY "tail", "n"), E' \t\r\n') || E'\n' AS "content",
		(SELECT max("updated_at") FROM "memory_parts" AS "part" WHERE "part"."user_id" = "piece"."user_id") AS "updated_at"
	FROM (
		SELECT "line"."user_id", 0 AS "tail", "line"."n", coalesce("part"."text", "line"."text") AS "text"
		FROM "memory_lines" AS "line"
		LEFT JOIN "memory_parts" AS "part" ON "part"."user_id" = "line"."user_id" AND "part"."path" = "line"."target"
		UNION ALL
		SELECT "part"."user_id", 1, row_number() OVER (PARTITION BY "part"."user_id" ORDER BY "part"."path"), "part"."text"
		FROM "memory_parts" AS "part"
		WHERE NOT EXISTS (
			SELECT 1 FROM "memory_lines" AS "line"
			WHERE "line"."user_id" = "part"."user_id" AND "line"."target" = "part"."path"
		)
	) AS "piece"
	GROUP BY "user_id"
) AS "pages"
ON CONFLICT ("user_id", "path") DO UPDATE SET
	"content" = excluded."content",
	"size" = excluded."size",
	"provenance" = excluded."provenance",
	"updated_at" = greatest("assistant_files"."updated_at", excluded."updated_at");--> statement-breakpoint
DELETE FROM "assistant_files" AS "file"
USING "memory_parts" AS "part"
WHERE "file"."user_id" = "part"."user_id" AND "file"."path" = "part"."path";--> statement-breakpoint
DROP TABLE "memory_lines";--> statement-breakpoint
DROP TABLE "memory_parts";
