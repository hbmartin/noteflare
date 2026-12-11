-- Preserve the original multipart declaration after the upload session is removed.
ALTER TABLE attachments ADD COLUMN upload_request_hash TEXT;
