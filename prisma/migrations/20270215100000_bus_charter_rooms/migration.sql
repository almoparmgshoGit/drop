-- حجز باصات: hotel rooms asked for with a company's charter, owed to the hotel and sold on the charter's invoice.

-- CreateTable
CREATE TABLE "BusCharterRoom" (
    "id" TEXT NOT NULL,
    "charterId" TEXT NOT NULL,
    "hotelId" TEXT NOT NULL,
    "hotelName" TEXT NOT NULL,
    "city" TEXT NOT NULL,
    "type" "RoomType" NOT NULL,
    "rateUnit" "HotelRateUnit" NOT NULL,
    "quantity" INTEGER NOT NULL,
    "nights" INTEGER NOT NULL,
    "unitCost" DECIMAL(10,2) NOT NULL,
    "unitSale" DECIMAL(10,2) NOT NULL,
    "notes" TEXT,

    CONSTRAINT "BusCharterRoom_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "BusCharterRoom_charterId_idx" ON "BusCharterRoom"("charterId");

-- CreateIndex
CREATE INDEX "BusCharterRoom_hotelId_idx" ON "BusCharterRoom"("hotelId");

-- AddForeignKey
ALTER TABLE "BusCharterRoom" ADD CONSTRAINT "BusCharterRoom_charterId_fkey" FOREIGN KEY ("charterId") REFERENCES "BusCharter"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BusCharterRoom" ADD CONSTRAINT "BusCharterRoom_hotelId_fkey" FOREIGN KEY ("hotelId") REFERENCES "Hotel"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
