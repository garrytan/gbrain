require "test_helper"

class EvaluatePostWorthinessJobTest < ActiveSupport::TestCase
  include ActiveJob::TestHelper

  setup do
    @bundle = content_bundles(:thread_bundle)
  end

  test "skips if already evaluated" do
    @bundle.update!(worthiness_evaluated_at: Time.current)
    # Should return without error
    assert_nothing_raised { EvaluatePostWorthinessJob.perform_now(@bundle.id) }
  end

  test "skips if not from garrytan" do
    # The root content source metadata doesn't have author_username = garrytan
    source = @bundle.root_content_source
    source.update!(metadata: { "author_username" => "someone_else" })

    assert_nothing_raised { EvaluatePostWorthinessJob.perform_now(@bundle.id) }
  end

  test "evaluates worthy bundle from garrytan" do
    source = @bundle.root_content_source
    source.update!(metadata: { "author_username" => "garrytan" })
    @bundle.update!(worthiness_evaluated_at: nil)

    PostWorthinessEvaluator.any_instance.stubs(:evaluate!).returns(true)

    assert_enqueued_with(job: GeneratePostFromBundleJob) do
      EvaluatePostWorthinessJob.perform_now(@bundle.id)
    end
  end

  test "does not queue generation for unworthy bundle" do
    source = @bundle.root_content_source
    source.update!(metadata: { "author_username" => "garrytan" })
    @bundle.update!(worthiness_evaluated_at: nil)

    PostWorthinessEvaluator.any_instance.stubs(:evaluate!).returns(false)

    assert_no_enqueued_jobs(only: GeneratePostFromBundleJob) do
      EvaluatePostWorthinessJob.perform_now(@bundle.id)
    end
  end
end
