require "test_helper"

class GenericEmailRunTest < ActiveSupport::TestCase
  test "new record seeds default blocks (greeting + ai + signature + unsubscribe)" do
    run = GenericEmailRun.new(name: "Test")
    types = run.blocks.map { |b| b["type"] }
    assert_equal %w[greeting ai text unsubscribe], types
    signature = run.blocks.find { |b| b["type"] == "text" }
    assert_equal "signature", signature["style"]
  end

  test "saves with default blocks and audience filter" do
    run = GenericEmailRun.new(name: "Spring announcement", audience_filter: { "membership_status" => ["member"] })
    assert run.valid?, run.errors.full_messages.join("; ")
    assert run.save
  end

  test "validates email_type inclusion" do
    run = GenericEmailRun.new(name: "x", email_type: "bogus")
    assert_not run.valid?
    assert_includes run.errors[:email_type].join, "is not included"
  end

  test "validates blocks via EmailBlockable" do
    # Zero AI blocks is valid (static run — no LLM). Two+ AI blocks is not.
    run = GenericEmailRun.new(name: "x")
    run.blocks = [
      { "id" => SecureRandom.uuid, "type" => "ai", "instructions" => "first" },
      { "id" => SecureRandom.uuid, "type" => "ai", "instructions" => "second" }
    ]
    assert_not run.valid?
    assert_match(/at most one ai block/, run.errors[:blocks].join)
  end

  test "zero AI blocks is valid (static run)" do
    run = GenericEmailRun.new(name: "x")
    run.blocks = [{ "id" => SecureRandom.uuid, "type" => "text", "content" => "no ai here" }]
    assert run.valid?, run.errors.full_messages.join("; ")
  end
end
