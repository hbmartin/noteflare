-- Allocate a strictly increasing order without changing any existing incarnation token.
CREATE TABLE platform_job_dispatch_incarnation_counter (
  id INTEGER PRIMARY KEY CHECK(id=1),
  sequence INTEGER NOT NULL CHECK(typeof(sequence)='integer' AND sequence>=0)
);
INSERT INTO platform_job_dispatch_incarnation_counter(id, sequence) VALUES(1, 0);

DROP TRIGGER platform_jobs_assign_dispatch_incarnation;
CREATE TRIGGER platform_jobs_assign_dispatch_incarnation
AFTER INSERT ON platform_jobs WHEN NEW.dispatch_incarnation IS NULL
BEGIN
  UPDATE platform_job_dispatch_incarnation_counter SET sequence=sequence+1 WHERE id=1;
  UPDATE platform_jobs SET dispatch_incarnation=(
    SELECT 'v1:'||printf('%019d', sequence)||':'||lower(hex(randomblob(16)))
    FROM platform_job_dispatch_incarnation_counter WHERE id=1
  ) WHERE rowid=NEW.rowid;
END;
