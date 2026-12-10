-- A bus office's running account: its opening balance, and payments made on account rather than against one month.
ALTER TABLE "BusOffice" ADD COLUMN "openingBalance" DECIMAL(12,2) NOT NULL DEFAULT 0;
ALTER TABLE "BusOfficePayment" ADD COLUMN "onAccount" BOOLEAN NOT NULL DEFAULT false;
