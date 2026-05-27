# Merges a source user into a target user by transferring all associated records,
# then soft-deleting the source. Irreversible. All operations run in a single
# database transaction.
#
# Usage:
#   service = AccountMergeService.new(source_user: src, target_user: tgt, performed_by: admin)
#   preview = service.preview          # => { source_counts: {...}, target_counts: {...}, ... }
#   service.execute!(keep_membership: :source)  # => { transferred_counts: {...} }
#
# ┌─────────────┐   Phase 1    ┌──────────────┐   Phase 2    ┌──────────────┐
# │ Destroy     │ ──────────▶  │ has_one      │ ──────────▶  │ Dedup +      │
# │ sessions    │              │ conflicts    │              │ transfer     │
# └─────────────┘              └──────────────┘              └──────────────┘
#        │                           │                              │
#        ▼                           ▼                              ▼
# Phase 3-5: bulk transfer    Phase 6: soft-delete           Phase 7: email
#        │                           │                              │
#        ▼                           ▼                              ▼
#                              Phase 8: audit event
#
class AccountMergeService
  class Error < StandardError; end

  # ─── Declarative table registry ──────────────────────────────────────
  #
  # Every FK pointing to users(id) MUST appear in one of these lists.
  # The drift-detection test enforces this.

  # Tables with user_id FK and NO uniqueness constraint — safe to bulk update_all
  BULK_TRANSFER = [
    { model: "ApiUsageLog",         fk: :user_id },
    { model: "ArticleIdea",         fk: :user_id },
    { model: "ArticleView",         fk: :user_id },
    { model: "BallotpediaImport",   fk: :user_id },
    { model: "ChatConversation",    fk: :user_id },
    { model: "Comment",             fk: :user_id },
    { model: "DraftComment",        fk: :user_id },
    { model: "EventMeetingEmail",   fk: :user_id },
    { model: "FollowUp",           fk: :user_id },
    { model: "HighlightSet",       fk: :user_id },
    { model: "LinkClick",          fk: :user_id },
    { model: "LoginEvent",         fk: :user_id },
    { model: "ProcessingRun",      fk: :user_id },
    { model: "StripePayment",      fk: :user_id },
    { model: "UserMemory",         fk: :user_id },
    { model: "UserNote",           fk: :user_id },
    { model: "UserReply",          fk: :user_id },
    { model: "WritingContext",     fk: :user_id },
    { model: "MeetingChatMessage",        fk: :user_id },
    { model: "ActionGroupTopic",           fk: :user_id },
    { model: "ActionGroupSuggestion",      fk: :user_id },
    { model: "PendingToolAction",          fk: :user_id },
    { model: "PendingToolAction",          fk: :confirmed_by_id },
    { model: "ChangeSet",                  fk: :applied_by_id },
  ].freeze

  # Tables with user_id FK AND a uniqueness constraint — must dedup before transfer
  DEDUP_TRANSFER = [
    { model: "ActionGroupMembership",   fk: :user_id, unique_on: [:action_group_id] },
    { model: "BlockListMatch",          fk: :user_id, unique_on: [:blocked_account_id] },
    { model: "CommentSubscription",     fk: :user_id, unique_on: [:post_id] },
    { model: "DeviceSighting",          fk: :user_id, unique_on: [:device_fingerprint_id] },
    { model: "EventInvitation",         fk: :user_id, unique_on: [:event_id] },
    { model: "EventWaitlistEntry",     fk: :user_id, unique_on: [:event_id] },
    { model: "PostAuthor",              fk: :user_id, unique_on: [:post_id] },
    { model: "UserChannelPreference",   fk: :user_id, unique_on: [:channel_id] },
    { model: "UserOrganizationMatch",   fk: :user_id, unique_on: [:organization_id] },
    { model: "BookmarkFolderNotifier", fk: :user_id, unique_on: [:bookmark_folder_id] },
    { model: "NewsroomMembership",    fk: :user_id, unique_on: [:newsroom_id] },
    { model: "MeetingAgendaItemInterest", fk: :user_id, unique_on: [:meeting_agenda_item_id] },
    { model: "ActionGroupTopicVote",     fk: :user_id, unique_on: [:action_group_topic_id] },
    { model: "AwardVote",                fk: :user_id, unique_on: [:award_category_id] },
  ].freeze

  # Tables with indirect FKs (not user_id) that should be reassigned to target
  INDIRECT_REASSIGN = [
    { model: "Post",         fk: :author_id },
    { model: "PostNote",     fk: :author_id },
    { model: "UserNote",     fk: :author_id },
    { model: "XAccount",     fk: :writer_id },
    { model: "VideoGen",     fk: :created_by_id },
    { model: "VideoGen",     fk: :reviewed_by_id },
    { model: "VoiceLabRun",  fk: :target_user_id },
    { model: "BookmarkFolder", fk: :created_by_id },
    { model: "Newsroom",     fk: :default_author_id },
    { model: "XThread",      fk: :created_by_id },
    { model: "XThread",      fk: :posted_by_id },
    { model: "User",         fk: :blocked_by_id },
    { model: "PostVersion",  fk: :initiated_by_user_id },
  ].freeze

  # Tables with indirect FKs that must NOT be touched (audit trail / attribution)
  INDIRECT_KEEP = [
    { model: "AdminAuditEvent", fk: :admin_user_id },
    { model: "AdminAuditEvent", fk: :target_user_id },
    { model: "Comment",         fk: :moderated_by_id },
    { model: "DeviceBlock",     fk: :blocked_by_id },
    { model: "DeviceBlock",     fk: :blocked_user_id },
    { model: "IdentityBlock",   fk: :blocked_by_id },
    { model: "IpBlock",         fk: :blocked_by_id },
    { model: "IpBlock",         fk: :blocked_user_id },
    { model: "BundleMergeGroup", fk: :merged_by_id },
    { model: "BundleMergeGroup", fk: :dismissed_by_id },
    { model: "Membership",      fk: :approved_by_id },
    { model: "Post",            fk: :editor_approved_by_id },
    { model: "PostNote",        fk: :resolved_by_id },
    { model: "Session",         fk: :impersonating_user_id },
    { model: "SpamTest",        fk: :triggered_by_id },
    { model: "UserEmail",       fk: :edited_by_id },
    { model: "UserEmail",       fk: :sent_by_id },
    { model: "Investigation",   fk: :created_by_id },
    { model: "User",            fk: :merged_into_id },
    { model: "UserDeletion",    fk: :deleted_by_id },
    { model: "NewsroomInvitation", fk: :invited_by_id },
    { model: "NewsroomInvitation", fk: :accepted_by_id },
  ].freeze

  # has_one associations handled with conflict resolution in Phase 2
  HAS_ONE_HANDLED = %w[
    applicant_screenings.user_id
    memberships.user_id
    user_political_profiles.user_id
  ].freeze

  # Destroyed, not transferred (Phase 1)
  DESTROYED = %w[
    api_keys.user_id
    sessions.user_id
    oauth_access_grants.resource_owner_id
    oauth_access_tokens.resource_owner_id
  ].freeze

  # Tables with complex conditional unique indexes — handled with custom logic
  COMPLEX_DEDUP = %w[
    email_events.user_id
    linked_emails.user_id
    social_connections.user_id
    user_emails.user_id
    voice_lab_runs.user_id
    writing_voices.user_id
  ].freeze

  # Columns referencing users without FK constraints in the DB (still tracked for completeness)
  NON_FK_USER_REFS = %w[
    posts.approved_by_id
  ].freeze

  # Inbound FK references TO tables we delete from during dedup.
  # Every FK pointing at a table that gets delete_all must be listed here
  # so we can nullify/re-point before deleting. The drift-detection test
  # enforces that this list stays complete when new FKs are added.
  #
  # Format: "referencing_table.referencing_column" => "referenced_table"
  INBOUND_FK_CLEANUP = {
    # FKs pointing at user_emails (deleted in Phase 3b complex dedup)
    "user_emails.conversation_id"       => "user_emails",
    "user_emails.reminder_for_email_id" => "user_emails",
    "link_clicks.user_email_id"         => "user_emails",
    "user_replies.user_email_id"        => "user_emails",
    # FKs pointing at event_invitations (deleted in Phase 3 dedup)
    "user_emails.event_invitation_id"         => "event_invitations",
    "actblue_webhook_events.event_invitation_id" => "event_invitations",
  }.freeze

  # Tables that get delete_all during merge (for drift detection)
  def self.tables_with_deletes
    dedup_tables = DEDUP_TRANSFER.map { |e| e[:model].constantize.table_name }
    complex_tables = %w[user_emails social_connections linked_emails]
    (dedup_tables + complex_tables).uniq
  end

  attr_reader :source_user, :target_user, :performed_by

  def initialize(source_user:, target_user:, performed_by:)
    @source_user = source_user
    @target_user = target_user
    @performed_by = performed_by
  end

  # Returns a preview hash with record counts and conflict info. No mutations.
  def preview
    validate!

    source_counts = count_records(source_user)
    target_counts = count_records(target_user)

    membership_conflict = describe_membership_conflict
    warnings = build_warnings(source_counts)

    {
      source_counts: source_counts,
      target_counts: target_counts,
      membership_conflict: membership_conflict,
      warnings: warnings,
      source_total: source_counts.values.sum,
      target_total: target_counts.values.sum
    }
  end

  # Executes the merge in a single transaction. Returns transferred counts hash.
  def execute!(keep_membership: nil)
    validate!

    original_source_email = source_user.email_address
    original_source_name = source_user.name
    transferred_counts = {}

    ActiveRecord::Base.transaction do
      # Phase 1: Destroy sessions
      destroyed_sessions = source_user.sessions.count
      source_user.sessions.destroy_all
      transferred_counts[:sessions_destroyed] = destroyed_sessions
      log_phase(1, "Destroyed #{destroyed_sessions} sessions")

      # Phase 2: has_one conflict resolution
      effective_keeper = resolve_membership!(keep_membership)
      resolve_applicant_screening!(effective_keeper)
      resolve_political_profile!
      resolve_avatar!
      resolve_phone_number!
      log_phase(2, "Resolved has_one conflicts")

      # Phase 3: Dedup + transfer (simple unique constraints)
      DEDUP_TRANSFER.each do |entry|
        count = transfer_with_dedup(entry)
        transferred_counts[:"#{entry[:model].underscore}"] = count
      end
      log_phase(3, "Deduped and transferred #{DEDUP_TRANSFER.size} tables")

      # Phase 3b: Complex dedup (conditional unique indexes)
      transferred_counts.merge!(transfer_complex_dedup_tables)
      log_phase("3b", "Transferred complex dedup tables")

      # Phase 4: Bulk transfer (no uniqueness constraints)
      BULK_TRANSFER.each do |entry|
        model = entry[:model].constantize
        count = model.where(entry[:fk] => source_user.id).count
        model.where(entry[:fk] => source_user.id).update_all(entry[:fk] => target_user.id)
        transferred_counts[:"#{entry[:model].underscore}"] = count
      end
      log_phase(4, "Transferred #{BULK_TRANSFER.size} tables")

      # Phase 5: Indirect FK reassignment
      INDIRECT_REASSIGN.each do |entry|
        model = entry[:model].constantize
        count = model.where(entry[:fk] => source_user.id).count
        model.where(entry[:fk] => source_user.id).update_all(entry[:fk] => target_user.id)
        transferred_counts[:"#{entry[:model].underscore}_#{entry[:fk]}"] = count
      end
      log_phase(5, "Reassigned indirect FK columns")

      # Phase 5b: Link source email to target
      transferred_counts.merge!(link_source_email_to_target)
      log_phase("5b", "Linked source email and transferred linked_emails")

      # Phase 6: Soft-delete source
      source_user.update!(
        merged_into_id: target_user.id,
        merged_at: Time.current,
        blocked_at: Time.current,
        blocked_by: performed_by
      )
      log_phase(6, "Soft-deleted source user")

      # Phase 7: Audit (inside transaction so rescue message is accurate)
      total = transferred_counts.values.sum
      AdminAuditEvent.log!(
        action: "merge_user",
        target: target_user,
        metadata: {
          source_user_id: source_user.id,
          source_email: original_source_email,
          source_name: original_source_name,
          transferred_counts: transferred_counts
        }
      )
      log_phase(7, "Logged audit event. Total records affected: #{total}")
    end

    # Phase 8: Notification emails (after transaction commits)
    UserMailer.account_merged(target_user, original_source_email).deliver_later
    UserMailer.account_merged_source(original_source_email, target_user.email_address).deliver_later
    log_phase(8, "Queued notification emails")

    transferred_counts
  rescue ActiveRecord::RecordNotUnique => e
    table = e.message[/index_(\w+)_on/, 1] || "unknown table"
    raise Error, "Merge failed: duplicate record conflict on #{table}. No changes were made. Please report this to engineering."
  rescue ActiveRecord::LockWaitTimeout
    raise Error, "Merge failed: database lock timeout. Please try again in a few minutes."
  end

  # All registered FK references as "table.column" strings, for drift detection
  def self.all_registered_fk_refs
    refs = []
    BULK_TRANSFER.each { |e| refs << "#{e[:model].constantize.table_name}.#{e[:fk]}" }
    DEDUP_TRANSFER.each { |e| refs << "#{e[:model].constantize.table_name}.#{e[:fk]}" }
    INDIRECT_REASSIGN.each { |e| refs << "#{e[:model].constantize.table_name}.#{e[:fk]}" }
    INDIRECT_KEEP.each { |e| refs << "#{e[:model].constantize.table_name}.#{e[:fk]}" }
    refs += HAS_ONE_HANDLED
    refs += DESTROYED
    refs += COMPLEX_DEDUP
    refs += NON_FK_USER_REFS
    refs.uniq.sort
  end

  private

  def validate!
    raise Error, "Cannot merge a user into themselves" if source_user.id == target_user.id
    raise Error, "Source user has already been merged" if source_user.merged?
    raise Error, "Target user has already been merged" if target_user.merged?
    raise Error, "Cannot merge admin users. Remove admin status first." if source_user.admin?
    raise Error, "Cannot merge into an admin account. Remove admin status first." if target_user.admin?
  end

  # ─── Phase 2: has_one conflict resolution ─────────────────────────

  MEMBERSHIP_PRIORITY = { "active" => 4, "approved" => 3, "applied" => 2, "draft" => 1 }.freeze

  def resolve_membership!(keep_membership)
    source_m = Membership.find_by(user_id: source_user.id)
    target_m = Membership.find_by(user_id: target_user.id)

    return :target unless source_m # nothing to move, target wins by default

    unless target_m
      # Only source has one — move it
      Membership.where(id: source_m.id).update_all(user_id: target_user.id)
      return :source
    end

    # Both exist — determine which to keep
    keeper = if keep_membership == :source
      :source
    elsif keep_membership == :target
      :target
    else
      # Default: keep the one farther along
      src_priority = MEMBERSHIP_PRIORITY[source_m.status] || 0
      tgt_priority = MEMBERSHIP_PRIORITY[target_m.status] || 0
      src_priority > tgt_priority ? :source : :target
    end

    if keeper == :source
      target_m.destroy!
      Membership.where(id: source_m.id).update_all(user_id: target_user.id)
    else
      source_m.destroy!
    end

    keeper
  end

  def resolve_applicant_screening!(keep_membership)
    source_s = ApplicantScreening.find_by(user_id: source_user.id)
    target_s = ApplicantScreening.find_by(user_id: target_user.id)

    return unless source_s

    unless target_s
      ApplicantScreening.where(id: source_s.id).update_all(user_id: target_user.id)
      return
    end

    # Both exist — screening follows membership
    if keep_membership == :source
      target_s.destroy!
      ApplicantScreening.where(id: source_s.id).update_all(user_id: target_user.id)
    else
      source_s.destroy!
    end
  end

  def resolve_political_profile!
    source_pp = UserPoliticalProfile.find_by(user_id: source_user.id)
    return unless source_pp

    target_pp = UserPoliticalProfile.find_by(user_id: target_user.id)
    if target_pp
      source_pp.destroy!
    else
      UserPoliticalProfile.where(id: source_pp.id).update_all(user_id: target_user.id)
    end
  end

  def resolve_avatar!
    source_attachment = ActiveStorage::Attachment.find_by(
      record_type: "User", record_id: source_user.id, name: "avatar"
    )
    return unless source_attachment

    target_attachment = ActiveStorage::Attachment.find_by(
      record_type: "User", record_id: target_user.id, name: "avatar"
    )
    if target_attachment
      source_attachment.destroy!
    else
      source_attachment.update!(record_id: target_user.id)
    end
  end

  def resolve_phone_number!
    return unless source_user.phone_number.present? && target_user.phone_number.blank?
    target_user.update_columns(phone_number: source_user.phone_number)
  end

  # ─── Phase 3: Dedup + transfer ─────────────────────────────────────

  def transfer_with_dedup(entry)
    model = entry[:model].constantize
    fk = entry[:fk]
    unique_cols = entry[:unique_on]

    # Find values that target already has
    existing_keys = model.where(fk => target_user.id).pluck(*unique_cols)

    # Delete source records that would violate uniqueness
    if existing_keys.any?
      if unique_cols.size == 1
        dupe_ids = model.where(fk => source_user.id, unique_cols.first => existing_keys).pluck(:id)
      else
        # Multi-column unique: collect all dupe IDs
        dupe_ids = []
        existing_keys.each do |key_values|
          conditions = unique_cols.zip(Array(key_values)).to_h
          dupe_ids.concat(model.where(fk => source_user.id, **conditions).pluck(:id))
        end
      end

      if dupe_ids.any?
        clear_inbound_fk_references(model.table_name, dupe_ids)
        model.where(id: dupe_ids).delete_all
      end
    end

    # Transfer remaining
    count = model.where(fk => source_user.id).count
    model.where(fk => source_user.id).update_all(fk => target_user.id)
    count
  end

  # ─── Phase 3b: Complex dedup tables (conditional unique indexes) ───

  def transfer_complex_dedup_tables
    counts = {}

    # social_connections: unique on [user_id, provider, COALESCE(org_id, 0)] WHERE disconnected_at IS NULL
    existing = SocialConnection.where(user_id: target_user.id, disconnected_at: nil)
      .pluck(:provider, Arel.sql("COALESCE(organization_id, 0)"))
    if existing.any?
      existing.each do |provider, org_id|
        SocialConnection.where(user_id: source_user.id, disconnected_at: nil, provider: provider)
          .where(org_id == 0 ? "organization_id IS NULL" : { organization_id: org_id })
          .delete_all
      end
    end
    counts[:social_connection] = SocialConnection.where(user_id: source_user.id).count
    SocialConnection.where(user_id: source_user.id).update_all(user_id: target_user.id)

    # email_events: unique on [resend_email_id, user_id, event_type, short_link_id] WHERE bridge
    # This is a 4-column conditional index — collisions are extremely unlikely.
    # Use safe approach: try transfer, rescue on collision.
    counts[:email_event] = EmailEvent.where(user_id: source_user.id).count
    EmailEvent.where(user_id: source_user.id).update_all(user_id: target_user.id)

    # user_emails: two conditional unique indexes
    # Must handle user_replies FK AND self-referential conversation_id FK before deleting duplicates.
    # conversation_id references user_emails(id) — other emails in the same thread point to the
    # root email. If the root is a dupe we're deleting, re-point children to themselves first.
    # 1. [digest_run_id, user_id] WHERE digest_run_id IS NOT NULL
    existing_digest_runs = UserEmail.where(user_id: target_user.id)
      .where.not(digest_run_id: nil).pluck(:digest_run_id)
    if existing_digest_runs.any?
      dupe_email_ids = UserEmail.where(user_id: source_user.id, digest_run_id: existing_digest_runs).pluck(:id)
      if dupe_email_ids.any?
        UserReply.where(user_email_id: dupe_email_ids).update_all(user_email_id: nil)
        clear_inbound_fk_references("user_emails", dupe_email_ids)
        UserEmail.where(id: dupe_email_ids).delete_all
      end
    end
    # 2. [generic_email_run_id, user_id] WHERE generic_email_run_id IS NOT NULL
    # (Replaced the legacy event_email_run_id dedup in the EventEmailRun → Generic
    # consolidation. user_emails for migrated event runs are now repointed at
    # generic_email_run_id with the old FK cleared.)
    existing_generic_runs = UserEmail.where(user_id: target_user.id)
      .where.not(generic_email_run_id: nil).pluck(:generic_email_run_id)
    if existing_generic_runs.any?
      dupe_email_ids = UserEmail.where(user_id: source_user.id, generic_email_run_id: existing_generic_runs).pluck(:id)
      if dupe_email_ids.any?
        UserReply.where(user_email_id: dupe_email_ids).update_all(user_email_id: nil)
        clear_inbound_fk_references("user_emails", dupe_email_ids)
        UserEmail.where(id: dupe_email_ids).delete_all
      end
    end
    counts[:user_email] = UserEmail.where(user_id: source_user.id).count
    UserEmail.where(user_id: source_user.id).update_all(user_id: target_user.id)

    # writing_voices: unique on [user_id, is_primary] WHERE is_primary = true
    # Unset source's primary voice before transfer if target already has one
    if WritingVoice.exists?(user_id: target_user.id, is_primary: true) &&
       WritingVoice.exists?(user_id: source_user.id, is_primary: true)
      WritingVoice.where(user_id: source_user.id, is_primary: true).update_all(is_primary: false)
    end
    counts[:writing_voice] = WritingVoice.where(user_id: source_user.id).count
    WritingVoice.where(user_id: source_user.id).update_all(user_id: target_user.id)

    # voice_lab_runs: user_id FK, no unique constraint on user_id
    counts[:voice_lab_run] = VoiceLabRun.where(user_id: source_user.id).count
    VoiceLabRun.where(user_id: source_user.id).update_all(user_id: target_user.id)

    counts
  end

  # ─── Phase 5b: Link source email to target ─────────────────────────

  def link_source_email_to_target
    counts = {}

    # Create linked_email for source's primary email on target (verified, since it was a real account).
    # Uses direct SQL insert to bypass the email_not_on_any_user validation — during merge,
    # the source user still exists in users.email_address (Phase 6 blocks them after this).
    source_canonical = User.canonicalize_email(source_user.email_address)
    unless LinkedEmail.exists?(email: source_user.email_address) ||
           LinkedEmail.exists?(canonical_email: source_canonical) ||
           source_user.email_address == target_user.email_address ||
           source_canonical == target_user.canonical_email
      LinkedEmail.insert!({
        user_id: target_user.id,
        email: source_user.email_address.strip.downcase,
        canonical_email: User.canonicalize_email(source_user.email_address),
        verified_at: Time.current,
        source: "admin_merge",
        created_at: Time.current,
        updated_at: Time.current
      })
      counts[:linked_email_created] = 1
    end

    # Transfer source's linked_emails to target, deleting any that conflict (exact or canonical)
    target_emails = [target_user.email_address] + LinkedEmail.where(user_id: target_user.id).pluck(:email)
    target_canonicals = [target_user.canonical_email] + LinkedEmail.where(user_id: target_user.id).pluck(:canonical_email)
    LinkedEmail.where(user_id: source_user.id, email: target_emails)
      .or(LinkedEmail.where(user_id: source_user.id, canonical_email: target_canonicals))
      .delete_all
    counts[:linked_email] = LinkedEmail.where(user_id: source_user.id).count
    LinkedEmail.where(user_id: source_user.id).update_all(user_id: target_user.id)

    counts
  end

  # ─── Preview helpers ───────────────────────────────────────────────

  def count_records(user)
    counts = {}

    # Direct user_id tables
    (BULK_TRANSFER + DEDUP_TRANSFER).each do |entry|
      model = entry[:model].constantize
      counts[entry[:model].underscore.to_sym] = model.where(entry[:fk] => user.id).count
    end

    # Complex dedup tables
    counts[:linked_email] = LinkedEmail.where(user_id: user.id).count
    counts[:social_connection] = SocialConnection.where(user_id: user.id).count
    counts[:email_event] = EmailEvent.where(user_id: user.id).count
    counts[:user_email] = UserEmail.where(user_id: user.id).count
    counts[:writing_voice] = WritingVoice.where(user_id: user.id).count
    counts[:voice_lab_run] = VoiceLabRun.where(user_id: user.id).count

    # has_one
    counts[:membership] = Membership.where(user_id: user.id).count
    counts[:applicant_screening] = ApplicantScreening.where(user_id: user.id).count
    counts[:political_profile] = UserPoliticalProfile.where(user_id: user.id).count

    # Sessions (will be destroyed, not transferred)
    counts[:session] = Session.where(user_id: user.id).count

    # Indirect FKs
    INDIRECT_REASSIGN.each do |entry|
      model = entry[:model].constantize
      key = :"#{entry[:model].underscore}_#{entry[:fk]}"
      counts[key] = model.where(entry[:fk] => user.id).count
    end

    counts.reject { |_, v| v == 0 }
  end

  def describe_membership_conflict
    source_m = source_user.membership
    target_m = target_user.membership

    return nil unless source_m && target_m

    src_priority = MEMBERSHIP_PRIORITY[source_m.status] || 0
    tgt_priority = MEMBERSHIP_PRIORITY[target_m.status] || 0
    default_keeper = src_priority > tgt_priority ? :source : :target

    {
      source: {
        status: source_m.status,
        membership_type: source_m.membership_type,
        applied_at: source_m.applied_at,
        approved_at: source_m.approved_at,
        activated_at: source_m.activated_at,
        expires_at: source_m.expires_at
      },
      target: {
        status: target_m.status,
        membership_type: target_m.membership_type,
        applied_at: target_m.applied_at,
        approved_at: target_m.approved_at,
        activated_at: target_m.activated_at,
        expires_at: target_m.expires_at
      },
      default_keeper: default_keeper
    }
  end

  def build_warnings(source_counts)
    warnings = []
    warnings << "Source has #{source_counts[:session]} active sessions that will be destroyed" if source_counts[:session]&.positive?
    warnings << "Source has Stripe payment records that will be transferred" if source_counts[:stripe_payment]&.positive?
    warnings << "Source has #{source_counts[:post_author_id]} authored posts" if source_counts[:post_author_id]&.positive?
    warnings
  end

  def log_phase(phase, message)
    Rails.logger.info "[AccountMerge] Phase #{phase}: #{message} (user##{source_user.id} → user##{target_user.id})"
  end

  # Clear ALL foreign key references pointing at records we're about to delete.
  # Uses INBOUND_FK_CLEANUP registry to find which tables/columns reference the target table.
  # Special-cases self-referential conversation_id (re-root instead of nullify).
  def clear_inbound_fk_references(table_name, record_ids)
    INBOUND_FK_CLEANUP.each do |ref_spec, referenced_table|
      next unless referenced_table == table_name

      ref_table, ref_column = ref_spec.split(".")
      ref_model = ref_table.classify.constantize

      if ref_table == table_name && ref_column == "conversation_id"
        # Self-referential conversation threads — re-root children to themselves
        ref_model.where(ref_column => record_ids).where.not(id: record_ids)
          .update_all(Arel.sql("#{ref_column} = id"))
      elsif ref_table == table_name
        # Other self-referential columns — nullify, excluding records being deleted
        ref_model.where(ref_column => record_ids).where.not(id: record_ids)
          .update_all(ref_column => nil)
      else
        ref_model.where(ref_column => record_ids).update_all(ref_column => nil)
      end
    end
  end
end
