CREATE TABLE "assistant_channels" (
	"user_id" text NOT NULL,
	"kind" text NOT NULL,
	"target" text,
	"label" text,
	"sealed_secret" text,
	"secret_last4" text,
	"hook_id" text,
	"hook_secret_hash" text,
	"link_code_hash" text,
	"link_expires_at" bigint,
	"linked_at" bigint,
	"is_default" boolean DEFAULT false NOT NULL,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL,
	CONSTRAINT "assistant_channels_user_id_kind_pk" PRIMARY KEY("user_id","kind"),
	CONSTRAINT "assistant_channels_hook_id_unique" UNIQUE("hook_id")
);
--> statement-breakpoint
ALTER TABLE "assistant_channels" ADD CONSTRAINT "assistant_channels_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "assistant_channels_user_default_uidx" ON "assistant_channels" USING btree ("user_id") WHERE "assistant_channels"."is_default";