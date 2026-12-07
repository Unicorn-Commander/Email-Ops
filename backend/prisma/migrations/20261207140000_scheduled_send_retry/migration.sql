ALTER TABLE "scheduled_sends" ADD COLUMN "attemptCount" INTEGER NOT NULL DEFAULT 0;

-- A row already in flight has a first attempt to replay after deployment.
UPDATE "scheduled_sends" SET "attemptCount" = 1 WHERE "state" = 'CLAIMED';
