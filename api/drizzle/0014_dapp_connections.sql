CREATE TABLE "dapp_connections" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"origin" text NOT NULL,
	"app_name" varchar(255) NOT NULL,
	"public_key" text NOT NULL,
	"account_addresses" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT NOW() NOT NULL,
	"last_used_at" timestamp with time zone,
	"revoked_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "proposals" ADD COLUMN "origin" text;--> statement-breakpoint
ALTER TABLE "proposals" ADD COLUMN "dapp_connection_id" uuid;--> statement-breakpoint
ALTER TABLE "dapp_connections" ADD CONSTRAINT "dapp_connections_public_key_addresses_public_key_fk" FOREIGN KEY ("public_key") REFERENCES "public"."addresses"("public_key") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "dapp_connections_public_key_idx" ON "dapp_connections" USING btree ("public_key");--> statement-breakpoint
ALTER TABLE "proposals" ADD CONSTRAINT "proposals_dapp_connection_id_dapp_connections_id_fk" FOREIGN KEY ("dapp_connection_id") REFERENCES "public"."dapp_connections"("id") ON DELETE no action ON UPDATE no action;