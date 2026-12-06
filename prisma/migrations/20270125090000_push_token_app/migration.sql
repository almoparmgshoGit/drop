-- Which app a phone token belongs to: the team app is pushed only its own events.
ALTER TABLE "PushToken" ADD COLUMN "app" TEXT NOT NULL DEFAULT 'customer';
