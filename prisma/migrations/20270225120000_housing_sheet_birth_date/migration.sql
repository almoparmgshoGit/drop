-- تاريخ الميلاد shows on the housing sheet: sheets staff prepared before the column existed get it too. It can be turned off per trip.
UPDATE "TripHousingSheet" SET "columns" = array_append("columns", 'birthDate') WHERE NOT ('birthDate' = ANY("columns"));
