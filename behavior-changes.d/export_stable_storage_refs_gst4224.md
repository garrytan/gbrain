---
kind: fix
---
gbrain export and gbrain profile export no longer write signed storage links into exported files. A link whose query carries an expiring token or signature (a Supabase object/sign or image-transform link, an S3, R2 or B2 presigned URL, a native B2 Authorization link, a Google Cloud Storage, Azure SAS or CDN signed URL) is written as the object's stable reference, such as supabase://bucket/path or s3://bucket/key, and export prints how many it replaced. The pages in your brain are unchanged. A fact claim rewritten this way no longer matches a later forget, so export again after forgetting facts rather than importing an older export. When you need to open a stored object, gbrain files signed-url <path> makes a fresh link.
