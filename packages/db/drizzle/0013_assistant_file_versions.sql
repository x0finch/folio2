CREATE TABLE "assistant_file_versions" (
	"seq" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "assistant_file_versions_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"user_id" text NOT NULL,
	"path" text NOT NULL,
	"content" text NOT NULL,
	"provenance" text NOT NULL,
	"updated_at" bigint NOT NULL
);
--> statement-breakpoint
ALTER TABLE "assistant_file_versions" ADD CONSTRAINT "assistant_file_versions_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "assistant_file_versions_user_path_idx" ON "assistant_file_versions" USING btree ("user_id","path","seq");