require "test_helper"

class ApplicantAffinityScorerTest < ActiveSupport::TestCase
  setup do
    @user = users(:regular_user)
    @user.create_membership!(status: "draft")
    @screening = @user.create_applicant_screening!(
      screening_status: "scoring",
      profile_snapshot: {
        "x" => {
          "profile" => {
            "username" => "testuser",
            "name" => "Test User",
            "description" => "YIMBY builder",
            "public_metrics" => { "followers_count" => 500, "following_count" => 200 }
          },
          "tweets" => [
            { "text" => "We need more housing in SF", "created_at" => "2026-01-15T10:00:00Z" },
            { "text" => "Great to see new construction downtown", "created_at" => "2026-01-14T10:00:00Z" }
          ]
        }
      }
    )

    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: "",
      tool_use: [{
        name: "score_applicant",
        input: {
          affinity_score: 65,
          reasoning: "Pro-housing, YIMBY signals detected",
          flags: [
            { "category" => "pro_housing", "severity" => "positive", "detail" => "Pro-housing tweets" }
          ],
          recommendation: "approve"
        }
      }]
    })
  end

  test "returns score structure with required keys" do
    scorer = ApplicantAffinityScorer.new(@screening)
    result = scorer.score

    assert_kind_of Integer, result[:affinity_score]
    assert_kind_of String, result[:reasoning]
    assert_kind_of Array, result[:flags]
    assert_includes %w[approve flag_for_review decline], result[:recommendation]
  end

  test "score is clamped to -100..100" do
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: "",
      tool_use: [{
        name: "score_applicant",
        input: { affinity_score: 200, reasoning: "Off the charts", flags: [], recommendation: "approve" }
      }]
    })

    result = ApplicantAffinityScorer.new(@screening).score
    assert_equal 100, result[:affinity_score]
  end

  test "LLM error raises ApplicantAffinityScorer::Error" do
    AnthropicAdapter.any_instance.stubs(:chat).raises(StandardError.new("LLM crashed"))

    assert_raises ApplicantAffinityScorer::Error do
      ApplicantAffinityScorer.new(@screening).score
    end
  end

  test "flags contain category severity and detail" do
    result = ApplicantAffinityScorer.new(@screening).score

    result[:flags].each do |flag|
      assert flag.key?("category"), "Flag missing category"
      assert flag.key?("severity"), "Flag missing severity"
      assert flag.key?("detail"), "Flag missing detail"
    end
  end

  test "prompt includes X profile when present" do
    scorer = ApplicantAffinityScorer.new(@screening)
    prompt = scorer.send(:build_prompt)

    assert_includes prompt, "X/TWITTER PROFILE"
    assert_includes prompt, "testuser"
    assert_includes prompt, "RECENT TWEETS"
  end

  test "prompt includes essays when membership present" do
    @user.membership.update!(
      grew_up: "I grew up in San Francisco and still live here",
      civic_anger_story: "a" * 140,
      most_broken: "a" * 140,
      influential_leader: "a" * 140
    )

    scorer = ApplicantAffinityScorer.new(@screening)
    prompt = scorer.send(:build_prompt)

    assert_includes prompt, "APPLICATION ESSAYS"
    assert_includes prompt, "grew up in San Francisco"
  end

  test "no data returns fallback message" do
    # Destroy existing screening first to avoid uniqueness constraint
    @screening.destroy!

    empty_screening = @user.create_applicant_screening!(
      screening_status: "scoring",
      profile_snapshot: {}
    )

    scorer = ApplicantAffinityScorer.new(empty_screening)
    prompt = scorer.send(:build_prompt)

    assert_includes prompt, "No social media data available"
  end
end
