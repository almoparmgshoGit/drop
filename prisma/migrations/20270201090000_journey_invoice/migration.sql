-- One invoice for a whole booking of several records (round trip, package legs): each record keeps its part of it.
ALTER TABLE "Booking" ADD COLUMN "invoicedAmount" DECIMAL(12,2);
