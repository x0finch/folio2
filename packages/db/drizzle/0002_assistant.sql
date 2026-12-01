CREATE TABLE "assistant_doc_versions" (
	"seq" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "assistant_doc_versions_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"user_id" text NOT NULL,
	"namespace" text NOT NULL,
	"key" text NOT NULL,
	"body" text NOT NULL,
	"version" integer NOT NULL,
	"provenance" text NOT NULL,
	"updated_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "assistant_docs" (
	"user_id" text NOT NULL,
	"namespace" text NOT NULL,
	"key" text NOT NULL,
	"seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "assistant_docs_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"body" text NOT NULL,
	"version" integer NOT NULL,
	"provenance" text NOT NULL,
	"updated_at" bigint NOT NULL,
	CONSTRAINT "assistant_docs_user_id_namespace_key_pk" PRIMARY KEY("user_id","namespace","key")
);
--> statement-breakpoint
CREATE TABLE "assistant_events" (
	"user_id" text NOT NULL,
	"id" text NOT NULL,
	"seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "assistant_events_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"kind" text NOT NULL,
	"thread" text NOT NULL,
	"provenance" text NOT NULL,
	"due_at" bigint NOT NULL,
	"created_at" bigint NOT NULL,
	"status" text NOT NULL,
	"attempts" integer NOT NULL,
	"claimed_at" bigint,
	"text" text,
	"source" text,
	"payload" text,
	"reason" text,
	"model" text,
	CONSTRAINT "assistant_events_user_id_id_pk" PRIMARY KEY("user_id","id")
);
--> statement-breakpoint
CREATE TABLE "assistant_messages" (
	"user_id" text NOT NULL,
	"id" text NOT NULL,
	"seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "assistant_messages_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"thread" text NOT NULL,
	"recipient" text NOT NULL,
	"text" text NOT NULL,
	"provenance" text NOT NULL,
	"run_id" text NOT NULL,
	"reply" boolean NOT NULL,
	"system" boolean,
	"urgent" boolean,
	"status" text NOT NULL,
	"attempts" integer NOT NULL,
	"due_at" bigint NOT NULL,
	"created_at" bigint NOT NULL,
	"sent_at" bigint,
	"reason" text,
	CONSTRAINT "assistant_messages_user_id_id_pk" PRIMARY KEY("user_id","id")
);
--> statement-breakpoint
CREATE TABLE "assistant_runs" (
	"seq" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "assistant_runs_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"user_id" text NOT NULL,
	"id" text NOT NULL,
	"kind" text NOT NULL,
	"thread" text NOT NULL,
	"provenance" text NOT NULL,
	"event_ids" text NOT NULL,
	"started_at" bigint NOT NULL,
	"ended_at" bigint NOT NULL,
	"status" text NOT NULL,
	"error" text,
	"input_tokens" bigint NOT NULL,
	"output_tokens" bigint NOT NULL,
	"tool_calls" text NOT NULL,
	"message_ids" text NOT NULL,
	"summary" text NOT NULL,
	"model" text
);
--> statement-breakpoint
CREATE TABLE "assistant_settings" (
	"user_id" text PRIMARY KEY NOT NULL,
	"default_model" text,
	"time_zone" text,
	"currency" text,
	"updated_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "model_keys" (
	"user_id" text NOT NULL,
	"provider" text NOT NULL,
	"sealed_key" text NOT NULL,
	"last4" text NOT NULL,
	"updated_at" bigint NOT NULL,
	"checked_at" bigint,
	"check_ok" boolean,
	"check_detail" text,
	CONSTRAINT "model_keys_user_id_provider_pk" PRIMARY KEY("user_id","provider")
);
--> statement-breakpoint
ALTER TABLE "assistant_doc_versions" ADD CONSTRAINT "assistant_doc_versions_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assistant_docs" ADD CONSTRAINT "assistant_docs_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assistant_events" ADD CONSTRAINT "assistant_events_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assistant_messages" ADD CONSTRAINT "assistant_messages_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assistant_runs" ADD CONSTRAINT "assistant_runs_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assistant_settings" ADD CONSTRAINT "assistant_settings_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "model_keys" ADD CONSTRAINT "model_keys_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "assistant_doc_versions_user_doc_idx" ON "assistant_doc_versions" USING btree ("user_id","namespace","key","seq");--> statement-breakpoint
CREATE INDEX "assistant_events_user_status_due_idx" ON "assistant_events" USING btree ("user_id","status","due_at");--> statement-breakpoint
CREATE INDEX "assistant_messages_user_status_due_idx" ON "assistant_messages" USING btree ("user_id","status","due_at");--> statement-breakpoint
CREATE INDEX "assistant_runs_user_seq_idx" ON "assistant_runs" USING btree ("user_id","seq");