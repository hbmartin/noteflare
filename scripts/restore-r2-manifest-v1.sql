SELECT r2_key, size, content_sha256 FROM attachments
UNION ALL SELECT r2_key, byte_size, NULL FROM page_versions
UNION ALL SELECT r2_key, byte_size, content_hash FROM document_projections
UNION ALL SELECT r2_key, byte_size, content_hash FROM diagram_projections
UNION ALL SELECT thumbnail_r2_key, thumbnail_byte_size, thumbnail_hash FROM diagram_projections
UNION ALL
SELECT format('%s/%s/epochs/%d/current.bin', iif(kind = 'diagram', 'diagrams', 'documents'), id, content_epoch),
       NULL, NULL
  FROM pages
 WHERE kind IN ('document', 'diagram')
   AND (indexed_seq > 0 OR id IN (SELECT page_id FROM document_projections
                                  UNION ALL SELECT page_id FROM diagram_projections));
