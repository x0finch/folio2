CREATE TABLE "assistant_series" (
	"user_id" text NOT NULL,
	"name" text NOT NULL,
	"unit" text NOT NULL,
	"description" text NOT NULL,
	"source" text NOT NULL,
	"provenance" text NOT NULL,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL,
	CONSTRAINT "assistant_series_user_id_name_pk" PRIMARY KEY("user_id","name")
);
--> statement-breakpoint
CREATE TABLE "assistant_series_points" (
	"user_id" text NOT NULL,
	"series" text NOT NULL,
	"at" bigint NOT NULL,
	"value" double precision NOT NULL,
	"source" text,
	CONSTRAINT "assistant_series_points_user_id_series_at_pk" PRIMARY KEY("user_id","series","at")
);
--> statement-breakpoint
ALTER TABLE "assistant_series" ADD CONSTRAINT "assistant_series_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assistant_series_points" ADD CONSTRAINT "assistant_series_points_user_id_series_assistant_series_user_id_name_fk" FOREIGN KEY ("user_id","series") REFERENCES "public"."assistant_series"("user_id","name") ON DELETE cascade ON UPDATE no action;