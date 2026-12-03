CREATE TABLE "indexer_state" (
	"kind" text NOT NULL,
	"network" text NOT NULL,
	"resume_token" text NOT NULL,
	"covered_through" timestamp with time zone,
	CONSTRAINT "indexer_state_kind_network_pk" PRIMARY KEY("kind","network"),
	CONSTRAINT "indexer_state_network_check" CHECK ("indexer_state"."network" IN ('mainnet', 'testnet', 'devnet', 'localnet'))
);
--> statement-breakpoint
ALTER TABLE "account_alias_state" DROP CONSTRAINT "account_alias_state_account_address_accounts_address_fk";
--> statement-breakpoint
ALTER TABLE "account_aliases" DROP CONSTRAINT "account_aliases_account_address_accounts_address_fk";
