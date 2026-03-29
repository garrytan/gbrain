require "test_helper"

class AccountMergeServiceTest < ActiveSupport::TestCase
  include ActionMailer::TestHelper

  setup do
    @source = User.create!(email_address: "merge-source@test.com", password: "password123", name: "Source User")
    @target = User.create!(email_address: "merge-target@test.com", password: "password123", name: "Target User")
    @admin = users(:admin_user)

    # AdminAuditEvent.log! requires Current.session
    Current.session = @admin.sessions.create!
  end

  teardown do
    Current.session = nil
  end

  private

  def build_service(source: @source, target: @target, admin: @admin)
    AccountMergeService.new(source_user: source, target_user: target, performed_by: admin)
  end

  def create_membership(user, status:, type: "standard")
    Membership.create!(
      user: user,
      status: status,
      membership_type: type,
      location: "San Francisco, CA",
      civic_issues: "Housing",
      civic_engagement: "Voted",
      why_join: "I want to be part of a community that cares about making the Bay Area a better place to live and work for everyone.",
      grew_up: "I grew up in the Sunset district of San Francisco watching my parents struggle to afford their rent even as tech money poured into the city.",
      civic_anger_story: "When my local supervisor killed a one hundred unit housing project on Geary Boulevard because five homeowners complained about parking.",
      most_broken: "The permitting process in San Francisco takes three to five years to approve even a simple housing project that could help families.",
      influential_leader: "Scott Wiener showed me that you can be a progressive Democrat and still fight vigorously for more housing for working families.",
      applied_at: 30.days.ago,
      approved_at: status.in?(%w[approved active]) ? 25.days.ago : nil,
      activated_at: status == "active" ? 25.days.ago : nil,
      activation_source: status == "active" ? "receipt" : nil,
      expires_at: status == "active" ? 1.year.from_now : nil
    )
  end

  # Create a comment bypassing the "only verified members can comment" validation
  def create_comment(user:, post:, body:)
    comment = Comment.new(user: user, post: post, body: body, moderation_status: "visible")
    comment.save!(validate: false)
    comment
  end

  def create_social_connection(user:, provider:, uid:, disconnected_at: nil)
    SocialConnection.create!(
      user: user, provider: provider, uid: uid,
      verified_at: Time.current, disconnected_at: disconnected_at
    )
  end

  # ─── Validation tests ─────────────────────────────────────

  public

  test "rejects self-merge" do
    error = assert_raises(AccountMergeService::Error) { build_service(source: @source, target: @source).execute! }
    assert_match(/Cannot merge a user into themselves/, error.message)
  end

  test "rejects already-merged source" do
    @source.update!(merged_at: Time.current, merged_into: @target)
    error = assert_raises(AccountMergeService::Error) { build_service.execute! }
    assert_match(/already been merged/, error.message)
  end

  test "rejects already-merged target" do
    @target.update!(merged_at: Time.current, merged_into: @source)
    error = assert_raises(AccountMergeService::Error) { build_service.execute! }
    assert_match(/already been merged/, error.message)
  end

  test "rejects admin source" do
    error = assert_raises(AccountMergeService::Error) { build_service(source: @admin).execute! }
    assert_match(/Cannot merge admin/, error.message)
  end

  test "rejects admin target" do
    error = assert_raises(AccountMergeService::Error) { build_service(target: @admin).execute! }
    assert_match(/Cannot merge into an admin/, error.message)
  end

  test "valid merge succeeds" do
    result = build_service.execute!
    assert_kind_of Hash, result
  end

  # ─── Preview tests ─────────────────────────────────────────

  test "preview returns counts without mutating" do
    post = posts(:published_post)
    create_comment(user: @source, post: post, body: "test comment from source")

    preview = build_service.preview

    assert_kind_of Hash, preview
    assert preview[:source_counts][:comment] >= 1
    assert_nil @source.reload.merged_at, "preview must not mutate"
  end

  test "preview shows membership conflict when both users have memberships" do
    create_membership(@source, status: "applied")
    create_membership(@target, status: "active")

    preview = build_service.preview

    assert_not_nil preview[:membership_conflict]
    assert_equal "applied", preview[:membership_conflict][:source][:status]
    assert_equal "active", preview[:membership_conflict][:target][:status]
    assert_equal :target, preview[:membership_conflict][:default_keeper]
  end

  test "preview returns nil membership_conflict when only one has membership" do
    create_membership(@source, status: "active")

    preview = build_service.preview
    assert_nil preview[:membership_conflict]
  end

  # ─── Phase 1: Session destruction ──────────────────────────

  test "destroys source sessions" do
    3.times { @source.sessions.create! }

    result = build_service.execute!

    assert_equal 0, Session.where(user_id: @source.id).count
    assert_equal 3, result[:sessions_destroyed]
  end

  # ─── Phase 2: Membership resolution ────────────────────────

  test "moves source membership to target when target has none" do
    source_m = create_membership(@source, status: "active")

    build_service.execute!

    source_m.reload
    assert_equal @target.id, source_m.user_id
  end

  test "keeps target membership by default when target is farther along" do
    source_m = create_membership(@source, status: "applied")
    target_m = create_membership(@target, status: "active")

    build_service.execute!

    assert_raises(ActiveRecord::RecordNotFound) { source_m.reload }
    assert_equal @target.id, target_m.reload.user_id
  end

  test "keeps source membership when admin chooses source" do
    source_m = create_membership(@source, status: "applied")
    target_m = create_membership(@target, status: "active")

    build_service.execute!(keep_membership: :source)

    assert_raises(ActiveRecord::RecordNotFound) { target_m.reload }
    assert_equal @target.id, source_m.reload.user_id
  end

  test "keeps target membership when admin chooses target" do
    source_m = create_membership(@source, status: "active")
    target_m = create_membership(@target, status: "applied")

    build_service.execute!(keep_membership: :target)

    assert_raises(ActiveRecord::RecordNotFound) { source_m.reload }
    assert_equal @target.id, target_m.reload.user_id
  end

  test "default keeper is source when source status is higher priority" do
    create_membership(@source, status: "active")
    create_membership(@target, status: "applied")

    preview = build_service.preview
    assert_equal :source, preview[:membership_conflict][:default_keeper]
  end

  # ─── Phase 2: Applicant screening resolution ───────────────

  test "moves source screening to target when target has none" do
    create_membership(@source, status: "applied")
    source_s = ApplicantScreening.create!(user: @source, screening_status: "pending")

    build_service.execute!

    assert_equal @target.id, source_s.reload.user_id
  end

  test "screening follows membership choice" do
    create_membership(@source, status: "active")
    create_membership(@target, status: "applied")
    source_s = ApplicantScreening.create!(user: @source, screening_status: "completed")
    target_s = ApplicantScreening.create!(user: @target, screening_status: "pending")

    build_service.execute!(keep_membership: :source)

    assert_raises(ActiveRecord::RecordNotFound) { target_s.reload }
    assert_equal @target.id, source_s.reload.user_id
  end

  # ─── Phase 2: Political profile resolution ─────────────────

  test "moves source political profile to target when target has none" do
    source_pp = UserPoliticalProfile.create!(user: @source)

    build_service.execute!

    assert_equal @target.id, source_pp.reload.user_id
  end

  test "keeps target political profile when both exist" do
    source_pp = UserPoliticalProfile.create!(user: @source)
    target_pp = UserPoliticalProfile.create!(user: @target)

    build_service.execute!

    assert_raises(ActiveRecord::RecordNotFound) { source_pp.reload }
    assert_equal @target.id, target_pp.reload.user_id
  end

  # ─── Phase 2: Avatar resolution ────────────────────────────

  test "moves source avatar to target when target has none" do
    @source.avatar.attach(io: StringIO.new("fake"), filename: "avatar.png", content_type: "image/png")

    build_service.execute!

    assert @target.reload.avatar.attached?
    refute @source.reload.avatar.attached?
  end

  test "keeps target avatar when both exist" do
    @source.avatar.attach(io: StringIO.new("source"), filename: "source.png", content_type: "image/png")
    @target.avatar.attach(io: StringIO.new("target"), filename: "target.png", content_type: "image/png")

    build_service.execute!

    assert @target.reload.avatar.attached?
    assert_equal "target.png", @target.avatar.filename.to_s
  end

  # ─── Phase 2: Phone number resolution ─────────────────────

  test "transfers phone number from source when target has none" do
    @source.update_columns(phone_number: "5551234567")
    @target.update_columns(phone_number: nil)

    build_service.execute!

    assert_equal "5551234567", @target.reload.phone_number
  end

  test "keeps target phone number when both exist" do
    @source.update_columns(phone_number: "5551234567")
    @target.update_columns(phone_number: "9998887777")

    build_service.execute!

    assert_equal "9998887777", @target.reload.phone_number
  end

  test "handles merge when neither user has phone number" do
    @source.update_columns(phone_number: nil)
    @target.update_columns(phone_number: nil)

    build_service.execute!

    assert_nil @target.reload.phone_number
  end

  # ─── Phase 3: Dedup transfer ───────────────────────────────

  test "dedup transfer removes duplicates and transfers remaining" do
    group_a = ActionGroup.create!(name: "Group A")
    group_b = ActionGroup.create!(name: "Group B")

    # Both users in group A (duplicate), only source in group B
    ActionGroupMembership.create!(user: @source, action_group: group_a)
    ActionGroupMembership.create!(user: @target, action_group: group_a)
    ActionGroupMembership.create!(user: @source, action_group: group_b)

    build_service.execute!

    target_groups = ActionGroupMembership.where(user_id: @target.id).pluck(:action_group_id)
    assert_includes target_groups, group_a.id
    assert_includes target_groups, group_b.id
    assert_equal 0, ActionGroupMembership.where(user_id: @source.id).count
  end

  test "dedup transfer with comment subscriptions" do
    post = posts(:published_post)
    other_post = posts(:secondary_post)

    # Both subscribed to same post (duplicate), source also subscribed to another
    CommentSubscription.create!(user: @source, post: post)
    CommentSubscription.create!(user: @target, post: post)
    CommentSubscription.create!(user: @source, post: other_post)

    build_service.execute!

    target_subs = CommentSubscription.where(user_id: @target.id).pluck(:post_id)
    assert_includes target_subs, post.id
    assert_includes target_subs, other_post.id
    assert_equal 0, CommentSubscription.where(user_id: @source.id).count
  end

  test "dedup transfer clears inbound FKs before deleting (event_invitations)" do
    event = events(:launch_party) rescue Event.create!(name: "FK Test Event", starts_at: 1.day.from_now)

    # Both users invited to same event (duplicate)
    source_invite = EventInvitation.create!(user: @source, event: event)
    EventInvitation.create!(user: @target, event: event)

    # A user_email references the source's invitation (inbound FK)
    email = UserEmail.create!(user: @source, email_type: "event_invitation", status: "sent",
                              event_invitation: source_invite)

    # Should not raise PG::ForeignKeyViolation
    build_service.execute!

    # The invitation was deleted (dupe), email's FK was nullified
    email.reload
    assert_nil email.event_invitation_id
    assert_equal @target.id, email.user_id
  end

  # ─── Phase 3b: Complex dedup (social_connections) ──────────

  test "social connections dedup respects conditional unique index" do
    # Target has active X connection
    create_social_connection(user: @target, provider: "x", uid: "target-x-123")
    # Source has active X connection (conflict) + active LinkedIn (no conflict)
    create_social_connection(user: @source, provider: "x", uid: "source-x-456")
    create_social_connection(user: @source, provider: "linkedin", uid: "source-linkedin-789")
    # Source has disconnected X (should still transfer — unique index only applies to active)
    create_social_connection(user: @source, provider: "x", uid: "source-x-old", disconnected_at: 1.day.ago)

    build_service.execute!

    target_connections = SocialConnection.where(user_id: @target.id)
    assert target_connections.exists?(provider: "x", disconnected_at: nil), "target kept its X connection"
    assert target_connections.exists?(provider: "linkedin"), "source LinkedIn transferred"
    assert_equal 0, SocialConnection.where(user_id: @source.id).count
  end

  # ─── Phase 3b: Complex dedup (writing_voices) ─────────────

  test "writing voices dedup unsets source primary when target already has primary" do
    WritingVoice.create!(user: @target, name: "Target Voice", is_primary: true)
    WritingVoice.create!(user: @source, name: "Source Voice", is_primary: true)
    WritingVoice.create!(user: @source, name: "Source Voice 2", is_primary: false)

    build_service.execute!

    target_voices = WritingVoice.where(user_id: @target.id)
    assert_equal 3, target_voices.count
    assert_equal 1, target_voices.where(is_primary: true).count, "only one primary voice"
    assert_equal "Target Voice", target_voices.find_by(is_primary: true).name
  end

  # ─── Phase 3b: Complex dedup (user_emails) ─────────────────

  test "user_emails dedup handles digest_run_id uniqueness" do
    digest_run = digest_runs(:sent_run)

    UserEmail.create!(user: @target, email_type: "digest", status: "sent", digest_run: digest_run)
    UserEmail.create!(user: @source, email_type: "digest", status: "sent", digest_run: digest_run)
    # Source also has a non-digest email (no conflict)
    UserEmail.create!(user: @source, email_type: "outreach", status: "pending")

    build_service.execute!

    assert_equal 0, UserEmail.where(user_id: @source.id).count
    # Target should have its original digest + source's outreach
    assert UserEmail.exists?(user_id: @target.id, email_type: "digest", digest_run_id: digest_run.id)
    assert UserEmail.exists?(user_id: @target.id, email_type: "outreach")
  end

  test "user_emails dedup clears all FK references before deleting dupes" do
    digest_run = digest_runs(:sent_run)

    # Target has a digest email for this run
    UserEmail.create!(user: @target, email_type: "digest", status: "sent", digest_run: digest_run)

    # Source has a digest email for the same run (will be a dupe) — this is the conversation root
    source_root = UserEmail.create!(user: @source, email_type: "digest", status: "sent", digest_run: digest_run)

    # FK 1: conversation_id self-reference (another email in the thread)
    followup = UserEmail.create!(user: @source, email_type: "outreach", status: "pending")
    followup.update_column(:conversation_id, source_root.id)

    # FK 2: reminder_for_email_id self-reference
    reminder = UserEmail.create!(user: @source, email_type: "outreach", status: "pending")
    reminder.update_column(:reminder_for_email_id, source_root.id)

    # FK 3: link_clicks.user_email_id
    short_link = ShortLink.create!(original_url: "https://garryslist.org/test-merge-#{SecureRandom.hex(4)}", code: SecureRandom.hex(3))
    link_click = LinkClick.create!(short_link: short_link, user: @source, user_email: source_root)

    # This should not raise PG::ForeignKeyViolation
    build_service.execute!

    assert_equal 0, UserEmail.where(user_id: @source.id).count
    # Conversation re-rooted to itself
    followup.reload
    assert_equal followup.id, followup.conversation_id
    assert_equal @target.id, followup.user_id
    # Reminder pointer nullified
    reminder.reload
    assert_nil reminder.reminder_for_email_id
    # Link click user_email_id nullified
    link_click.reload
    assert_nil link_click.user_email_id
  end

  # ─── Phase 4: Bulk transfer ────────────────────────────────

  test "bulk transfers comments" do
    post = posts(:published_post)
    c1 = create_comment(user: @source, post: post, body: "Comment 1")
    c2 = create_comment(user: @source, post: post, body: "Comment 2")

    build_service.execute!

    assert_equal @target.id, c1.reload.user_id
    assert_equal @target.id, c2.reload.user_id
    assert_equal 0, Comment.where(user_id: @source.id).count
  end

  test "bulk transfers chat conversations" do
    conv = ChatConversation.create!(user: @source, title: "Test Chat")

    build_service.execute!

    assert_equal @target.id, conv.reload.user_id
  end

  test "bulk transfers user memories" do
    memory = UserMemory.create!(
      user: @source, memory_type: "fact", category: "behavior",
      content: "Test memory", confidence: 80, source_context: "test"
    )

    build_service.execute!

    assert_equal @target.id, memory.reload.user_id
  end

  test "bulk transfers login events" do
    event = LoginEvent.create!(user: @source, ip_address: "1.2.3.4")

    build_service.execute!

    assert_equal @target.id, event.reload.user_id
  end

  # ─── Phase 5: Indirect FK reassignment ─────────────────────

  test "reassigns posts.author_id" do
    post = Post.create!(author: @source, title: "Source's Post", status: "draft", visibility: "public")

    build_service.execute!

    assert_equal @target.id, post.reload.author_id
  end

  test "reassigns user_notes.author_id" do
    note = UserNote.create!(user: @target, author: @source, body: "Note by source")

    build_service.execute!

    assert_equal @target.id, note.reload.author_id
  end

  test "does NOT reassign admin_audit_events (audit trail)" do
    event = AdminAuditEvent.create!(
      admin_user: @source,
      action: "test_action",
      ip_address: "127.0.0.1"
    )

    build_service.execute!

    assert_equal @source.id, event.reload.admin_user_id, "audit trail must not be reassigned"
  end

  test "reassigns users.blocked_by_id pointing at source" do
    other = User.create!(email_address: "other@test.com", password: "password123", name: "Other User")
    other.update!(blocked_at: Time.current, blocked_by: @source)

    build_service.execute!

    assert_equal @target.id, other.reload.blocked_by_id
  end

  # ─── Phase 6: Soft-delete ──────────────────────────────────

  test "soft-deletes source user" do
    build_service.execute!

    @source.reload
    assert @source.merged?
    assert_equal @target.id, @source.merged_into_id
    assert_not_nil @source.merged_at
    assert_not_nil @source.blocked_at
    assert_equal @admin.id, @source.blocked_by_id
  end

  test "preserves source email address (locks re-registration)" do
    original_email = @source.email_address

    build_service.execute!

    assert_equal original_email, @source.reload.email_address
  end

  # ─── Phase 7: Notification emails ──────────────────────────

  test "queues notification emails to both accounts" do
    assert_enqueued_emails 2 do
      build_service.execute!
    end
  end

  # ─── Phase 8: Audit event ──────────────────────────────────

  test "creates audit event with merge details" do
    assert_difference -> { AdminAuditEvent.count }, 1 do
      build_service.execute!
    end

    event = AdminAuditEvent.last
    assert_equal "merge_user", event.action
    assert_equal @target.id, event.target_id
    assert_equal @source.id, event.metadata["source_user_id"]
    assert_equal "merge-source@test.com", event.metadata["source_email"]
  end

  # ─── Error wrapping ────────────────────────────────────────

  test "wraps RecordNotUnique as service error" do
    AccountMergeService.any_instance.stubs(:transfer_with_dedup).raises(
      ActiveRecord::RecordNotUnique.new("duplicate key value violates unique constraint \"index_action_group_memberships_on_user_group\"")
    )

    error = assert_raises(AccountMergeService::Error) { build_service.execute! }
    assert_match(/duplicate record conflict/, error.message)
  end

  test "wraps LockWaitTimeout as service error" do
    AccountMergeService.any_instance.stubs(:transfer_with_dedup).raises(
      ActiveRecord::LockWaitTimeout.new("lock timeout")
    )

    error = assert_raises(AccountMergeService::Error) { build_service.execute! }
    assert_match(/lock timeout/, error.message)
  end

  # ─── Transaction rollback ──────────────────────────────────

  test "rolls back all changes on mid-merge failure" do
    post = posts(:published_post)
    comment = create_comment(user: @source, post: post, body: "Should stay with source")
    session = @source.sessions.create!

    # Force failure in Phase 4 bulk transfer by stubbing on a specific model
    UserMemory.stubs(:where).raises(StandardError, "simulated failure")

    assert_raises(StandardError) { build_service.execute! }

    # Nothing should have changed
    assert_equal @source.id, comment.reload.user_id
    assert_nil @source.reload.merged_at
    assert session.reload.persisted?
  end

  # ─── Drift detection ───────────────────────────────────────

  test "all FK constraints referencing users table are registered in the service" do
    structure_sql = File.read(Rails.root.join("db/structure.sql"))

    # Parse FK constraints: each is a two-line pattern in structure.sql
    # ALTER TABLE ONLY public.table_name
    #     ADD CONSTRAINT ... FOREIGN KEY (column) REFERENCES public.users(id)...
    fk_refs = []
    lines = structure_sql.lines
    lines.each_with_index do |line, i|
      if line =~ /FOREIGN KEY \((\w+)\) REFERENCES public\.users\(id\)/
        column = $1
        # Look backwards for the ALTER TABLE line
        (1..5).each do |offset|
          prev = lines[i - offset]
          if prev =~ /ALTER TABLE ONLY public\.(\w+)/
            fk_refs << "#{$1}.#{column}"
            break
          end
        end
      end
    end
    fk_refs.sort!.uniq!

    registered = AccountMergeService.all_registered_fk_refs

    missing = fk_refs - registered
    assert_empty missing,
      "These FK constraints to users(id) in structure.sql are NOT registered in AccountMergeService:\n" \
      "#{missing.join("\n")}\n\n" \
      "Add them to one of: BULK_TRANSFER, DEDUP_TRANSFER, INDIRECT_REASSIGN, INDIRECT_KEEP, " \
      "HAS_ONE_HANDLED, DESTROYED, or COMPLEX_DEDUP"
  end

  test "all inbound FKs to tables with delete_all are registered in INBOUND_FK_CLEANUP" do
    structure_sql = File.read(Rails.root.join("db/structure.sql"))
    lines = structure_sql.lines
    delete_tables = AccountMergeService.tables_with_deletes

    # Find all FKs pointing at tables we delete from
    inbound_fks = []
    lines.each_with_index do |line, i|
      delete_tables.each do |table|
        if line =~ /FOREIGN KEY \((\w+)\) REFERENCES public\.#{Regexp.escape(table)}\(id\)/
          column = $1
          (1..5).each do |offset|
            prev = lines[i - offset]
            if prev =~ /ALTER TABLE ONLY public\.(\w+)/
              inbound_fks << "#{$1}.#{column}"
              break
            end
          end
        end
      end
    end
    inbound_fks.sort!.uniq!

    registered = AccountMergeService::INBOUND_FK_CLEANUP.keys.sort

    missing = inbound_fks - registered
    assert_empty missing,
      "These FK constraints point at tables that AccountMergeService deletes from, " \
      "but are NOT registered in INBOUND_FK_CLEANUP:\n" \
      "#{missing.join("\n")}\n\n" \
      "Add them to INBOUND_FK_CLEANUP so clear_inbound_fk_references handles them before delete_all. " \
      "Without this, merging users with records in these tables will hit PG::ForeignKeyViolation."
  end

  # ─── Mega-merge integration test ───────────────────────────

  test "mega-merge: source has records in many tables, all transferred or handled" do
    post = posts(:published_post)

    # Phase 1: Sessions
    3.times { @source.sessions.create! }

    # Phase 2: has_one (active membership so comments work too)
    source_m = create_membership(@source, status: "active")

    # Phase 3: Dedup tables
    group = ActionGroup.create!(name: "Merge Test Group")
    ActionGroupMembership.create!(user: @source, action_group: group)
    CommentSubscription.create!(user: @source, post: post)
    event = events(:launch_party) rescue Event.create!(name: "Test Event")
    EventInvitation.create!(user: @source, event: event)

    # Phase 3b: Complex dedup
    create_social_connection(user: @source, provider: "x", uid: "mega-x-123")
    WritingVoice.create!(user: @source, name: "Mega Voice", is_primary: true)

    # Phase 4: Bulk transfer
    comment = create_comment(user: @source, post: post, body: "Mega merge comment")
    conv = ChatConversation.create!(user: @source, title: "Mega Chat")
    memory = UserMemory.create!(
      user: @source, memory_type: "fact", category: "behavior",
      content: "Mega memory", confidence: 80, source_context: "test"
    )
    login = LoginEvent.create!(user: @source, ip_address: "10.0.0.1")
    article_view = ArticleView.create!(user: @source, post: post, visited_at: Time.current, duration_seconds: 30)
    user_reply = UserReply.create!(user: @source, from_email: "merge-source@test.com", subject: "test", raw_body: "reply body")
    follow_up = FollowUp.create!(user: @source, prompt: "Follow up on housing discussion", status: "pending")

    # Phase 5: Indirect FK
    authored_post = Post.create!(author: @source, title: "Source Post", status: "draft", visibility: "public")
    note_by_source = UserNote.create!(user: @target, author: @source, body: "Note authored by source")

    # Execute
    result = build_service.execute!

    # Verify: NO source records remain in transfer tables
    assert_equal 0, Session.where(user_id: @source.id).count, "sessions should be destroyed"
    assert_equal 0, ActionGroupMembership.where(user_id: @source.id).count
    assert_equal 0, CommentSubscription.where(user_id: @source.id).count
    assert_equal 0, SocialConnection.where(user_id: @source.id).count
    assert_equal 0, WritingVoice.where(user_id: @source.id).count
    assert_equal 0, Comment.where(user_id: @source.id).count
    assert_equal 0, ChatConversation.where(user_id: @source.id).count
    assert_equal 0, UserMemory.where(user_id: @source.id).count
    assert_equal 0, LoginEvent.where(user_id: @source.id).count
    assert_equal 0, ArticleView.where(user_id: @source.id).count
    assert_equal 0, UserReply.where(user_id: @source.id).count
    assert_equal 0, FollowUp.where(user_id: @source.id).count
    assert_equal 0, Post.where(author_id: @source.id).count
    assert_equal 0, UserNote.where(author_id: @source.id).count
    assert_equal 0, EventInvitation.where(user_id: @source.id).count

    # Verify: target has the records
    assert_equal @target.id, comment.reload.user_id
    assert_equal @target.id, conv.reload.user_id
    assert_equal @target.id, memory.reload.user_id
    assert_equal @target.id, login.reload.user_id
    assert_equal @target.id, authored_post.reload.author_id
    assert_equal @target.id, note_by_source.reload.author_id
    assert_equal @target.id, source_m.reload.user_id

    # Verify: source is soft-deleted
    @source.reload
    assert @source.merged?
    assert_equal @target.id, @source.merged_into_id
    assert @source.blocked?

    # Verify: result hash has counts
    assert result[:sessions_destroyed] >= 3
    assert result.values.sum > 0
  end
end
