CREATE TABLE "assistant_inboxes" (
	"user_id" text NOT NULL,
	"watch_id" text NOT NULL,
	"token_hash" text NOT NULL,
	"created_at" bigint NOT NULL,
	CONSTRAINT "assistant_inboxes_user_id_watch_id_pk" PRIMARY KEY("user_id","watch_id"),
	CONSTRAINT "assistant_inboxes_token_hash_unique" UNIQUE("token_hash")
);
--> statement-breakpoint
ALTER TABLE "assistant_inboxes" ADD CONSTRAINT "assistant_inboxes_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;