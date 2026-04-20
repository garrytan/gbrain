# Schema Reference

**Read this index FIRST, then the relevant domain file.**

| Doc | Read when querying about... |
|-----|----------------------------|
| [HOW_DATA_WORKS.md](HOW_DATA_WORKS.md) | Understanding the system conceptually before diving into tables |
| [users_and_auth.md](users_and_auth.md) | Users & Auth models |
| [content_and_publishing.md](content_and_publishing.md) | Content & Publishing models |
| [rag_and_ingestion.md](rag_and_ingestion.md) | Rag & Ingestion models |
| [election_and_political.md](election_and_political.md) | Election & Political models |
| [engagement_and_email.md](engagement_and_email.md) | Engagement & Email models |
| [chat_and_ai.md](chat_and_ai.md) | Chat & Ai models |
| [organizations_and_action.md](organizations_and_action.md) | Organizations & Action models |
| [infrastructure.md](infrastructure.md) | Infrastructure models |
| [analytics.md](analytics.md) | Ahoy visits/events (separate analytics database) |

## All Tables (quick lookup)

| Table | Domain | Key Columns | Status? |
|-------|--------|-------------|--------|
| users | users_and_auth | districts, location_history, signup_metadata | no |
| memberships | users_and_auth | status, evaluation_data, civic_issues_selected | status |
| sessions | users_and_auth |  | no |
| login_events | users_and_auth |  | no |
| device_blocks | users_and_auth |  | no |
| device_fingerprints | users_and_auth | components | no |
| device_sightings | users_and_auth |  | no |
| ip_blocks | users_and_auth |  | no |
| identity_blocks | users_and_auth |  | no |
| social_connections | users_and_auth | raw_data | no |
| linked_emails | users_and_auth |  | no |
| user_deletions | users_and_auth |  | no |
| block_list_matches | users_and_auth |  | no |
| blocked_accounts | users_and_auth | public_metrics, hydration_status, metadata | hydration_status |
| spam_tests | users_and_auth | status, results_json | status |
| user_notes | users_and_auth |  | no |
| user_channel_preferences | users_and_auth |  | no |
| posts | content_and_publishing | generation_status, outline, research_context | generation_status |
| post_authors | content_and_publishing |  | no |
| post_versions | content_and_publishing | content_snapshot, edit_log, edit_plan | no |
| post_notes | content_and_publishing |  | no |
| post_classifications | content_and_publishing |  | no |
| post_bundle_associations | content_and_publishing |  | no |
| channels | content_and_publishing | keywords, metadata, summary_generation_status | summary_generation_status |
| stories | content_and_publishing | status, generation_status | status |
| story_channels | content_and_publishing |  | no |
| story_posts | content_and_publishing |  | no |
| comments | content_and_publishing | moderation_status | moderation_status |
| draft_comments | content_and_publishing |  | no |
| comment_subscriptions | content_and_publishing |  | no |
| newsrooms | content_and_publishing |  | no |
| newsroom_memberships | content_and_publishing |  | no |
| page_positions | content_and_publishing |  | no |
| permaslugs | content_and_publishing |  | no |
| publications | content_and_publishing | crawl_notes, status | status |
| publication_insights | content_and_publishing | status, observations, stats_snapshot | status |
| writing_voices | content_and_publishing | status, voice_dna, channel_voices | status |
| writing_contexts | content_and_publishing | context_profile | no |
| writers | content_and_publishing | ideological_fingerprint | no |
| voice_lab_runs | content_and_publishing | scores, status | status |
| takedown_hashes | content_and_publishing |  | no |
| video_gens | content_and_publishing | status, research_output, video_script | status |
| video_gen_sources | content_and_publishing |  | no |
| discovery_sources | content_and_publishing | status, metadata | status |
| highlight_sets | content_and_publishing | ocr_data, options, active_regions | no |
| content_sources | rag_and_ingestion | crawl_status, error_metadata, metadata | crawl_status |
| content_bundles | rag_and_ingestion | completeness_status, metadata | completeness_status |
| content_bundle_items | rag_and_ingestion |  | no |
| content_chunks | rag_and_ingestion |  | no |
| content_media | rag_and_ingestion | error_metadata, metadata, processing_status | processing_status |
| crawl_runs | rag_and_ingestion | metadata, status | status |
| x_posts | rag_and_ingestion | raw_api_response, degraded_details, metrics | no |
| x_accounts | rag_and_ingestion | metadata | no |
| x_threads | rag_and_ingestion | tweets, status, generation_status | status |
| tweet_links | rag_and_ingestion |  | no |
| ingest_logs | rag_and_ingestion | metadata | no |
| article_crawls | rag_and_ingestion | status | status |
| article_analyses | rag_and_ingestion | logical_fallacies, loaded_language, sourcing_analysis | status |
| article_entity_mentions | rag_and_ingestion |  | no |
| article_figure_mentions | rag_and_ingestion |  | no |
| article_ideas | rag_and_ingestion | status, enrichment_data | status |
| article_views | rag_and_ingestion |  | no |
| enrichment_runs | rag_and_ingestion | status | status |
| news_scans | rag_and_ingestion | status | status |
| news_scan_articles | rag_and_ingestion |  | no |
| news_scan_clusters | rag_and_ingestion | article_ids, evidence_preview | no |
| bundle_merge_candidates | rag_and_ingestion | status | status |
| bundle_merge_groups | rag_and_ingestion | status | status |
| dedup_merge_logs | rag_and_ingestion |  | no |
| pdf_hosted_files | rag_and_ingestion |  | no |
| elections | election_and_political | metadata, ca_sos_race_ids, enrichment_status | enrichment_status |
| races | election_and_political | results, sources, status | status |
| candidates | election_and_political | positions | no |
| candidacies | election_and_political | endorsements, policy_positions, social_links | bio_status |
| ballot_measures | election_and_political | opponents, sources, supporters | status |
| ballotpedia_imports | election_and_political | status, results | status |
| people | election_and_political | previous_offices, social_links, interest_group_ratings | no |
| jurisdictions | election_and_political | metadata, voting_methods | no |
| offices | election_and_political | metadata | no |
| districts | election_and_political | metadata | no |
| incumbents | election_and_political | status | status |
| race_change_alerts | election_and_political | status, source_urls | status |
| user_political_profiles | election_and_political | admired_politicians, disliked_politicians, issue_positions | no |
| entities | election_and_political |  | no |
| figures | election_and_political |  | no |
| digest_runs | engagement_and_email | status, post_catalog | status |
| user_emails | engagement_and_email | status, user_context, post_data | status |
| user_replies | engagement_and_email | extracted_memories, processing_status, inbox_status | processing_status |
| email_events | engagement_and_email | payload | no |
| email_attachments | engagement_and_email | processing_status | processing_status |
| short_links | engagement_and_email |  | no |
| link_clicks | engagement_and_email |  | no |
| event_email_runs | engagement_and_email | status | status |
| event_meeting_emails | engagement_and_email | status | status |
| event_invitations | engagement_and_email | status | status |
| follow_ups | engagement_and_email | status | status |
| applicant_screenings | engagement_and_email | profile_snapshot, flags, screening_status | screening_status |
| bookmark_folders | engagement_and_email |  | no |
| bookmark_folder_notifiers | engagement_and_email |  | no |
| funnel_snapshots | engagement_and_email |  | no |
| retention_snapshots | engagement_and_email |  | no |
| chat_conversations | chat_and_ai | working_draft, metadata | no |
| chat_messages | chat_and_ai | cited_source_ids, metadata | no |
| user_memories | chat_and_ai |  | no |
| api_usage_logs | chat_and_ai | status, metadata | status |
| captain_api_logs | chat_and_ai | metadata | no |
| action_groups | organizations_and_action |  | no |
| action_group_memberships | organizations_and_action | status | status |
| action_group_topics | organizations_and_action |  | no |
| action_group_topic_votes | organizations_and_action |  | no |
| action_group_suggestions | organizations_and_action | status | status |
| organizations | organizations_and_action | core_issues, policy_positions, url_patterns | no |
| user_organization_matches | organizations_and_action | matching_issues, status | status |
| events | organizations_and_action | you_should_meet_status | you_should_meet_status |
| event_meeting_groups | organizations_and_action | talking_points, member_profiles | no |
| meetings | organizations_and_action | status, metadata | status |
| meeting_agenda_items | organizations_and_action | status, metadata | status |
| meeting_agenda_item_interests | organizations_and_action |  | no |
| meeting_broadcasts | organizations_and_action |  | no |
| meeting_chat_messages | organizations_and_action |  | no |
| meeting_events | organizations_and_action | metadata | no |
| meeting_participants | organizations_and_action |  | no |
| meeting_vote_tallies | organizations_and_action |  | no |
| team_members | organizations_and_action |  | no |
| feature_flags | infrastructure |  | no |
| cron_logs | infrastructure | status | status |
| stripe_payments | infrastructure | status | status |
| processing_runs | infrastructure | status, degraded_details, current_step_detail | status |
| processing_outcomes | infrastructure | error_context, status | status |
| admin_audit_events | infrastructure | metadata | no |
| ahoy_visits | analytics (separate DB) | visitor_token, landing_page, newsroom_id | no |
| ahoy_events | analytics (separate DB) | properties (jsonb), visit_id, newsroom_id | no |
