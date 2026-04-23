require "test_helper"
require "rake"

class ApplicantsGenerateMissingOutreachTest < ActiveSupport::TestCase
  include ActiveJob::TestHelper

  TASK = "applicants:generate_missing_outreach".freeze

  setup do
    Rails.application.load_tasks unless Rake::Task.task_defined?(TASK)
    Rake::Task[TASK].reenable
    @prev_adapter = ActiveJob::Base.queue_adapter
    ActiveJob::Base.queue_adapter = :test
    ActiveJob::Base.queue_adapter.enqueued_jobs.clear
  end

  teardown do
    %w[EXECUTE FORCE MAX_BATCH].each { |k| ENV.delete(k) }
    ActiveJob::Base.queue_adapter = @prev_adapter
  end

  # ── Phase 1: outreach ──────────────────────────────────────

  test "dry run identifies missing outreach v2 applicants and enqueues nothing" do
    stuck = make_stuck_applicant!

    out = run_task

    assert_equal 0, outreach_jobs(out).size, "dry run must not enqueue"
    assert_match(/Mode: DRY_RUN/, out[:stdout])
    assert_match(/Phase 1.*Outreach/m, out[:stdout])
    assert_match(/Will process: 1/, out[:stdout])
    assert_match(/Membership:#{stuck.membership.id}/, out[:stdout])
  end

  test "EXECUTE=1 enqueues OutreachEmailGenerationJob for stuck outreach applicants" do
    stuck = make_stuck_applicant!(with_screening: true)
    ENV["EXECUTE"] = "1"

    out = run_task

    jobs = outreach_jobs(out)
    assert_equal 1, jobs.size
    assert_equal stuck.id, jobs.first["arguments"].first
    assert_equal "step_1", jobs.first["arguments"].last["step"]
    assert_match(/Outreach enqueued: 1\/1/, out[:stdout])
  end

  test "also enqueues ApplicantScreeningJob when stuck applicant has no screening" do
    make_stuck_applicant!(with_screening: false)
    ENV["EXECUTE"] = "1"

    out = run_task

    assert_equal 1, screening_jobs(out).size, "should enqueue screening when missing"
    assert_equal 1, outreach_jobs(out).size
    assert_match(/enqueued ApplicantScreeningJob/, out[:stdout])
  end

  test "skips ApplicantScreeningJob when stuck applicant already has a screening" do
    make_stuck_applicant!(with_screening: true)
    ENV["EXECUTE"] = "1"

    out = run_task

    assert_equal 0, screening_jobs(out).size, "should NOT enqueue screening when already present"
    assert_equal 1, outreach_jobs(out).size
  end

  test "skips v2 applicants who already have a non-failed step_1 draft" do
    stuck = make_stuck_applicant!
    UserEmail.create!(user: stuck, email_type: "outreach", outreach_step: "step_1", status: "generated")
    ENV["EXECUTE"] = "1"

    out = run_task

    assert_equal 0, outreach_jobs(out).size
    assert_match(/Will process: 0/, out[:stdout])
  end

  test "preserves cancelled drafts and skips applicants whose only draft is cancelled" do
    stuck = make_stuck_applicant!
    cancelled = UserEmail.create!(user: stuck, email_type: "outreach", outreach_step: "step_1", status: "cancelled")
    ENV["EXECUTE"] = "1"

    out = run_task

    assert_equal 0, outreach_jobs(out).size, "cancelled = admin decision; should not regenerate"
    assert UserEmail.exists?(id: cancelled.id), "cancelled draft must be preserved"
    assert_match(/Has cancelled draft \(skipped — admin decision\): 1/, out[:stdout])
  end

  test "re-enqueues and cleans up failed drafts (failed is transient, not terminal)" do
    stuck = make_stuck_applicant!(with_screening: true)
    failed = UserEmail.create!(user: stuck, email_type: "outreach", outreach_step: "step_1", status: "failed")
    ENV["EXECUTE"] = "1"

    out = run_task

    assert_equal 1, outreach_jobs(out).size
    assert_nil UserEmail.find_by(id: failed.id), "failed draft should be cleaned up"
  end

  test "skips v1 memberships" do
    user = create_user!
    m = user.build_membership(membership_version: 1)
    m.save!(validate: false)
    m.update_columns(status: "applied", applied_at: 1.day.ago)
    ENV["EXECUTE"] = "1"

    out = run_task

    assert_equal 0, outreach_jobs(out).size
  end

  test "skips memberships that already have an outreach_conversation_id" do
    user = create_user!
    m = user.build_membership(membership_version: 2)
    m.save!(validate: false)
    m.update_columns(status: "applied", applied_at: 1.day.ago, outreach_conversation_id: 99999)
    ENV["EXECUTE"] = "1"

    out = run_task

    assert_equal 0, outreach_jobs(out).size
  end

  test "handles empty cohort cleanly" do
    out = run_task

    assert_equal 0, outreach_jobs(out).size
    assert_match(/Will process: 0/, out[:stdout])
    assert_match(/Dry run complete \(would enqueue 0 outreach \+ 0 welcome\)/, out[:stdout])
  end

  # ── Phase 2: stuck welcome ─────────────────────────────────

  test "dry run identifies stuck welcome rows and enqueues nothing" do
    stuck = make_stuck_applicant!(with_screening: true)
    UserEmail.create!(user: stuck, email_type: "welcome", status: "generating")
    # Give them a generated outreach so they're NOT in the outreach cohort
    UserEmail.create!(user: stuck, email_type: "outreach", outreach_step: "step_1", status: "generated")

    out = run_task

    assert_equal 0, welcome_jobs(out).size, "dry run must not enqueue"
    assert_match(/Phase 2.*Welcome/m, out[:stdout])
    assert_match(/Will re-enqueue: 1/, out[:stdout])
  end

  test "EXECUTE=1 re-enqueues WelcomeEmailGenerationJob for stuck welcome rows" do
    stuck = make_stuck_applicant!(with_screening: true)
    welcome = UserEmail.create!(user: stuck, email_type: "welcome", status: "generating")
    UserEmail.create!(user: stuck, email_type: "outreach", outreach_step: "step_1", status: "generated")
    ENV["EXECUTE"] = "1"

    out = run_task

    jobs = welcome_jobs(out)
    assert_equal 1, jobs.size, "should enqueue welcome job"
    assert_equal stuck.id, jobs.first["arguments"].first
    assert UserEmail.exists?(id: welcome.id), "stuck welcome row preserved (job re-runs against it)"
    assert_match(/Welcome  enqueued: 1\/1/, out[:stdout])
  end

  test "ignores welcome rows that already finished generating" do
    stuck = make_stuck_applicant!(with_screening: true)
    UserEmail.create!(user: stuck, email_type: "welcome", status: "generated")
    UserEmail.create!(user: stuck, email_type: "outreach", outreach_step: "step_1", status: "generated")
    ENV["EXECUTE"] = "1"

    out = run_task

    assert_equal 0, welcome_jobs(out).size
  end

  test "ignores welcome rows for v1 or non-applied memberships" do
    # v1 stuck welcome
    v1_user = create_user!
    m1 = v1_user.build_membership(membership_version: 1); m1.save!(validate: false)
    m1.update_columns(status: "applied", applied_at: 1.day.ago)
    UserEmail.create!(user: v1_user, email_type: "welcome", status: "generating")

    # v2 approved with stuck welcome (out of scope — not applied)
    approved_user = create_user!
    m2 = approved_user.build_membership(membership_version: 2); m2.save!(validate: false)
    m2.update_columns(status: "approved")
    UserEmail.create!(user: approved_user, email_type: "welcome", status: "generating")

    ENV["EXECUTE"] = "1"
    out = run_task

    assert_equal 0, welcome_jobs(out).size
    assert_equal 0, outreach_jobs(out).size
  end

  test "handles users in BOTH cohorts (outreach missing AND welcome stuck)" do
    stuck = make_stuck_applicant!(with_screening: true)
    UserEmail.create!(user: stuck, email_type: "welcome", status: "generating")
    ENV["EXECUTE"] = "1"

    out = run_task

    assert_equal 1, outreach_jobs(out).size
    assert_equal 1, welcome_jobs(out).size
    assert_match(/Total jobs to enqueue: 2/, out[:stdout])
  end

  # ── Safety caps ────────────────────────────────────────────

  test "MAX_BATCH cap counts outreach + welcome combined" do
    2.times { make_stuck_applicant! }
    welcome_user = make_stuck_applicant!(with_screening: true)
    UserEmail.create!(user: welcome_user, email_type: "welcome", status: "generating")
    UserEmail.create!(user: welcome_user, email_type: "outreach", outreach_step: "step_1", status: "generated")

    ENV["EXECUTE"] = "1"
    ENV["MAX_BATCH"] = "2"

    out = run_task

    assert_equal 0, outreach_jobs(out).size, "must not enqueue when over cap"
    assert_equal 0, welcome_jobs(out).size
    assert_match(/ABORT: total jobs \(3\) exceeds MAX_BATCH \(2\)/, out[:stdout])
  end

  test "FORCE=1 bypasses MAX_BATCH cap" do
    3.times { make_stuck_applicant!(with_screening: true) }
    ENV["EXECUTE"] = "1"
    ENV["MAX_BATCH"] = "2"
    ENV["FORCE"] = "1"

    out = run_task

    assert_equal 3, outreach_jobs(out).size, "FORCE should bypass the cap"
  end

  test "per-record exception does not abort the batch" do
    s1 = make_stuck_applicant!(with_screening: true)
    s2 = make_stuck_applicant!(with_screening: true)
    ENV["EXECUTE"] = "1"
    boom_user_id = s1.id

    OutreachEmailGenerationJob.singleton_class.alias_method(:_orig_perform_later, :perform_later)
    OutreachEmailGenerationJob.singleton_class.define_method(:perform_later) do |user_id, **kwargs|
      raise "boom" if user_id == boom_user_id
      ActiveJob::Base.queue_adapter.enqueued_jobs << {
        "job_class" => "OutreachEmailGenerationJob",
        "arguments" => [user_id, kwargs.stringify_keys]
      }
    end

    begin
      run_task
    ensure
      OutreachEmailGenerationJob.singleton_class.alias_method(:perform_later, :_orig_perform_later)
      OutreachEmailGenerationJob.singleton_class.remove_method(:_orig_perform_later)
    end

    enqueued_user_ids = ActiveJob::Base.queue_adapter.enqueued_jobs
      .select { |j| j["job_class"] == "OutreachEmailGenerationJob" }
      .map { |j| j["arguments"].first }
    assert_includes enqueued_user_ids, s2.id, "s2 must still be enqueued after s1 raises"
  end

  private

  def create_user!
    email = "stuck-#{SecureRandom.hex(6)}@example.com"
    User.create!(
      name: "Test #{SecureRandom.hex(4)}",
      email_address: email,
      canonical_email: email,
      password_digest: BCrypt::Password.create("password")
    )
  end

  # Build a v2 applied membership that mirrors the 04-11 stuck state:
  # status=applied, version=2, no outreach_conversation_id, no UserEmail rows.
  # Bypasses callbacks so auto_generate_first_outreach doesn't fire.
  def make_stuck_applicant!(with_screening: false)
    user = create_user!
    user.create_applicant_screening!(screening_status: "completed", affinity_score: 50) if with_screening
    m = user.build_membership(membership_version: 2)
    m.save!(validate: false)
    m.update_columns(status: "applied", applied_at: 1.day.ago, outreach_conversation_id: nil)
    user
  end

  def run_task
    Rake::Task[TASK].reenable
    stdout = capture_io { Rake::Task[TASK].invoke }
    {
      stdout: stdout.first.to_s + stdout.last.to_s,
      jobs: ActiveJob::Base.queue_adapter.enqueued_jobs.dup
    }
  end

  def outreach_jobs(out)
    out[:jobs].select { |j| j["job_class"] == "OutreachEmailGenerationJob" }
  end

  def welcome_jobs(out)
    out[:jobs].select { |j| j["job_class"] == "WelcomeEmailGenerationJob" }
  end

  def screening_jobs(out)
    out[:jobs].select { |j| j["job_class"] == "ApplicantScreeningJob" }
  end
end
