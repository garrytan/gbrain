require "test_helper"

class PublicationInsightTest < ActiveSupport::TestCase
  setup do
    @publication = publications(:growsf_pub)
  end

  test "validates publication uniqueness" do
    PublicationInsight.create!(publication: @publication, status: "completed",
                               observations: ["test"], generated_at: Time.current)
    duplicate = PublicationInsight.new(publication: @publication, status: "pending")
    assert_not duplicate.valid?
    assert_includes duplicate.errors[:publication_id], "has already been taken"
  end

  test "validates status inclusion" do
    insight = PublicationInsight.new(publication: @publication, status: "bogus")
    assert_not insight.valid?
    assert_includes insight.errors[:status], "is not included in the list"
  end

  test "stale? returns false when generated recently" do
    insight = PublicationInsight.new(generated_at: 1.day.ago)
    assert_not insight.stale?
  end

  test "stale? returns true when generated over 30 days ago" do
    insight = PublicationInsight.new(generated_at: 31.days.ago)
    assert insight.stale?
  end

  test "stale? returns false when never generated" do
    insight = PublicationInsight.new(generated_at: nil)
    assert_not insight.stale?
  end

  test "completed scope returns only completed insights" do
    PublicationInsight.create!(publication: @publication, status: "completed",
                               observations: ["test"], generated_at: Time.current)
    assert_equal 1, PublicationInsight.completed.count
  end

  test "default status is pending" do
    insight = PublicationInsight.new(publication: @publication)
    assert_equal "pending", insight.status
  end
end
