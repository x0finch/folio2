CREATE TABLE "account_daily_totals" (
	"account_id" text NOT NULL,
	"day" bigint NOT NULL,
	"open_usd" double precision NOT NULL,
	"open_at" bigint NOT NULL,
	"min_usd" double precision NOT NULL,
	"min_at" bigint NOT NULL,
	"max_usd" double precision NOT NULL,
	"max_at" bigint NOT NULL,
	"close_usd" double precision NOT NULL,
	"close_at" bigint NOT NULL,
	CONSTRAINT "account_daily_totals_account_id_day_pk" PRIMARY KEY("account_id","day")
);
--> statement-breakpoint
CREATE TABLE "account_tags" (
	"tag_id" text NOT NULL,
	"account_id" text NOT NULL,
	CONSTRAINT "account_tags_tag_id_account_id_pk" PRIMARY KEY("tag_id","account_id")
);
--> statement-breakpoint
CREATE TABLE "accounts" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"connector_id" text NOT NULL,
	"platform" text,
	"label" text NOT NULL,
	"enc_credentials" text,
	"created_at" bigint NOT NULL,
	"archived_at" bigint
);
--> statement-breakpoint
CREATE TABLE "global_token_ref_index" (
	"chain_ref" text NOT NULL,
	"upstream" text NOT NULL,
	"upstream_local_name" text NOT NULL,
	"updated_at" bigint NOT NULL,
	CONSTRAINT "global_token_ref_index_chain_ref_upstream_pk" PRIMARY KEY("chain_ref","upstream")
);
--> statement-breakpoint
CREATE TABLE "manual_activity" (
	"id" text PRIMARY KEY NOT NULL,
	"account_id" text NOT NULL,
	"token_id" text,
	"kind" text NOT NULL,
	"amount" double precision NOT NULL,
	"price" double precision,
	"fee" double precision,
	"occurred_at" bigint NOT NULL,
	"memo" text,
	"created_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "portfolio_accounts" (
	"portfolio_id" text NOT NULL,
	"account_id" text NOT NULL,
	CONSTRAINT "portfolio_accounts_portfolio_id_account_id_pk" PRIMARY KEY("portfolio_id","account_id")
);
--> statement-breakpoint
CREATE TABLE "portfolios" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"name" text NOT NULL,
	"is_default" boolean DEFAULT false NOT NULL,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"created_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "snapshot_balances" (
	"id" text PRIMARY KEY NOT NULL,
	"snapshot_id" text NOT NULL,
	"amount" double precision NOT NULL,
	"usd_value" double precision NOT NULL,
	"kind" text NOT NULL,
	"self_price" double precision,
	"platform" text,
	"token_id" text NOT NULL,
	"meta_json" text,
	"note" text
);
--> statement-breakpoint
CREATE TABLE "snapshots" (
	"id" text PRIMARY KEY NOT NULL,
	"account_id" text NOT NULL,
	"taken_at" bigint NOT NULL,
	"total_usd" double precision NOT NULL,
	"note" text,
	"seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "snapshots_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1)
);
--> statement-breakpoint
CREATE TABLE "tab_pins" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"kind" text NOT NULL,
	"tag_id" text,
	"account_id" text,
	"connector_id" text,
	"sort_order" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "tags" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"portfolio_id" text NOT NULL,
	"name" text NOT NULL,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"created_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "token_daily_prices" (
	"token_ref" text NOT NULL,
	"day_bucket" integer NOT NULL,
	"unit_price" double precision NOT NULL,
	CONSTRAINT "token_daily_prices_token_ref_day_bucket_pk" PRIMARY KEY("token_ref","day_bucket")
);
--> statement-breakpoint
CREATE TABLE "token_refs" (
	"user_id" text NOT NULL,
	"namer" text NOT NULL,
	"local_name" text NOT NULL,
	"token_id" text NOT NULL,
	CONSTRAINT "token_refs_user_id_namer_local_name_pk" PRIMARY KEY("user_id","namer","local_name")
);
--> statement-breakpoint
CREATE TABLE "tokens" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"symbol" text NOT NULL,
	"name" text NOT NULL,
	"logo" text,
	"provider_logo" text,
	"market_cap_rank" integer,
	"info_expires_at" bigint NOT NULL,
	"unit_price" double precision,
	"change_24h" double precision,
	"price_as_of" bigint,
	"price_expires_at" bigint,
	"self_price" double precision
);
--> statement-breakpoint
CREATE TABLE "user_cache" (
	"user_id" text NOT NULL,
	"k" text NOT NULL,
	"v" text NOT NULL,
	"expires_at" bigint NOT NULL,
	CONSTRAINT "user_cache_user_id_k_pk" PRIMARY KEY("user_id","k")
);
--> statement-breakpoint
CREATE TABLE "user_data_version" (
	"user_id" text PRIMARY KEY NOT NULL,
	"version" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "user_settings" (
	"user_id" text PRIMARY KEY NOT NULL,
	"valuation_mode" text DEFAULT 'self-first' NOT NULL,
	"hide_balances" boolean DEFAULT false NOT NULL,
	"updated_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "account" (
	"id" text PRIMARY KEY NOT NULL,
	"account_id" text NOT NULL,
	"provider_id" text NOT NULL,
	"user_id" text NOT NULL,
	"access_token" text,
	"refresh_token" text,
	"id_token" text,
	"access_token_expires_at" timestamp with time zone,
	"refresh_token_expires_at" timestamp with time zone,
	"scope" text,
	"password" text,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "passkey" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text,
	"public_key" text NOT NULL,
	"user_id" text NOT NULL,
	"credential_id" text NOT NULL,
	"counter" integer NOT NULL,
	"device_type" text NOT NULL,
	"backed_up" boolean NOT NULL,
	"transports" text,
	"created_at" timestamp with time zone,
	"aaguid" text
);
--> statement-breakpoint
CREATE TABLE "session" (
	"id" text PRIMARY KEY NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"token" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"ip_address" text,
	"user_agent" text,
	"user_id" text NOT NULL,
	CONSTRAINT "session_token_unique" UNIQUE("token")
);
--> statement-breakpoint
CREATE TABLE "user" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"email" text NOT NULL,
	"email_verified" boolean DEFAULT false NOT NULL,
	"image" text,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "user_email_unique" UNIQUE("email")
);
--> statement-breakpoint
CREATE TABLE "verification" (
	"id" text PRIMARY KEY NOT NULL,
	"identifier" text NOT NULL,
	"value" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone,
	"updated_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "account_daily_totals" ADD CONSTRAINT "account_daily_totals_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "account_tags" ADD CONSTRAINT "account_tags_tag_id_tags_id_fk" FOREIGN KEY ("tag_id") REFERENCES "public"."tags"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "account_tags" ADD CONSTRAINT "account_tags_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "accounts" ADD CONSTRAINT "accounts_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "manual_activity" ADD CONSTRAINT "manual_activity_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "manual_activity" ADD CONSTRAINT "manual_activity_token_id_tokens_id_fk" FOREIGN KEY ("token_id") REFERENCES "public"."tokens"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "portfolio_accounts" ADD CONSTRAINT "portfolio_accounts_portfolio_id_portfolios_id_fk" FOREIGN KEY ("portfolio_id") REFERENCES "public"."portfolios"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "portfolio_accounts" ADD CONSTRAINT "portfolio_accounts_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "portfolios" ADD CONSTRAINT "portfolios_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "snapshot_balances" ADD CONSTRAINT "snapshot_balances_snapshot_id_snapshots_id_fk" FOREIGN KEY ("snapshot_id") REFERENCES "public"."snapshots"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "snapshots" ADD CONSTRAINT "snapshots_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tab_pins" ADD CONSTRAINT "tab_pins_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tab_pins" ADD CONSTRAINT "tab_pins_tag_id_tags_id_fk" FOREIGN KEY ("tag_id") REFERENCES "public"."tags"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tab_pins" ADD CONSTRAINT "tab_pins_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tags" ADD CONSTRAINT "tags_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tags" ADD CONSTRAINT "tags_portfolio_id_portfolios_id_fk" FOREIGN KEY ("portfolio_id") REFERENCES "public"."portfolios"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "token_refs" ADD CONSTRAINT "token_refs_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "token_refs" ADD CONSTRAINT "token_refs_token_id_tokens_id_fk" FOREIGN KEY ("token_id") REFERENCES "public"."tokens"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tokens" ADD CONSTRAINT "tokens_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_cache" ADD CONSTRAINT "user_cache_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_data_version" ADD CONSTRAINT "user_data_version_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_settings" ADD CONSTRAINT "user_settings_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "account" ADD CONSTRAINT "account_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "passkey" ADD CONSTRAINT "passkey_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "session" ADD CONSTRAINT "session_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "account_tags_account_id_idx" ON "account_tags" USING btree ("account_id");--> statement-breakpoint
CREATE INDEX "accounts_user_id_idx" ON "accounts" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "manual_activity_account_id_occurred_at_idx" ON "manual_activity" USING btree ("account_id","occurred_at");--> statement-breakpoint
CREATE INDEX "manual_activity_token_id_occurred_at_idx" ON "manual_activity" USING btree ("token_id","occurred_at");--> statement-breakpoint
CREATE UNIQUE INDEX "portfolio_accounts_account_uidx" ON "portfolio_accounts" USING btree ("account_id");--> statement-breakpoint
CREATE INDEX "portfolios_user_id_idx" ON "portfolios" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "portfolios_user_default_uidx" ON "portfolios" USING btree ("user_id") WHERE "portfolios"."is_default";--> statement-breakpoint
CREATE UNIQUE INDEX "portfolios_user_name_uidx" ON "portfolios" USING btree ("user_id",lower(btrim("name") collate "C"));--> statement-breakpoint
CREATE INDEX "snapshot_balances_snapshot_id_idx" ON "snapshot_balances" USING btree ("snapshot_id");--> statement-breakpoint
CREATE INDEX "snapshots_account_id_taken_at_idx" ON "snapshots" USING btree ("account_id","taken_at","seq");--> statement-breakpoint
CREATE INDEX "tab_pins_user_id_idx" ON "tab_pins" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "tags_user_id_idx" ON "tags" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "tags_portfolio_id_idx" ON "tags" USING btree ("portfolio_id");--> statement-breakpoint
CREATE UNIQUE INDEX "tags_user_portfolio_name_uidx" ON "tags" USING btree ("user_id","portfolio_id",lower("name" collate "C"));--> statement-breakpoint
CREATE UNIQUE INDEX "token_refs_token_id_namer_uidx" ON "token_refs" USING btree ("user_id","token_id","namer");
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "data_version_bump_own"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
	owner text;
BEGIN
	IF TG_OP = 'DELETE' THEN owner := OLD."user_id"; ELSE owner := NEW."user_id"; END IF;
	INSERT INTO "user_data_version" ("user_id", "version")
	SELECT owner, 1 WHERE EXISTS (SELECT 1 FROM "user" WHERE "id" = owner)
	ON CONFLICT ("user_id") DO UPDATE SET "version" = "user_data_version"."version" + 1;
	RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "data_version_bump_via_accounts"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
	owner text;
BEGIN
	IF TG_OP = 'DELETE' THEN
		SELECT p."user_id" INTO owner FROM "accounts" p WHERE p."id" = OLD."account_id";
	ELSE
		SELECT p."user_id" INTO owner FROM "accounts" p WHERE p."id" = NEW."account_id";
	END IF;
	INSERT INTO "user_data_version" ("user_id", "version")
	SELECT owner, 1 WHERE EXISTS (SELECT 1 FROM "user" WHERE "id" = owner)
	ON CONFLICT ("user_id") DO UPDATE SET "version" = "user_data_version"."version" + 1;
	RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "data_version_bump_via_portfolios"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
	owner text;
BEGIN
	IF TG_OP = 'DELETE' THEN
		SELECT p."user_id" INTO owner FROM "portfolios" p WHERE p."id" = OLD."portfolio_id";
	ELSE
		SELECT p."user_id" INTO owner FROM "portfolios" p WHERE p."id" = NEW."portfolio_id";
	END IF;
	INSERT INTO "user_data_version" ("user_id", "version")
	SELECT owner, 1 WHERE EXISTS (SELECT 1 FROM "user" WHERE "id" = owner)
	ON CONFLICT ("user_id") DO UPDATE SET "version" = "user_data_version"."version" + 1;
	RETURN NULL;
END;
$$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS "accounts_data_version_insert" ON "accounts";
--> statement-breakpoint
CREATE TRIGGER "accounts_data_version_insert" AFTER INSERT ON "accounts" FOR EACH ROW EXECUTE FUNCTION "data_version_bump_own"();
--> statement-breakpoint
DROP TRIGGER IF EXISTS "accounts_data_version_update" ON "accounts";
--> statement-breakpoint
CREATE TRIGGER "accounts_data_version_update" AFTER UPDATE ON "accounts" FOR EACH ROW EXECUTE FUNCTION "data_version_bump_own"();
--> statement-breakpoint
DROP TRIGGER IF EXISTS "accounts_data_version_delete" ON "accounts";
--> statement-breakpoint
CREATE TRIGGER "accounts_data_version_delete" AFTER DELETE ON "accounts" FOR EACH ROW EXECUTE FUNCTION "data_version_bump_own"();
--> statement-breakpoint
DROP TRIGGER IF EXISTS "portfolios_data_version_insert" ON "portfolios";
--> statement-breakpoint
CREATE TRIGGER "portfolios_data_version_insert" AFTER INSERT ON "portfolios" FOR EACH ROW EXECUTE FUNCTION "data_version_bump_own"();
--> statement-breakpoint
DROP TRIGGER IF EXISTS "portfolios_data_version_update" ON "portfolios";
--> statement-breakpoint
CREATE TRIGGER "portfolios_data_version_update" AFTER UPDATE ON "portfolios" FOR EACH ROW EXECUTE FUNCTION "data_version_bump_own"();
--> statement-breakpoint
DROP TRIGGER IF EXISTS "portfolios_data_version_delete" ON "portfolios";
--> statement-breakpoint
CREATE TRIGGER "portfolios_data_version_delete" AFTER DELETE ON "portfolios" FOR EACH ROW EXECUTE FUNCTION "data_version_bump_own"();
--> statement-breakpoint
DROP TRIGGER IF EXISTS "tags_data_version_insert" ON "tags";
--> statement-breakpoint
CREATE TRIGGER "tags_data_version_insert" AFTER INSERT ON "tags" FOR EACH ROW EXECUTE FUNCTION "data_version_bump_own"();
--> statement-breakpoint
DROP TRIGGER IF EXISTS "tags_data_version_update" ON "tags";
--> statement-breakpoint
CREATE TRIGGER "tags_data_version_update" AFTER UPDATE ON "tags" FOR EACH ROW EXECUTE FUNCTION "data_version_bump_own"();
--> statement-breakpoint
DROP TRIGGER IF EXISTS "tags_data_version_delete" ON "tags";
--> statement-breakpoint
CREATE TRIGGER "tags_data_version_delete" AFTER DELETE ON "tags" FOR EACH ROW EXECUTE FUNCTION "data_version_bump_own"();
--> statement-breakpoint
DROP TRIGGER IF EXISTS "tab_pins_data_version_insert" ON "tab_pins";
--> statement-breakpoint
CREATE TRIGGER "tab_pins_data_version_insert" AFTER INSERT ON "tab_pins" FOR EACH ROW EXECUTE FUNCTION "data_version_bump_own"();
--> statement-breakpoint
DROP TRIGGER IF EXISTS "tab_pins_data_version_update" ON "tab_pins";
--> statement-breakpoint
CREATE TRIGGER "tab_pins_data_version_update" AFTER UPDATE ON "tab_pins" FOR EACH ROW EXECUTE FUNCTION "data_version_bump_own"();
--> statement-breakpoint
DROP TRIGGER IF EXISTS "tab_pins_data_version_delete" ON "tab_pins";
--> statement-breakpoint
CREATE TRIGGER "tab_pins_data_version_delete" AFTER DELETE ON "tab_pins" FOR EACH ROW EXECUTE FUNCTION "data_version_bump_own"();
--> statement-breakpoint
DROP TRIGGER IF EXISTS "user_settings_data_version_insert" ON "user_settings";
--> statement-breakpoint
CREATE TRIGGER "user_settings_data_version_insert" AFTER INSERT ON "user_settings" FOR EACH ROW EXECUTE FUNCTION "data_version_bump_own"();
--> statement-breakpoint
DROP TRIGGER IF EXISTS "user_settings_data_version_update" ON "user_settings";
--> statement-breakpoint
CREATE TRIGGER "user_settings_data_version_update" AFTER UPDATE ON "user_settings" FOR EACH ROW EXECUTE FUNCTION "data_version_bump_own"();
--> statement-breakpoint
DROP TRIGGER IF EXISTS "user_settings_data_version_delete" ON "user_settings";
--> statement-breakpoint
CREATE TRIGGER "user_settings_data_version_delete" AFTER DELETE ON "user_settings" FOR EACH ROW EXECUTE FUNCTION "data_version_bump_own"();
--> statement-breakpoint
DROP TRIGGER IF EXISTS "snapshots_data_version_insert" ON "snapshots";
--> statement-breakpoint
CREATE TRIGGER "snapshots_data_version_insert" AFTER INSERT ON "snapshots" FOR EACH ROW EXECUTE FUNCTION "data_version_bump_via_accounts"();
--> statement-breakpoint
DROP TRIGGER IF EXISTS "snapshots_data_version_delete" ON "snapshots";
--> statement-breakpoint
CREATE TRIGGER "snapshots_data_version_delete" AFTER DELETE ON "snapshots" FOR EACH ROW EXECUTE FUNCTION "data_version_bump_via_accounts"();
--> statement-breakpoint
DROP TRIGGER IF EXISTS "account_tags_data_version_insert" ON "account_tags";
--> statement-breakpoint
CREATE TRIGGER "account_tags_data_version_insert" AFTER INSERT ON "account_tags" FOR EACH ROW EXECUTE FUNCTION "data_version_bump_via_accounts"();
--> statement-breakpoint
DROP TRIGGER IF EXISTS "account_tags_data_version_update" ON "account_tags";
--> statement-breakpoint
CREATE TRIGGER "account_tags_data_version_update" AFTER UPDATE ON "account_tags" FOR EACH ROW EXECUTE FUNCTION "data_version_bump_via_accounts"();
--> statement-breakpoint
DROP TRIGGER IF EXISTS "account_tags_data_version_delete" ON "account_tags";
--> statement-breakpoint
CREATE TRIGGER "account_tags_data_version_delete" AFTER DELETE ON "account_tags" FOR EACH ROW EXECUTE FUNCTION "data_version_bump_via_accounts"();
--> statement-breakpoint
DROP TRIGGER IF EXISTS "manual_activity_data_version_insert" ON "manual_activity";
--> statement-breakpoint
CREATE TRIGGER "manual_activity_data_version_insert" AFTER INSERT ON "manual_activity" FOR EACH ROW EXECUTE FUNCTION "data_version_bump_via_accounts"();
--> statement-breakpoint
DROP TRIGGER IF EXISTS "manual_activity_data_version_update" ON "manual_activity";
--> statement-breakpoint
CREATE TRIGGER "manual_activity_data_version_update" AFTER UPDATE ON "manual_activity" FOR EACH ROW EXECUTE FUNCTION "data_version_bump_via_accounts"();
--> statement-breakpoint
DROP TRIGGER IF EXISTS "manual_activity_data_version_delete" ON "manual_activity";
--> statement-breakpoint
CREATE TRIGGER "manual_activity_data_version_delete" AFTER DELETE ON "manual_activity" FOR EACH ROW EXECUTE FUNCTION "data_version_bump_via_accounts"();
--> statement-breakpoint
DROP TRIGGER IF EXISTS "portfolio_accounts_data_version_insert" ON "portfolio_accounts";
--> statement-breakpoint
CREATE TRIGGER "portfolio_accounts_data_version_insert" AFTER INSERT ON "portfolio_accounts" FOR EACH ROW EXECUTE FUNCTION "data_version_bump_via_portfolios"();
--> statement-breakpoint
DROP TRIGGER IF EXISTS "portfolio_accounts_data_version_update" ON "portfolio_accounts";
--> statement-breakpoint
CREATE TRIGGER "portfolio_accounts_data_version_update" AFTER UPDATE ON "portfolio_accounts" FOR EACH ROW EXECUTE FUNCTION "data_version_bump_via_portfolios"();
--> statement-breakpoint
DROP TRIGGER IF EXISTS "portfolio_accounts_data_version_delete" ON "portfolio_accounts";
--> statement-breakpoint
CREATE TRIGGER "portfolio_accounts_data_version_delete" AFTER DELETE ON "portfolio_accounts" FOR EACH ROW EXECUTE FUNCTION "data_version_bump_via_portfolios"();
--> statement-breakpoint
DROP TRIGGER IF EXISTS "tokens_data_version_update" ON "tokens";
--> statement-breakpoint
CREATE TRIGGER "tokens_data_version_update" AFTER UPDATE OF "symbol", "name", "self_price" ON "tokens" FOR EACH ROW
	WHEN (OLD."symbol" IS DISTINCT FROM NEW."symbol" OR OLD."name" IS DISTINCT FROM NEW."name" OR OLD."self_price" IS DISTINCT FROM NEW."self_price")
	EXECUTE FUNCTION "data_version_bump_own"();
