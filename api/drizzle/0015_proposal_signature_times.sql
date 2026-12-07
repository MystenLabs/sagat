-- The default comes second so existing rows stay NULL instead of getting the migration's time.
ALTER TABLE "proposal_signatures" ADD COLUMN "signed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "proposal_signatures" ALTER COLUMN "signed_at" SET DEFAULT NOW();
