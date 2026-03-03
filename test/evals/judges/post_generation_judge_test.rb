require "test_helper"
require_relative "post_generation_judge"

class PostGenerationJudgeTest < ActiveSupport::TestCase
  setup do
    @judge = PostGenerationJudge.new
    # Minimal source context with linked articles so most criteria are applicable
    @source_context = <<~CTX
      ## Linked Article Content
      This is a long article about policy with enough content to pass the length check.
      It contains specific facts, names, and numbers for evaluation. The article discusses
      important policy decisions and their impact on the community.

      ## Available Images
      image1.jpg - A photo of the city council meeting

      ## Available Tweets
      None
    CTX
  end

  test "determine_applicable_criteria excludes berkeley_reader for community_defense" do
    post = stub(outline: { "sounds_like_garry" => [{ "voice_trait" => "lived_experience", "score" => 90, "element" => "test" }] })
    applicable = @judge.send(:determine_applicable_criteria, @source_context, post, article_type: "community_defense")

    refute_includes applicable, :berkeley_reader,
      "berkeley_reader should be excluded for community_defense articles"
  end

  test "determine_applicable_criteria includes berkeley_reader for policy_argument" do
    post = stub(outline: { "sounds_like_garry" => [{ "voice_trait" => "first_person_proposal", "score" => 80, "element" => "test" }] })
    applicable = @judge.send(:determine_applicable_criteria, @source_context, post, article_type: "policy_argument")

    assert_includes applicable, :berkeley_reader,
      "berkeley_reader should be included for policy_argument articles"
  end

  test "determine_applicable_criteria includes pg_approval for community_defense" do
    post = stub(outline: { "sounds_like_garry" => [{ "voice_trait" => "lived_experience", "score" => 90, "element" => "test" }] })
    applicable = @judge.send(:determine_applicable_criteria, @source_context, post, article_type: "community_defense")

    assert_includes applicable, :pg_approval,
      "pg_approval should NOT be excluded for community_defense (excluded_article_types is empty)"
  end
end
