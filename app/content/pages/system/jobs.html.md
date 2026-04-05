---
title: Background Jobs
layout: docs
---

# Background Jobs

![Jobs Admin](/admin/docs/images/admin-jobs.png)

Monitor and manage background job processing. Jobs handle async tasks like email sending, AI generation, and data sync.

## Job Dashboard

Access via **Admin > System > Jobs**

### Overview Stats
- **Queued** - Waiting to run
- **Running** - Currently executing
- **Completed** - Successfully finished
- **Failed** - Encountered errors

## Job Types

### Content Jobs
- `PostGenerationJob` - AI content generation
- `BundleProcessingJob` - Content bundle processing
- `ImageOptimizationJob` - Media processing

### Email Jobs
- `DigestDeliveryJob` - Newsletter sending
- `WelcomeEmailJob` - New member emails
- `NotificationJob` - User notifications

### Sync Jobs
- `XSyncJob` - Twitter/X sync
- `ElectionDataSyncJob` - Election data updates
- `RagIndexingJob` - Search index updates

## Stuck Jobs

When jobs fail repeatedly:

1. Go to **Admin > System > Stuck Jobs**
2. Review failed jobs and errors
3. Actions:
   - **Retry** - Attempt again
   - **Clear** - Remove from queue
   - **Investigate** - View error details

### Common Failure Causes
- External API timeouts
- Rate limiting
- Invalid data
- Resource exhaustion

## Job Logs

Click any job to view:
- Start/end times
- Error messages
- Retry count
- Input parameters
