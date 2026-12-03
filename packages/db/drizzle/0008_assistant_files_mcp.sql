CREATE TABLE "assistant_files" (
	"user_id" text NOT NULL,
	"path" text NOT NULL,
	"content" text NOT NULL,
	"size" integer NOT NULL,
	"provenance" text NOT NULL,
	"updated_at" bigint NOT NULL,
	CONSTRAINT "assistant_files_user_id_path_pk" PRIMARY KEY("user_id","path")
);
--> statement-breakpoint
CREATE TABLE "assistant_mcp_servers" (
	"user_id" text NOT NULL,
	"name" text NOT NULL,
	"url" text NOT NULL,
	"sealed_token" text,
	"token_last4" text,
	"enabled" boolean DEFAULT false NOT NULL,
	"tools" text DEFAULT '[]' NOT NULL,
	"checked_at" bigint,
	"check_error" text,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL,
	CONSTRAINT "assistant_mcp_servers_user_id_name_pk" PRIMARY KEY("user_id","name")
);
--> statement-breakpoint
ALTER TABLE "assistant_settings" ADD COLUMN "chore_model" text;--> statement-breakpoint
ALTER TABLE "assistant_files" ADD CONSTRAINT "assistant_files_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assistant_mcp_servers" ADD CONSTRAINT "assistant_mcp_servers_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;