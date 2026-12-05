-- Debit notes: travellers added to a booking after its invoice was issued add their price on a debit note, never on the invoice.
CREATE TABLE "DebitNote" (
    "id" TEXT NOT NULL,
    "number" SERIAL NOT NULL,
    "invoiceId" TEXT NOT NULL,
    "bookingId" TEXT NOT NULL,
    "tripCode" TEXT NOT NULL,
    "total" DECIMAL(12,2) NOT NULL,
    "taxable" DECIMAL(12,2) NOT NULL,
    "vat" DECIMAL(12,2) NOT NULL,
    "reason" TEXT,
    "createdById" TEXT,
    "issuedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DebitNote_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "DebitNote_number_key" ON "DebitNote"("number");
CREATE INDEX "DebitNote_issuedAt_idx" ON "DebitNote"("issuedAt");
CREATE INDEX "DebitNote_invoiceId_idx" ON "DebitNote"("invoiceId");

ALTER TABLE "DebitNote" ADD CONSTRAINT "DebitNote_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "Invoice"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "DebitNote" ADD CONSTRAINT "DebitNote_bookingId_fkey" FOREIGN KEY ("bookingId") REFERENCES "Booking"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "DebitNote" ADD CONSTRAINT "DebitNote_total_positive" CHECK ("total" > 0);

CREATE TRIGGER "DebitNote_append_only"
BEFORE UPDATE OR DELETE ON "DebitNote"
FOR EACH ROW EXECUTE FUNCTION "reject_tax_document_change"();

ALTER TYPE "ZatcaDocumentKind" ADD VALUE 'DEBIT_NOTE';

ALTER TABLE "ZatcaDocument" ADD COLUMN "debitNoteId" TEXT;
CREATE UNIQUE INDEX "ZatcaDocument_debitNoteId_key" ON "ZatcaDocument"("debitNoteId");
ALTER TABLE "ZatcaDocument" ADD CONSTRAINT "ZatcaDocument_debitNoteId_fkey" FOREIGN KEY ("debitNoteId") REFERENCES "DebitNote"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
