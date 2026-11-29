---
kind: fix
---
gbrain export and gbrain profile export no longer write signed storage links into exported files. A link whose query carries an expiring token or signature (a Supabase object/sign link, an S3, R2 or B2 presigned URL, a Google Cloud Storage or CDN signed URL) is written as the object's stable reference, such as supabase://bucket/path or s3://bucket/key, and export prints how many it replaced. The pages in your brain are unchanged. When you need to open a stored object, gbrain files signed-url <path> makes a fresh link.
