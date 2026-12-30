-- فحص التصاميم: the uploaded background staff confirmed as free of sample data. Null (every existing design) means not
-- confirmed yet, so a design with a background prints again only after a look at it.
ALTER TABLE "LetterTemplate" ADD COLUMN IF NOT EXISTS "confirmedBackground" TEXT;
ALTER TABLE "StatementTemplate" ADD COLUMN IF NOT EXISTS "confirmedBackground" TEXT;
ALTER TABLE "VoucherTemplate" ADD COLUMN IF NOT EXISTS "confirmedBackground" TEXT;
