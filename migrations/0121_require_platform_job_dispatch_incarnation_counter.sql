-- Reject inserts that cannot allocate an incarnation because the singleton was removed.
DROP TRIGGER platform_jobs_assign_dispatch_incarnation;
CREATE TRIGGER platform_jobs_assign_dispatch_incarnation
AFTER INSERT ON platform_jobs WHEN NEW.dispatch_incarnation IS NULL
BEGIN
  SELECT RAISE(ABORT,'platform_job_dispatch_incarnation_counter_missing')
  WHERE NOT EXISTS (SELECT 1 FROM platform_job_dispatch_incarnation_counter WHERE id=1);
  UPDATE platform_job_dispatch_incarnation_counter SET sequence=sequence+1 WHERE id=1;
  UPDATE platform_jobs SET dispatch_incarnation=(
    SELECT 'v1:'||printf('%019d', sequence)||':'||lower(hex(randomblob(16)))
    FROM platform_job_dispatch_incarnation_counter WHERE id=1
  ) WHERE rowid=NEW.rowid;
END;
